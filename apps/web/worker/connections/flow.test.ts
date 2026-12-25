import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveKeyring } from "../broker/envelope";
import {
  APP_ORIGIN,
  type ConnectionWorld,
  createConnectionWorld,
  DOUBLE_ORIGIN,
  hookedDb,
  overriding,
} from "../test/connection-world";
import {
  clientDocument,
  FLOW_LIFETIME_MS,
  finishSignIn,
  receiveCallback,
  startSignIn,
  sweepExpiredFlows,
} from "./flow";
import { NOTION_PROVIDER } from "./providers/notion";
import { type ConnectionDeps, readConnection } from "./store";

let world: ConnectionWorld;

beforeEach(async () => {
  world = await createConnectionWorld();
});

function startInput(overrides: Partial<Parameters<typeof startSignIn>[1]> = {}) {
  return {
    workspaceId: world.workspaceId,
    userId: world.userId,
    providerId: "notion",
    enabledSetting: "notion",
    origin: APP_ORIGIN,
    returnTo: "web",
    returnAddress: undefined,
    reconnects: null,
    ...overrides,
  };
}

async function started(deps: ConnectionDeps = world.deps(), overrides = {}) {
  const outcome = await startSignIn(deps, startInput(overrides));
  if (outcome.kind !== "started") {
    throw new Error(outcome.kind);
  }
  return outcome;
}

/** Start, consent, and callback; the finish values the browser would carry. */
async function toFinish(choice: { workspace: 0 | 1 } = { workspace: 0 }, overrides = {}) {
  const start = await started(world.deps(), overrides);
  const back = new URL(world.double.consent(start.authorizeUrl, choice));
  const callback = await receiveCallback(world.deps(), {
    providerId: "notion",
    origin: APP_ORIGIN,
    params: back.searchParams,
  });
  const values = new URLSearchParams(new URL(callback.location).hash.slice(1));
  return { flow: values.get("flow") ?? "", finish: values.get("finish") ?? "", back, callback };
}

function finish(values: { flow: string; finish: string }, deps = world.deps(), who = {}) {
  return finishSignIn(deps, {
    workspaceId: world.workspaceId,
    userId: world.userId,
    flowId: values.flow,
    finish: values.finish,
    enabledSetting: "notion",
    ...who,
  });
}

