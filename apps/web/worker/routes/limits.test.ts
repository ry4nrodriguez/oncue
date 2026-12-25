import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveUserId, deriveWorkspaceId } from "../auth/register";
import {
  DEFAULT_WORKSPACE_LIMITS,
  readWorkspaceLimits,
  writeWorkspaceSpendLimits,
} from "../limits/store";
import { MAX_SPEND_LIMIT_CENTS } from "../session/spend";
import { createClerkDouble } from "../test/clerk-double";
import { handleLimits, matchLimitsRoute } from "./limits";

const ORIGIN = "https://oncue.example";
const NOW = "2026-12-03T00:00:00.000Z";

async function seedWorkspace(subject: string): Promise<string> {
  const userId = await deriveUserId(subject);
  const workspaceId = await deriveWorkspaceId(subject);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(userId, NOW, NOW),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(workspaceId, userId, NOW, NOW),
  ]);
  return workspaceId;
}

describe("the workspace's limits store", () => {
  it("reads the defaults, $1 and $2, when no row exists", async () => {
    expect(await readWorkspaceLimits(env.DB, "ws_nobody")).toEqual({
      spend: { warnCents: 100, pauseCents: 200 },
    });
    expect(DEFAULT_WORKSPACE_LIMITS.spend).toEqual({ warnCents: 100, pauseCents: 200 });
  });

  it("writes the amounts and keeps the later of two writes that land out of order", async () => {
    const workspaceId = await seedWorkspace("user_limits_store");
    await writeWorkspaceSpendLimits(env.DB, workspaceId, { warnCents: 300, pauseCents: 500 }, NOW);
    expect((await readWorkspaceLimits(env.DB, workspaceId)).spend).toEqual({
      warnCents: 300,
      pauseCents: 500,
    });
    await writeWorkspaceSpendLimits(
      env.DB,
      workspaceId,
      { warnCents: 50, pauseCents: 80 },
      "2026-12-02T00:00:00.000Z",
    );
    expect((await readWorkspaceLimits(env.DB, workspaceId)).spend.pauseCents).toBe(500);
    await writeWorkspaceSpendLimits(env.DB, workspaceId, { warnCents: 50, pauseCents: 80 }, NOW);
    expect((await readWorkspaceLimits(env.DB, workspaceId)).spend.pauseCents).toBe(80);
  });

  it("refuses out-of-range amounts in the table itself", async () => {
    const workspaceId = await seedWorkspace("user_limits_check");
    for (const [warn, pause] of [
      [300, 200],
      [-1, 200],
      [0, 0],
      [0, MAX_SPEND_LIMIT_CENTS + 1],
    ]) {
      await expect(
        env.DB.prepare(
          "INSERT INTO workspace_limits (workspace_id, spend_warn_cents, spend_pause_cents, updated_at) VALUES (?, ?, ?, ?)",
        )
          .bind(workspaceId, warn, pause, NOW)
          .run(),
      ).rejects.toThrow();
    }
  });

  it("reads a row the CHECKs should have refused as the defaults", async () => {
    const stub = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ spend_warn_cents: "lots", spend_pause_cents: 200 }),
        }),
      }),
    } as unknown as D1Database;
    expect(await readWorkspaceLimits(stub, "ws_any")).toEqual(DEFAULT_WORKSPACE_LIMITS);
    const inverted = {
      prepare: () => ({
        bind: () => ({ first: async () => ({ spend_warn_cents: 500, spend_pause_cents: 200 }) }),
      }),
    } as unknown as D1Database;
    expect(await readWorkspaceLimits(inverted, "ws_any")).toEqual(DEFAULT_WORKSPACE_LIMITS);
  });

  it("keeps one workspace's amounts from another's", async () => {
    const mine = await seedWorkspace("user_limits_mine");
    await seedWorkspace("user_limits_theirs");
    await writeWorkspaceSpendLimits(env.DB, mine, { warnCents: 10, pauseCents: 20 }, NOW);
    expect(
      (await readWorkspaceLimits(env.DB, await deriveWorkspaceId("user_limits_theirs"))).spend,
    ).toEqual({ warnCents: 100, pauseCents: 200 });
  });
});

describe("matchLimitsRoute", () => {
  it("names the two routes and nothing else", () => {
    expect(matchLimitsRoute("/api/limits", "GET")).toEqual({ kind: "read" });
    expect(matchLimitsRoute("/api/limits/spend", "PUT")).toEqual({ kind: "set_spend" });
    expect(matchLimitsRoute("/api/limits", "PUT")).toBeNull();
    expect(matchLimitsRoute("/api/limits/spend", "GET")).toBeNull();
    expect(matchLimitsRoute("/api/limits/other", "PUT")).toBeNull();
  });
});

