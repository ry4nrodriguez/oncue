import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type ConnectionWorld,
  createConnectionWorld,
  hookedDb,
  overriding,
} from "../test/connection-world";
import { SPEC_PAGE_ID } from "../test/notion-double";
import { readConnection } from "./store";
import { callVendorTool, disconnectConnection, testConnection } from "./vendor-call";

let world: ConnectionWorld;
let connectionId: string;

beforeEach(async () => {
  world = await createConnectionWorld();
  connectionId = (await world.connect()).connectionId;
});

async function set(sql: string, ...values: unknown[]): Promise<void> {
  await env.DB.prepare(`UPDATE tool_connection SET ${sql} WHERE connection_id = ?`)
    .bind(...values, connectionId)
    .run();
}

const call = (deps = world.deps()) =>
  callVendorTool(deps, world.workspaceId, connectionId, "notion-fetch", { id: SPEC_PAGE_ID });

const mcpAnswer = (result: unknown) => () => Response.json({ jsonrpc: "2.0", id: 1, result });

describe("calling a vendor tool", () => {
  it("sends the mapped arguments with the connection's token and returns Notion's result", async () => {
    const outcome = await call();
    expect(outcome.kind).toBe("result");
    expect(JSON.stringify(outcome)).toContain("Payments spec");
    const recorded = world.double.calls.find((entry) => entry.tool === "notion-fetch");
    expect(recorded).toMatchObject({ hadAuthorization: true, argumentNames: ["id"] });
  });

  it("refreshes once after a 401 and tries again", async () => {
    // OnCue believes the token has hours left; Notion has already let it lapse.
    world.advance(9 * 60 * 60 * 1000);
    await set(
      "access_expires_at = ?",
      new Date(world.now().getTime() + 60 * 60 * 1000).toISOString(),
    );
    expect((await call()).kind).toBe("result");
  });

  it("asks the person to reconnect when a fresh token is refused too", async () => {
    world.double.switches.add("access_removed");
    expect(await call()).toEqual({ kind: "reauth_required" });
    expect((await readConnection(env.DB, world.workspaceId, connectionId))?.status).toBe(
      "reauth_required",
    );
  });

  it("passes on why there is no token, before and after the retry", async () => {
    expect(
      await callVendorTool(world.deps(), world.workspaceId, "tc_none", "notion-fetch", {}),
    ).toEqual({
      kind: "not_found",
    });
    world.double.switches.add("access_removed");
    const dead = overriding(world.double, {
      "/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    expect(await call(world.deps({ fetch: dead }))).toEqual({ kind: "reauth_required" });
  });

  it("says unavailable when no token can be had, before and after the retry", async () => {
    world.advance(9 * 60 * 60 * 1000);
    world.double.switches.add("token_down");
    expect(await call()).toEqual({ kind: "unavailable" });
    world.double.switches.clear();
    const second = await world.connect({ workspace: 1 });
    connectionId = second.connectionId;
    world.double.switches.add("access_removed");
    world.double.switches.add("token_down");
    expect(await call()).toEqual({ kind: "unavailable" });
  });

  it("passes Notion's failures through as kinds", async () => {
    world.double.switches.add("rate_limited");
    expect(await call()).toEqual({ kind: "rate_limited", retryAfterSeconds: 2 });
  });
});

describe("Test", () => {
  it("reports nothing missing when Notion lists every tool OnCue maps to", async () => {
    expect(await testConnection(world.deps(), world.workspaceId, connectionId)).toEqual({
      kind: "ok",
      missing: [],
    });
  });

  it("names OnCue's tools whose Notion tool is gone, following the list's pages", async () => {
    let page = 0;
    const paged = overriding(world.double, {
      "/mcp": () => {
        page += 1;
        return page === 1
          ? mcpAnswer({
              tools: [{ name: "notion-search" }, "junk", { name: 3 }],
              nextCursor: "p2",
            })()
          : mcpAnswer({ tools: [{ name: "notion-fetch" }] })();
      },
    });
    const outcome = await testConnection(
      world.deps({ fetch: paged }),
      world.workspaceId,
      connectionId,
    );
    expect(outcome).toEqual({
      kind: "ok",
      missing: [
        "read_comments",
        "read_view",
        "create_page",
        "add_to_page",
        "edit_page",
        "set_properties",
        "comment",
      ],
    });
  });

  it("stops after three pages and reads a list with no tools", async () => {
    let pages = 0;
    const endless = overriding(world.double, {
      "/mcp": () => {
        pages += 1;
        return mcpAnswer({ tools: "none", nextCursor: `p${pages}` })();
      },
    });
    const outcome = await testConnection(
      world.deps({ fetch: endless }),
      world.workspaceId,
      connectionId,
    );
    expect(pages).toBe(3);
    expect(outcome.kind === "ok" && outcome.missing).toHaveLength(9);
  });

  it("answers for a missing, revoked, or unknown-provider row, an ended grant, and an outage", async () => {
    expect(await testConnection(world.deps(), world.workspaceId, "tc_none")).toEqual({
      kind: "not_found",
    });
    world.double.switches.add("server_error");
    expect(await testConnection(world.deps(), world.workspaceId, connectionId)).toEqual({
      kind: "unavailable",
    });
    world.double.switches.clear();
    world.double.switches.add("access_removed");
    expect(await testConnection(world.deps(), world.workspaceId, connectionId)).toEqual({
      kind: "reauth_required",
    });
    await set("provider = 'retired'");
    expect(await testConnection(world.deps(), world.workspaceId, connectionId)).toEqual({
      kind: "not_found",
    });
    await set("provider = 'notion', status = 'revoked'");
    expect(await testConnection(world.deps(), world.workspaceId, connectionId)).toEqual({
      kind: "not_found",
    });
  });

  it("reads tools from an event stream and from a server on the older protocol", async () => {
    world.double.switches.add("event_stream");
    expect((await testConnection(world.deps(), world.workspaceId, connectionId)).kind).toBe("ok");
    world.double.switches.clear();
    world.double.switches.add("legacy");
    expect(await testConnection(world.deps(), world.workspaceId, connectionId)).toEqual({
      kind: "ok",
      missing: [],
    });
  });
});

describe("Disconnect", () => {
  it("ends the row, clears repository defaults, records it, and revokes at Notion", async () => {
    const installation = `gi_${connectionId}`;
    const repository = `rc_${connectionId}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO github_installation (installation_row_id, workspace_id, github_installation_id,
           github_user_id, account_login, account_type, status, user_token_reference,
           refresh_token_reference, user_token_expires_at, refresh_token_expires_at,
           last_verified_at, created_at, updated_at)
         VALUES (?, ?, 1, 1, 'o', 'User', 'active', 'x', 'x', 'x', 'x', 'x', 'x', 'x')`,
      ).bind(installation, world.workspaceId),
      env.DB.prepare(
        `INSERT INTO repository_connection (repository_connection_id, workspace_id, installation_row_id,
           github_repository_id, full_name, default_branch, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'o/r', 'main', 'verified', 'x', 'x')`,
      ).bind(repository, world.workspaceId, installation),
      env.DB.prepare(
        `INSERT INTO repository_tool_default (workspace_id, repository_connection_id, connection_id, access, updated_at)
         VALUES (?, ?, ?, 'read', 'x')`,
      ).bind(world.workspaceId, repository, connectionId),
    ]);
    const outcome = await disconnectConnection(
      world.deps(),
      world.workspaceId,
      world.userId,
      connectionId,
    );
    expect(outcome).toEqual({ kind: "disconnected", vendor: "revoked" });
    expect(world.double.revokedGrantCount()).toBe(1);
    const row = await readConnection(env.DB, world.workspaceId, connectionId);
    expect(row).toMatchObject({
      status: "revoked",
      access_token_reference: null,
      refresh_token_reference: null,
    });
    const audit = await env.DB.prepare(
      "SELECT action FROM audit_entry WHERE workspace_id = ? AND action = 'connection.disconnected'",
    )
      .bind(world.workspaceId)
      .first();
    expect(audit).not.toBeNull();
    const defaults = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM repository_tool_default WHERE connection_id = ?",
    )
      .bind(connectionId)
      .first<{ n: number }>();
    expect(defaults?.n).toBe(0);
    expect(
      await disconnectConnection(world.deps(), world.workspaceId, world.userId, connectionId),
    ).toEqual({
      kind: "not_found",
    });
  });

  it("refuses another workspace's connection", async () => {
    expect(
      await disconnectConnection(
        world.deps(),
        world.otherWorkspaceId,
        world.otherUserId,
        connectionId,
      ),
    ).toEqual({ kind: "not_found" });
  });

  it("says access may remain when Notion cannot be asked", async () => {
    const down = world.deps({ fetch: () => Promise.reject(new Error("down")) });
    expect(await disconnectConnection(down, world.workspaceId, world.userId, connectionId)).toEqual(
      {
        kind: "disconnected",
        vendor: "unconfirmed",
      },
    );
  });

  it("revokes by access token, needs nothing for an ended grant, and cannot reach a retired provider", async () => {
    await set("refresh_token_reference = NULL");
    expect(
      await disconnectConnection(world.deps(), world.workspaceId, world.userId, connectionId),
    ).toEqual({
      kind: "disconnected",
      vendor: "revoked",
    });
    connectionId = (await world.connect({ workspace: 1 })).connectionId;
    await set(
      "status = 'reauth_required', access_token_reference = NULL, refresh_token_reference = NULL",
    );
    expect(
      await disconnectConnection(world.deps(), world.workspaceId, world.userId, connectionId),
    ).toEqual({
      kind: "disconnected",
      vendor: "not_needed",
    });
    connectionId = (await world.connect({ workspace: 0 })).connectionId;
    await set("provider = 'retired'");
    expect(
      await disconnectConnection(world.deps(), world.workspaceId, world.userId, connectionId),
    ).toEqual({
      kind: "disconnected",
      vendor: "unconfirmed",
    });
  });

  it("reads again when a refresh lands first, and gives up if the row keeps changing", async () => {
    let bumps = 0;
    const once = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET status = ?") && bumps === 0) {
        bumps += 1;
        await set("grant_version = grant_version + 1");
      }
    });
    expect(
      await disconnectConnection(
        world.deps({ db: once }),
        world.workspaceId,
        world.userId,
        connectionId,
      ),
    ).toMatchObject({
      kind: "disconnected",
    });
    connectionId = (await world.connect({ workspace: 1 })).connectionId;
    const always = hookedDb(env.DB, async (sql) => {
      if (sql.includes("SET status = ?")) {
        await set("grant_version = grant_version + 1");
      }
    });
    expect(
      await disconnectConnection(
        world.deps({ db: always }),
        world.workspaceId,
        world.userId,
        connectionId,
      ),
    ).toEqual({
      kind: "not_found",
    });
  });
});
