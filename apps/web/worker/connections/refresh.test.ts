import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveKeyring } from "../broker/envelope";
import {
  type ConnectionWorld,
  createConnectionWorld,
  hookedDb,
  overriding,
} from "../test/connection-world";
import { currentAccess, LEASE_MS, REFRESH_MARGIN_MS } from "./refresh";
import { connectionSummary, listConnections, readConnection } from "./store";

const HOUR = 60 * 60 * 1000;
let world: ConnectionWorld;
let connectionId: string;

beforeEach(async () => {
  world = await createConnectionWorld();
  connectionId = (await world.connect()).connectionId;
});

const tokenCalls = () =>
  world.double.calls.filter((call) => call.path === "/token" && call.method === "POST").length;

const row = () => readConnection(env.DB, world.workspaceId, connectionId);

async function set(sql: string, ...values: unknown[]): Promise<void> {
  await env.DB.prepare(`UPDATE tool_connection SET ${sql} WHERE connection_id = ?`)
    .bind(...values, connectionId)
    .run();
}

function access(deps = world.deps(), force = false) {
  return currentAccess(deps, world.workspaceId, connectionId, force);
}

/** A sleep that really yields, so waiters see the refresher's write. */
const yielding = () =>
  world.deps({ sleep: () => new Promise((resolve) => setTimeout(resolve, 5)) });

describe("an access token with time left", () => {
  it("is used as it is, without asking Notion", async () => {
    const before = tokenCalls();
    const outcome = await access();
    expect(outcome.kind).toBe("ok");
    expect(tokenCalls()).toBe(before);
  });

  it("is never refreshed when Notion gave no expiry", async () => {
    await set("access_expires_at = NULL");
    world.advance(30 * 24 * HOUR);
    const before = tokenCalls();
    expect((await access()).kind).toBe("ok");
    expect(tokenCalls()).toBe(before);
  });
});

describe("refreshing", () => {
  it("refreshes under ten minutes, raises the version, and rotates both tokens", async () => {
    const first = await access();
    world.advance(8 * HOUR - REFRESH_MARGIN_MS + 1000);
    const before = (await row())?.grant_version ?? 0;
    const outcome = await access();
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok" || first.kind !== "ok") {
      return;
    }
    expect(outcome.accessToken).not.toBe(first.accessToken);
    const after = await row();
    expect(after?.grant_version).toBe(before + 1);
    expect(after?.refresh_lease).toBeNull();
    expect(after?.access_expires_at).toBe(new Date(world.now().getTime() + 8 * HOUR).toISOString());
  });

  it("makes one refresh for twenty callers at once, and all of them get the new token", async () => {
    world.advance(8 * HOUR + 1000);
    const before = tokenCalls();
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => access(yielding())));
    expect(tokenCalls() - before).toBe(1);
    const tokens = new Set(
      outcomes.map((outcome) => (outcome.kind === "ok" ? outcome.accessToken : outcome.kind)),
    );
    expect(tokens.size).toBe(1);
    expect([...tokens][0]).toMatch(/^ntn_access/);
    expect(world.double.revokedGrantCount()).toBe(0);
  });

  it("lets callers who lose the lease keep using a token that has not yet expired", async () => {
    const old = await access();
    world.advance(8 * HOUR - REFRESH_MARGIN_MS + 1000);
    await set(
      "refresh_lease = 'someone', refresh_lease_until = ?",
      new Date(world.now().getTime() + LEASE_MS).toISOString(),
    );
    const outcome = await access();
    expect(outcome.kind === "ok" && old.kind === "ok" && outcome.accessToken).toBe(
      old.kind === "ok" && old.accessToken,
    );
  });

  it("takes over a lease whose holder died", async () => {
    world.advance(8 * HOUR + 1000);
    await set(
      "refresh_lease = 'dead', refresh_lease_until = ?",
      new Date(world.now().getTime() - 1).toISOString(),
    );
    expect((await access()).kind).toBe("ok");
    expect((await row())?.refresh_lease).toBeNull();
  });

  it("gives up waiting when the lease holder never stores anything", async () => {
    world.advance(8 * HOUR + 1000);
    await set(
      "refresh_lease = 'stuck', refresh_lease_until = ?",
      new Date(world.now().getTime() + LEASE_MS).toISOString(),
    );
    expect(await access()).toEqual({ kind: "unavailable" });
  });

  it("says not found when the row disappears while it waits", async () => {
    world.advance(8 * HOUR + 1000);
    await set(
      "refresh_lease = 'stuck', refresh_lease_until = ?",
      new Date(world.now().getTime() + LEASE_MS).toISOString(),
    );
    const deps = world.deps({
      sleep: async () => {
        await env.DB.prepare("DELETE FROM tool_connection WHERE connection_id = ?")
          .bind(connectionId)
          .run();
      },
    });
    expect(await access(deps)).toEqual({ kind: "not_found" });
  });

  it("refreshes on demand after a 401 even with time left, waiting if another refresher holds the lease", async () => {
    const before = tokenCalls();
    expect((await access(world.deps(), true)).kind).toBe("ok");
    expect(tokenCalls() - before).toBe(1);
    await set(
      "refresh_lease = 'other', refresh_lease_until = ?",
      new Date(world.now().getTime() + LEASE_MS).toISOString(),
    );
    expect(await access(world.deps(), true)).toEqual({ kind: "unavailable" });
  });

  it("keeps the old refresh token when Notion sends none", async () => {
    const original = (await row())?.refresh_token_reference;
    const accessOnly = overriding(world.double, {
      "/token": () => Response.json({ access_token: "only-access" }),
    });
    const outcome = await access(world.deps({ fetch: accessOnly }), true);
    expect(outcome.kind === "ok" && outcome.accessToken).toBe("only-access");
    expect((await row())?.refresh_token_reference).toBe(original);
    // No expiry given, so OnCue does not guess one.
    expect((await row())?.access_expires_at).toBeNull();
  });
});