describe("handleLimits", () => {
  async function setup(subject: string) {
    const double = await createClerkDouble();
    const workspaceId = await seedWorkspace(subject);
    const routeEnv = {
      ...env,
      CLERK_JWT_KEY: double.jwtKey,
      ONCUE_USER_ALLOWLIST: subject,
    } as unknown as Env;
    const cache = createAllowlistCache();
    async function call(path: string, method: string, body?: unknown, raw?: string) {
      const authed = await double.requestAs(subject, `${ORIGIN}${path}`);
      const request = new Request(`${ORIGIN}${path}`, {
        method,
        headers: { cookie: authed.headers.get("cookie") ?? "", "content-type": "application/json" },
        body: raw ?? (body === undefined ? null : JSON.stringify(body)),
      });
      const route = matchLimitsRoute(path, method);
      if (route === null) {
        throw new Error(`no route for ${method} ${path}`);
      }
      return handleLimits(route, request, routeEnv, cache, () => NOW);
    }
    return { workspaceId, call, double, routeEnv, cache };
  }

  it("reads the defaults and sets the signed-in workspace's amounts", async () => {
    const { call, workspaceId } = await setup("user_limits_route");
    expect(await (await call("/api/limits", "GET")).json()).toEqual({
      spend: { warnCents: 100, pauseCents: 200 },
    });
    const set = await call("/api/limits/spend", "PUT", { warnCents: 250, pauseCents: 500 });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ spend: { warnCents: 250, pauseCents: 500 } });
    const row = await env.DB.prepare(
      "SELECT updated_at FROM workspace_limits WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .first<{ updated_at: string }>();
    expect(row?.updated_at).toBe(NOW);
  });

  it("refuses amounts out of range, of the wrong type, with extra keys, or not JSON", async () => {
    const { call } = await setup("user_limits_bad");
    for (const body of [
      { warnCents: 300, pauseCents: 200 },
      { warnCents: -1, pauseCents: 200 },
      { warnCents: 0, pauseCents: 0 },
      { warnCents: 1.5, pauseCents: 200 },
      { warnCents: "100", pauseCents: 200 },
      { warnCents: 100 },
      { warnCents: 100, pauseCents: 200, raisedCents: 0 },
      { warnCents: 0, pauseCents: MAX_SPEND_LIMIT_CENTS + 1 },
      [100, 200],
      null,
    ]) {
      const answer = await call("/api/limits/spend", "PUT", body);
      expect(answer.status).toBe(400);
      expect(await answer.json()).toEqual({ error: "invalid_request", reason: "spend" });
    }
    const garbled = await call("/api/limits/spend", "PUT", undefined, "not json");
    expect(garbled.status).toBe(400);
    expect(await (await call("/api/limits", "GET")).json()).toEqual({
      spend: { warnCents: 100, pauseCents: 200 },
    });
  });

  it("stamps a change with the Worker's clock when none is given", async () => {
    const { double, routeEnv, cache, workspaceId } = await setup("user_limits_clock");
    const authed = await double.requestAs("user_limits_clock", `${ORIGIN}/api/limits/spend`);
    const before = Date.now();
    const set = await handleLimits(
      { kind: "set_spend" },
      new Request(`${ORIGIN}/api/limits/spend`, {
        method: "PUT",
        headers: { cookie: authed.headers.get("cookie") ?? "" },
        body: JSON.stringify({ warnCents: 100, pauseCents: 400 }),
      }),
      routeEnv,
      cache,
    );
    expect(set.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT updated_at FROM workspace_limits WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .first<{ updated_at: string }>();
    expect(Date.parse(row?.updated_at ?? "")).toBeGreaterThanOrEqual(before - 1000);
  });

  it("answers 401 without a session and 403 off the allowlist", async () => {
    const { routeEnv, cache, double } = await setup("user_limits_auth");
    const anonymous = await handleLimits(
      { kind: "read" },
      new Request(`${ORIGIN}/api/limits`),
      routeEnv,
      cache,
    );
    expect(anonymous.status).toBe(401);
    const stranger = await double.requestAs("user_not_listed", `${ORIGIN}/api/limits`);
    const refused = await handleLimits(
      { kind: "set_spend" },
      new Request(`${ORIGIN}/api/limits/spend`, {
        method: "PUT",
        headers: { cookie: stranger.headers.get("cookie") ?? "" },
        body: JSON.stringify({ warnCents: 100, pauseCents: 200 }),
      }),
      routeEnv,
      cache,
    );
    expect(refused.status).toBe(403);
  });
});