async function flowCount(): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM tool_connection_flow WHERE workspace_id = ?",
  )
    .bind(world.workspaceId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("starting a sign-in", () => {
  it("registers once on localhost, stores a hashed state and sealed verifier, and asks for PKCE", async () => {
    const first = await started();
    const url = new URL(first.authorizeUrl);
    expect(url.origin).toBe(DOUBLE_ORIGIN);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      `${APP_ORIGIN}/api/connections/callback/notion`,
    );
    expect(url.searchParams.get("resource")).toBe(`${DOUBLE_ORIGIN}/mcp`);
    const row = await env.DB.prepare(
      "SELECT state_hash, verifier_reference, iss_required FROM tool_connection_flow WHERE flow_id = ?",
    )
      .bind(first.flowId)
      .first<{ state_hash: string; verifier_reference: string; iss_required: number }>();
    expect(row?.state_hash).not.toContain(url.searchParams.get("state"));
    expect(row?.verifier_reference.startsWith("oncue1.")).toBe(true);
    expect(row?.iss_required).toBe(1);
    await started();
    expect(world.double.calls.filter((call) => call.path === "/register")).toHaveLength(1);
  });

  it("uses the client document from an https origin and registers nothing", async () => {
    const outcome = await started(world.deps(), { origin: "https://oncue.example" });
    expect(new URL(outcome.authorizeUrl).searchParams.get("client_id")).toBe(
      "https://oncue.example/api/connections/client.json",
    );
    expect(world.double.calls.some((call) => call.path === "/register")).toBe(false);
  });

  it("refuses a provider that is unknown or turned off, and a bad return address", async () => {
    const start = (overrides: object) => startSignIn(world.deps(), startInput(overrides));
    expect(await start({ providerId: "linear" })).toEqual({ kind: "unknown_provider" });
    expect(await start({ enabledSetting: "" })).toEqual({ kind: "unknown_provider" });
    expect(await start({ returnTo: "desktop" })).toEqual({ kind: "bad_return" });
    expect(world.double.calls).toHaveLength(0);
  });

  it("refuses to reconnect a connection that is not this workspace's live Notion one", async () => {
    const connection = await world.connect();
    const start = (overrides: object) => startSignIn(world.deps(), startInput(overrides));
    expect(await start({ reconnects: "tc_nobody" })).toEqual({ kind: "not_found" });
    expect(
      await startSignIn(world.deps(), {
        ...startInput({ reconnects: connection.connectionId }),
        workspaceId: world.otherWorkspaceId,
        userId: world.otherUserId,
      }),
    ).toEqual({ kind: "not_found" });
    await env.DB.prepare("UPDATE tool_connection SET provider = 'other' WHERE connection_id = ?")
      .bind(connection.connectionId)
      .run();
    expect(await start({ reconnects: connection.connectionId })).toEqual({ kind: "not_found" });
    await env.DB.prepare(
      "UPDATE tool_connection SET provider = 'notion', status = 'revoked' WHERE connection_id = ?",
    )
      .bind(connection.connectionId)
      .run();
    expect(await start({ reconnects: connection.connectionId })).toEqual({ kind: "not_found" });
  });

  it("reports a vendor that cannot be reached, disagrees with the catalogue, or refuses OnCue", async () => {
    expect(
      await startSignIn(
        world.deps({ fetch: () => Promise.reject(new Error("down")) }),
        startInput(),
      ),
    ).toEqual({ kind: "vendor_unreachable" });
    world.double.switches.add("wrong_issuer");
    expect(await startSignIn(world.deps(), startInput())).toEqual({ kind: "vendor_mismatch" });
    world.double.switches.clear();
    const refuse = overriding(world.double, {
      "/register": () => Response.json({ error: "invalid_redirect_uri" }, { status: 400 }),
    });
    expect(await startSignIn(world.deps({ fetch: refuse }), startInput())).toEqual({
      kind: "client_refused",
    });
    const outage = overriding(world.double, {
      "/register": () => new Response("", { status: 503 }),
    });
    expect(await startSignIn(world.deps({ fetch: outage }), startInput())).toEqual({
      kind: "vendor_unreachable",
    });
    expect(await flowCount()).toBe(0);
  });

  it("keeps the first registration when two sign-ins register at once", async () => {
    const [a, b] = await Promise.all([started(), started()]);
    const idA = new URL(a.authorizeUrl).searchParams.get("client_id");
    const idB = new URL(b.authorizeUrl).searchParams.get("client_id");
    const stored = await env.DB.prepare(
      "SELECT client_id FROM tool_oauth_client WHERE issuer = ? AND redirect_uri = ?",
    )
      .bind(DOUBLE_ORIGIN, `${APP_ORIGIN}/api/connections/callback/notion`)
      .first<{ client_id: string }>();
    expect([idA, idB]).toContain(stored?.client_id);
  });

  it("serves a client document naming each enabled vendor's own callback", () => {
    expect(clientDocument("https://oncue.example", [NOTION_PROVIDER])).toEqual({
      client_id: "https://oncue.example/api/connections/client.json",
      client_name: "OnCue",
      client_uri: "https://oncue.example",
      redirect_uris: ["https://oncue.example/api/connections/callback/notion"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });
});

describe("the vendor's callback", () => {
  const callback = (params: URLSearchParams, providerId = "notion", deps = world.deps()) =>
    receiveCallback(deps, { providerId, origin: APP_ORIGIN, params });

  it("seals the code, exchanges nothing, and sends the browser on with a finish value", async () => {
    const values = await toFinish();
    expect(values.callback.result).toBe("finish");
    expect(values.callback.location.startsWith(`${APP_ORIGIN}/settings/connections#flow=`)).toBe(
      true,
    );
    expect(values.callback.location).not.toContain(values.back.searchParams.get("code"));
    expect(world.double.calls.some((call) => call.path === "/token")).toBe(false);
    const row = await env.DB.prepare(
      "SELECT code_reference, finish_hash FROM tool_connection_flow WHERE flow_id = ?",
    )
      .bind(values.flow)
      .first<{ code_reference: string; finish_hash: string }>();
    expect(row?.code_reference.startsWith("oncue1.")).toBe(true);
    expect(row?.finish_hash).not.toBe(values.finish);
  });

  it("sends the phone back through its own address with a query", async () => {
    const start = await started(world.deps(), { returnTo: "phone" });
    const back = new URL(world.double.consent(start.authorizeUrl, { workspace: 0 }));
    const outcome = await callback(back.searchParams);
    expect(outcome.location.startsWith("oncue://connections/finished?flow=")).toBe(true);
  });

  it("ends on a missing, oversized, unknown, replayed, or expired state", async () => {
    const ended = `${APP_ORIGIN}/settings/connections#result=ended`;
    expect((await callback(new URLSearchParams())).location).toBe(ended);
    expect((await callback(new URLSearchParams({ state: "" }))).location).toBe(ended);
    expect((await callback(new URLSearchParams({ state: "s".repeat(201) }))).location).toBe(ended);
    expect((await callback(new URLSearchParams({ state: "unknown", code: "c" }))).location).toBe(
      ended,
    );
    const values = await toFinish();
    expect((await callback(values.back.searchParams)).result).toBe("ended");
    const start = await started();
    const back = new URL(world.double.consent(start.authorizeUrl, { workspace: 0 }));
    world.advance(FLOW_LIFETIME_MS);
    expect((await callback(back.searchParams)).location).toBe(ended);
  });

  it("refuses a code that arrives on another vendor's callback and ends that sign-in", async () => {
    const start = await started();
    const back = new URL(world.double.consent(start.authorizeUrl, { workspace: 0 }));
    const outcome = await callback(back.searchParams, "linear");
    expect(outcome).toEqual({
      location: `${APP_ORIGIN}/settings/connections#result=ended`,
      result: "ended",
    });
    expect((await callback(back.searchParams)).result).toBe("ended");
  });

  it("refuses a wrong iss, and a missing one from a vendor that sends it", async () => {
    for (const change of [
      (p: URLSearchParams) => p.set("iss", "https://evil.example"),
      (p: URLSearchParams) => p.delete("iss"),
    ]) {
      const start = await started();
      const back = new URL(world.double.consent(start.authorizeUrl, { workspace: 0 }));
      change(back.searchParams);
      expect((await callback(back.searchParams)).result).toBe("ended");
    }
  });

  it("accepts a missing iss from a vendor that does not advertise it", async () => {
    const quiet = overriding(world.double, {
      "/.well-known/oauth-authorization-server": async (init) => {
        const real = await (
          await world.double.fetch(`${DOUBLE_ORIGIN}/.well-known/oauth-authorization-server`, init)
        ).json<Record<string, unknown>>();
        delete real.authorization_response_iss_parameter_supported;
        return Response.json(real);
      },
    });
    const start = await started(world.deps({ fetch: quiet }));
    const back = new URL(world.double.consent(start.authorizeUrl, { workspace: 0 }));
    back.searchParams.delete("iss");
    expect((await callback(back.searchParams)).result).toBe("finish");
  });

  it("says declined when the person refused, and ended for a missing or oversized code", async () => {
    const start = await started();
    const back = new URL(world.double.consent(start.authorizeUrl, "decline"));
    expect(await callback(back.searchParams)).toEqual({
      location: `${APP_ORIGIN}/settings/connections#result=declined`,
      result: "declined",
    });
    for (const code of [null, "c".repeat(2001)]) {
      const again = await started();
      const params = new URL(world.double.consent(again.authorizeUrl, { workspace: 0 }))
        .searchParams;
      if (code === null) {
        params.delete("code");
      } else {
        params.set("code", code);
      }
      expect((await callback(params)).result).toBe("ended");
    }
  });

  it("lets only one of two simultaneous callbacks through", async () => {
    const start = await started();
    const back = new URL(world.double.consent(start.authorizeUrl, { workspace: 0 }));
    let paused = false;
    const db = hookedDb(env.DB, async (sql) => {
      // Both callbacks read the flow before either writes the code.
      if (sql.includes("SET code_reference") && !paused) {
        paused = true;
        await receiveCallback(world.deps(), {
          providerId: "notion",
          origin: APP_ORIGIN,
          params: back.searchParams,
        });
      }
    });
    expect((await callback(back.searchParams, "notion", world.deps({ db }))).result).toBe("ended");
  });
});

describe("finishing a sign-in", () => {
  it("exchanges the code once, seals both tokens, and records the account", async () => {
    const outcome = await finish(await toFinish({ workspace: 1 }));
    expect(outcome).toMatchObject({
      kind: "connected",
      connection: {
        provider: "notion",
        status: "active",
        available: true,
        outsideWorkspaceName: "Double Workspace B",
        connectedAt: "2026-12-03T09:00:00.000Z",
        reconnectBy: "2027-06-01T09:00:00.000Z",
      },
    });
    if (outcome.kind !== "connected") {
      return;
    }
    const row = await readConnection(env.DB, world.workspaceId, outcome.connection.connectionId);
    expect(row?.access_token_reference?.startsWith("oncue1.")).toBe(true);
    expect(row?.refresh_token_reference?.startsWith("oncue1.")).toBe(true);
    expect(row?.access_expires_at).toBe("2026-12-03T17:00:00.000Z");
    expect(row?.grant_version).toBe(1);
    expect(JSON.stringify(row)).not.toContain("ntn_");
    expect(await flowCount()).toBe(0);
    const audit = await env.DB.prepare(
      "SELECT action, detail FROM audit_entry WHERE workspace_id = ?",
    )
      .bind(world.workspaceId)
      .first<{ action: string; detail: string }>();
    expect(audit?.action).toBe("connection.connected");
    expect(audit?.detail).not.toContain("ntn_");
  });

  it("finds nothing for another user, another workspace, a wrong value, or after the expiry", async () => {
    const values = await toFinish();
    expect(await finish(values, world.deps(), { userId: world.otherUserId })).toEqual({
      kind: "ended",
    });
    expect(await finish(values, world.deps(), { workspaceId: world.otherWorkspaceId })).toEqual({
      kind: "ended",
    });
    expect(await finish({ ...values, finish: "wrong" })).toEqual({ kind: "ended" });
    world.advance(FLOW_LIFETIME_MS);
    expect(await finish(values)).toEqual({ kind: "ended" });
    expect(world.double.calls.some((call) => call.path === "/token")).toBe(false);
  });

  it("exchanges once when two finish requests arrive together", async () => {
    const values = await toFinish();
    const outcomes = await Promise.all([finish(values), finish(values)]);
    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(["connected", "ended"]);
    expect(world.double.grantCount()).toBe(1);
  });

  it("ends a flow whose provider was turned off, or whose sealed values will not open", async () => {
    const off = await toFinish();
    expect(await finish(off, world.deps(), { enabledSetting: "" })).toEqual({ kind: "ended" });
    const other = await deriveKeyring(`1:${"B".repeat(43)}`, "credential");
    if (other.kind !== "ok") {
      throw new Error("keyring");
    }
    expect(await finish(await toFinish(), world.deps({ keyring: other.keyring }))).toEqual({
      kind: "ended",
    });
    const gone = await toFinish();
    await env.DB.prepare("UPDATE tool_connection_flow SET provider = 'gone' WHERE flow_id = ?")
      .bind(gone.flow)
      .run();
    expect(await finish(gone)).toEqual({ kind: "ended" });
  });

  it("ends a flow made for another vendor address than the one configured now", async () => {
    const values = await toFinish();
    expect(await finish(values, world.deps({ doubleOrigin: "http://127.0.0.1:5999" }))).toEqual({
      kind: "ended",
    });
  });

  it("reports the vendor down at discovery or at the exchange, and a refused code", async () => {
    const values = await toFinish();
    const down = world.deps({ fetch: () => Promise.reject(new Error("down")) });
    expect(await finish(values, down)).toEqual({ kind: "vendor_unreachable" });
    world.double.switches.add("token_down");
    expect(await finish(await toFinish())).toEqual({ kind: "vendor_unreachable" });
    world.double.switches.clear();
    const refuse = overriding(world.double, {
      "/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    expect(await finish(await toFinish(), world.deps({ fetch: refuse }))).toEqual({
      kind: "refused",
    });
  });

  it("keeps the connection id when the same account signs in again, and revokes the old grant", async () => {
    const first = await world.connect();
    const second = await world.connect();
    expect(second.connectionId).toBe(first.connectionId);
    expect(world.double.revokedGrantCount()).toBe(1);
    const row = await readConnection(env.DB, world.workspaceId, first.connectionId);
    expect(row?.grant_version).toBe(2);
  });

  it("replaces a grant whose old tokens are gone without asking the vendor to revoke", async () => {
    const first = await world.connect();
    await env.DB.prepare(
      "UPDATE tool_connection SET status = 'reauth_required', access_token_reference = NULL, refresh_token_reference = NULL WHERE connection_id = ?",
    )
      .bind(first.connectionId)
      .run();
    const second = await world.connect({ reconnects: first.connectionId });
    expect(second).toMatchObject({ connectionId: first.connectionId, status: "active" });
    expect(world.double.revokedGrantCount()).toBe(0);
  });

  it("revokes by access token when a replaced grant had no refresh token", async () => {
    const first = await world.connect();
    await env.DB.prepare(
      "UPDATE tool_connection SET refresh_token_reference = NULL WHERE connection_id = ?",
    )
      .bind(first.connectionId)
      .run();
    await world.connect();
    expect(world.double.revokedGrantCount()).toBe(1);
  });

  it("makes a new connection for another account and retires the one it reconnects", async () => {
    const first = await world.connect({ workspace: 0 });
    const second = await world.connect({ workspace: 1, reconnects: first.connectionId });
    expect(second.connectionId).not.toBe(first.connectionId);
    expect((await readConnection(env.DB, world.workspaceId, first.connectionId))?.status).toBe(
      "revoked",
    );
    expect(world.double.revokedGrantCount()).toBe(1);
    const actions = await env.DB.prepare(
      "SELECT action FROM audit_entry WHERE workspace_id = ? ORDER BY occurred_at, rowid",
    )
      .bind(world.workspaceId)
      .all<{ action: string }>();
    expect(actions.results.map((row) => row.action)).toEqual([
      "connection.connected",
      "connection.reconnected",
    ]);
  });

  it("retires a reconnected row by access token, by nothing, or not at all if it already changed", async () => {
    const byAccess = await world.connect({ workspace: 0 });
    await env.DB.prepare(
      "UPDATE tool_connection SET refresh_token_reference = NULL WHERE connection_id = ?",
    )
      .bind(byAccess.connectionId)
      .run();
    await world.connect({ workspace: 1, reconnects: byAccess.connectionId });
    expect(world.double.revokedGrantCount()).toBe(1);

    const empty = await world.connect({ workspace: 0 });
    await env.DB.prepare(
      "UPDATE tool_connection SET access_token_reference = NULL, refresh_token_reference = NULL, status = 'reauth_required' WHERE connection_id = ?",
    )
      .bind(empty.connectionId)
      .run();
    const values = await toFinish({ workspace: 1 }, { reconnects: empty.connectionId });
    // Workspace B is connected already, so this lands on it and retires the empty row.
    expect((await finish(values)).kind).toBe("connected");
    expect((await readConnection(env.DB, world.workspaceId, empty.connectionId))?.status).toBe(
      "revoked",
    );

    const racing = await world.connect({ workspace: 0 });
    const raced = await toFinish({ workspace: 1 }, { reconnects: racing.connectionId });
    let bumped = false;
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET status = ?") && !bumped) {
        bumped = true;
        await env.DB.prepare(
          "UPDATE tool_connection SET grant_version = grant_version + 5 WHERE connection_id = ?",
        )
          .bind(racing.connectionId)
          .run();
      }
    });
    expect((await finish(raced, world.deps({ db }))).kind).toBe("connected");
    expect((await readConnection(env.DB, world.workspaceId, racing.connectionId))?.status).toBe(
      "active",
    );
  });

  it("skips retiring a reconnected row that is already gone", async () => {
    const first = await world.connect({ workspace: 0 });
    const values = await toFinish({ workspace: 1 }, { reconnects: first.connectionId });
    await env.DB.prepare("UPDATE tool_connection SET status = 'revoked' WHERE connection_id = ?")
      .bind(first.connectionId)
      .run();
    expect((await finish(values)).kind).toBe("connected");
    await env.DB.prepare("DELETE FROM audit_entry WHERE workspace_id = ?")
      .bind(world.workspaceId)
      .run();
    const live = await world.connect({ workspace: 0 });
    const again = await toFinish({ workspace: 1 }, { reconnects: live.connectionId });
    await env.DB.prepare(
      "UPDATE tool_connection_flow SET reconnects = 'tc_missing' WHERE flow_id = ?",
    )
      .bind(again.flow)
      .run();
    expect((await finish(again)).kind).toBe("connected");
    expect((await readConnection(env.DB, world.workspaceId, live.connectionId))?.status).toBe(
      "active",
    );
  });

  it("treats every sign-in as new when the vendor names no account", async () => {
    world.double.switches.add("no_account");
    const a = await world.connect();
    const b = await world.connect();
    expect(a.connectionId).not.toBe(b.connectionId);
    expect(a.outsideWorkspaceName).toBeNull();
  });

  it("revokes what it received when another sign-in stored the same account first", async () => {
    await world.connect({ workspace: 0 });
    world.double.switches.add("no_account");
    // A replace that loses its version check.
    const lost = await toFinish({ workspace: 0 });
    world.double.switches.clear();
    const values = await toFinish({ workspace: 0 });
    let bumped = false;
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET status = 'active'") && !bumped) {
        bumped = true;
        await env.DB.prepare(
          "UPDATE tool_connection SET grant_version = grant_version + 1 WHERE workspace_id = ?",
        )
          .bind(world.workspaceId)
          .run();
      }
    });
    const before = world.double.revokedGrantCount();
    expect(await finish(values, world.deps({ db }))).toEqual({ kind: "conflict" });
    expect(world.double.revokedGrantCount()).toBe(before + 1);
    expect((await finish(lost)).kind).toBe("connected");
  });

  it("revokes what it received when the unique index refuses a new row", async () => {
    const values = await toFinish({ workspace: 1 });
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.startsWith("INSERT INTO tool_connection (")) {
        await env.DB.prepare(
          `INSERT INTO tool_connection (connection_id, workspace_id, provider, auth_kind, status,
             outside_workspace_id, outside_user_id, created_at, updated_at)
           VALUES ('tc_raced', ?, 'notion', 'oauth', 'active', 'ws-double-b', 'user-double-1', 'x', 'x')`,
        )
          .bind(world.workspaceId)
          .run();
      }
    });
    expect(await finish(values, world.deps({ db }))).toEqual({ kind: "conflict" });
    expect(world.double.revokedGrantCount()).toBe(1);
  });

  it("passes on a database error that is not the unique index", async () => {
    const values = await toFinish({ workspace: 1 });
    const db = hookedDb(env.DB, (sql) => {
      if (sql.startsWith("INSERT INTO tool_connection (")) {
        throw new Error("D1_ERROR: disk full");
      }
    });
    await expect(finish(values, world.deps({ db }))).rejects.toThrow("disk full");
  });

  it("says conflict when the new connection was ended before it could be shown", async () => {
    const values = await toFinish({ workspace: 1 });
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.startsWith("INSERT INTO audit_entry")) {
        await env.DB.prepare("UPDATE tool_connection SET status = 'revoked' WHERE workspace_id = ?")
          .bind(world.workspaceId)
          .run();
      }
    });
    expect(await finish(values, world.deps({ db }))).toEqual({ kind: "conflict" });
  });

  it("sweeps sign-ins left past their expiry", async () => {
    await started();
    expect(await sweepExpiredFlows(env.DB, world.now())).toBe(0);
    world.advance(FLOW_LIFETIME_MS);
    expect(await sweepExpiredFlows(env.DB, world.now())).toBeGreaterThanOrEqual(1);
    expect(await flowCount()).toBe(0);
  });
});