describe("when Notion cannot be asked", () => {
  it("uses a token with time left, and refuses one that has expired or was just refused", async () => {
    world.advance(8 * HOUR - REFRESH_MARGIN_MS + 1000);
    world.double.switches.add("token_down");
    expect((await access()).kind).toBe("ok");
    expect((await row())?.refresh_lease).toBeNull();
    expect(await access(world.deps(), true)).toEqual({ kind: "unavailable" });
    world.advance(REFRESH_MARGIN_MS);
    expect(await access()).toEqual({ kind: "unavailable" });
    expect((await row())?.status).toBe("active");
  });

  it("releases the lease when discovery fails", async () => {
    world.advance(8 * HOUR + 1000);
    const down = overriding(world.double, {
      "/.well-known/oauth-authorization-server": () => new Response("", { status: 503 }),
    });
    expect(await access(world.deps({ fetch: down }))).toEqual({ kind: "unavailable" });
    expect((await row())?.refresh_lease).toBeNull();
  });
});

describe("a grant that has ended", () => {
  it("becomes reauth_required with blank tokens on invalid_grant, and never retries", async () => {
    world.advance(8 * HOUR + 1000);
    const dead = overriding(world.double, {
      "/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    expect(await access(world.deps({ fetch: dead }))).toEqual({ kind: "reauth_required" });
    const after = await row();
    expect(after).toMatchObject({
      status: "reauth_required",
      access_token_reference: null,
      refresh_token_reference: null,
      refresh_lease: null,
    });
    const before = tokenCalls();
    expect(await access()).toEqual({ kind: "reauth_required" });
    expect(tokenCalls()).toBe(before);
  });

  it("treats a refused client the same way", async () => {
    world.advance(8 * HOUR + 1000);
    const refused = overriding(world.double, {
      "/token": () => Response.json({ error: "invalid_client" }, { status: 401 }),
    });
    expect(await access(world.deps({ fetch: refused }))).toEqual({ kind: "reauth_required" });
  });

  it("does not let a stale invalid_grant wipe a grant someone else just renewed", async () => {
    world.advance(8 * HOUR + 1000);
    const dead = overriding(world.double, {
      "/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET status = ?")) {
        await set(
          "grant_version = grant_version + 1, refresh_lease = NULL, access_expires_at = ?",
          new Date(world.now().getTime() + HOUR).toISOString(),
        );
      }
    });
    expect((await access(world.deps({ fetch: dead, db }))).kind).toBe("ok");
    expect((await row())?.status).toBe("active");
  });

  it("ends a row with nothing to refresh with", async () => {
    world.advance(8 * HOUR + 1000);
    await set("refresh_token_reference = NULL");
    expect(await access()).toEqual({ kind: "reauth_required" });
    await set(
      "status = 'active', grant_version = 50, refresh_token_reference = 'x', client_id = NULL, access_token_reference = NULL",
    );
    expect(await access()).toEqual({ kind: "reauth_required" });
  });

  it("ends a row the keyring cannot open, on use and on refresh", async () => {
    const other = await deriveKeyring(`1:${"C".repeat(43)}`, "credential");
    if (other.kind !== "ok") {
      throw new Error("keyring");
    }
    expect(await access(world.deps({ keyring: other.keyring }))).toEqual({
      kind: "reauth_required",
    });
    expect((await row())?.status).toBe("reauth_required");
    const second = await world.connect({ workspace: 1 });
    connectionId = second.connectionId;
    world.advance(8 * HOUR + 1000);
    expect(await access(world.deps({ keyring: other.keyring }))).toEqual({
      kind: "reauth_required",
    });
  });

  it("answers for a missing, other workspace's, revoked, ended, or unknown-provider row", async () => {
    expect(await currentAccess(world.deps(), world.workspaceId, "tc_none")).toEqual({
      kind: "not_found",
    });
    expect(await currentAccess(world.deps(), world.otherWorkspaceId, connectionId)).toEqual({
      kind: "not_found",
    });
    await set("provider = 'retired'");
    expect(await access()).toEqual({ kind: "reauth_required" });
    await set("provider = 'notion', status = 'reauth_required'");
    expect(await access()).toEqual({ kind: "reauth_required" });
    await set("status = 'revoked'");
    expect(await access()).toEqual({ kind: "not_found" });
  });
});

describe("a disconnect or reconnect during a refresh", () => {
  it("loses the refresher's write, which revokes what it received", async () => {
    world.advance(8 * HOUR + 1000);
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET access_token_reference = ?")) {
        await set(
          "status = 'revoked', grant_version = grant_version + 1, access_token_reference = NULL, refresh_token_reference = NULL",
        );
      }
    });
    expect(await access(world.deps({ db }))).toEqual({ kind: "not_found" });
    expect(world.double.revokedGrantCount()).toBe(1);
  });

  it("revokes a received pair that has no refresh token by its access token", async () => {
    world.advance(8 * HOUR + 1000);
    const accessOnly = overriding(world.double, {
      "/token": (init) =>
        new URLSearchParams(String(init.body)).has("grant_type")
          ? Response.json({ access_token: "only-access", expires_in: 3600 })
          : world.double.fetch("http://127.0.0.1:5196/token", init),
    });
    const db = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET access_token_reference = ?")) {
        await set("grant_version = grant_version + 1");
      }
    });
    const revocations = () => world.double.calls.filter((call) => call.path === "/token").length;
    const before = revocations();
    expect((await access(world.deps({ fetch: accessOnly, db }))).kind).toBe("ok");
    expect(revocations() - before).toBe(1);
  });
});

describe("summaries", () => {
  it("list live connections oldest first, with no token, and mark a turned-off provider", async () => {
    const second = await world.connect({ workspace: 1 });
    const enabled = (id: string) => id === "notion";
    const listed = await listConnections(env.DB, world.workspaceId, enabled);
    expect(listed.map((item) => item.connectionId)).toEqual([connectionId, second.connectionId]);
    expect(JSON.stringify(listed)).not.toMatch(/ntn_|oncue1\./);
    expect((await listConnections(env.DB, world.workspaceId, () => false))[0]?.available).toBe(
      false,
    );
    await set("provider = 'retired', status = 'reauth_required'");
    expect(
      await connectionSummary(env.DB, world.workspaceId, connectionId, () => true),
    ).toMatchObject({
      available: false,
      status: "reauth_required",
    });
    await set("status = 'revoked'");
    expect(await connectionSummary(env.DB, world.workspaceId, connectionId, enabled)).toBeNull();
    expect(await connectionSummary(env.DB, world.workspaceId, "tc_none", enabled)).toBeNull();
    expect(await listConnections(env.DB, world.otherWorkspaceId, enabled)).toEqual([]);
  });
});
