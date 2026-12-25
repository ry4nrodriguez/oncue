import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import { createClerkDouble } from "../test/clerk-double";
import { createBody, eventTypes, seedSessionIndex, stubFor, waitFor } from "../test/session-world";
import { estimateCost } from "./price";
import {
  extractSessionUsageId,
  handleSessionUsage,
  handleUsage,
  readSessionCostSoFar,
} from "./routes";

const NOW = () => new Date("2026-12-03T12:00:00.000Z");

function envWith(overrides: Record<string, string>): Env {
  return { ...env, ...overrides } as unknown as Env;
}

beforeEach(async () => {
  for (const table of ["usage_day", "usage_sandbox_day", "usage_run", "usage_sandbox_span"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

async function dayRow(workspaceId: string, calls: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO usage_day (workspace_id, day, provider, model_id, runtime_id, runs, calls,
       interrupted_calls, long_context_calls, input_tokens, cached_input_tokens, cache_write_tokens,
       cache_write_1h_tokens, output_tokens, reasoning_tokens)
     VALUES (?, '2026-12-02', 'anthropic', 'claude-sonnet-4-5-20250929', 'opencode', 1, ?, 0, 0, 1000, 0, 0, 0, 100, 0)`,
  )
    .bind(workspaceId, calls)
    .run();
}

describe("GET /api/usage", () => {
  const url = "https://oncue.example/api/usage";

  it("denies an unauthenticated request, and a subject not on the allowlist", async () => {
    expect((await handleUsage(new Request(url), env, createAllowlistCache(), NOW)).status).toBe(
      401,
    );
    const double = await createClerkDouble();
    const response = await handleUsage(
      await double.requestAs("usage_blocked", url),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "someone_else" }),
      createAllowlistCache(),
      NOW,
    );
    expect(response.status).toBe(403);
  });

  it("answers 400 with the reason for a range or grouping it cannot read", async () => {
    const double = await createClerkDouble();
    const response = await handleUsage(
      await double.requestAs("usage_reader", `${url}?group=everything`),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "usage_reader" }),
      createAllowlistCache(),
      NOW,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "group must be day, model, harness, or session",
    });
  });

  it("reads the caller's own workspace and nobody else's", async () => {
    const mine = await deriveWorkspaceId("usage_owner");
    await dayRow(mine, 3);
    await dayRow(await deriveWorkspaceId("usage_stranger"), 40);
    const double = await createClerkDouble();
    const response = await handleUsage(
      await double.requestAs("usage_owner", `${url}?from=2026-12-01&to=2026-12-03&group=model`),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "usage_owner" }),
      // The range is named, so the route's own clock is never read.
      createAllowlistCache(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      from: string;
      group: string;
      totals: { calls: number };
      rows: { key: string; calls: number }[];
    };
    expect(body).toMatchObject({ from: "2026-12-01", to: "2026-12-03", group: "model" });
    expect(body.totals.calls).toBe(3);
    expect(body.rows).toMatchObject([{ key: "anthropic/claude-sonnet-4-5-20250929", calls: 3 }]);
  });
});

describe("GET /api/sessions/:id/usage", () => {
  const url = (sessionId: string) => `https://oncue.example/api/sessions/${sessionId}/usage`;

  it("takes the session id from its own path and nothing else", () => {
    expect(extractSessionUsageId("/api/sessions/sess_1/usage")).toBe("sess_1");
    expect(extractSessionUsageId("/api/sessions/sess_1/usage/more")).toBeNull();
    expect(extractSessionUsageId("/api/sessions//usage")).toBeNull();
    expect(extractSessionUsageId("/api/usage")).toBeNull();
  });

  it("denies an unauthenticated request, and another workspace's session as if it were missing", async () => {
    expect(
      (
        await handleSessionUsage(
          new Request(url("ses_u_anon")),
          env,
          "ses_u_anon",
          createAllowlistCache(),
        )
      ).status,
    ).toBe(401);
    await seedSessionIndex("ses_u_victim", await deriveWorkspaceId("u_victim"));
    const double = await createClerkDouble();
    const attackerEnv = envWith({
      CLERK_JWT_KEY: double.jwtKey,
      ONCUE_USER_ALLOWLIST: "u_attacker",
    });
    for (const sessionId of ["ses_u_victim", "ses_u_nobody"]) {
      const response = await handleSessionUsage(
        await double.requestAs("u_attacker", url(sessionId)),
        attackerEnv,
        sessionId,
        createAllowlistCache(),
      );
      expect(response.status, sessionId).toBe(403);
    }
  });

  it("answers the owner's session's cost so far from its ledger", async () => {
    const subject = "u_owner";
    const workspaceId = await deriveWorkspaceId(subject);
    const sessionId = "ses_u_owned";
    await seedSessionIndex(sessionId, workspaceId);
    const stub = stubFor(sessionId);
    await runInDurableObject(stub, async (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, {
        ONCUE_SANDBOX_CONTROLLER_ORIGIN: "",
        ONCUE_SANDBOX_CONTROLLER_TOKEN: "",
      });
      await instance.createSession(createBody(sessionId, { workspaceId, modalCredential: null }));
    });
    await waitFor(async () => (await eventTypes(stub)).includes("run.queued"), "the first run");
    const double = await createClerkDouble();
    const ownerEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });

    const before = await handleSessionUsage(
      await double.requestAs(subject, url(sessionId)),
      ownerEnv,
      sessionId,
      createAllowlistCache(),
    );
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      kind: "cost",
      since: null,
      calls: 0,
      estimatedUsd: 0,
      unpriced: false,
    });

    const report = {
      provider: "anthropic",
      modelId: "claude-sonnet-4-5-20250929",
      tokens: {
        inputTokens: 1000,
        outputTokens: 200,
        cachedInputTokens: 5000,
        cacheWriteTokens: 300,
        reasoningTokens: 0,
      },
      cacheWrite1hTokens: 0,
      interrupted: false,
      longContext: false,
    };
    for (let index = 0; index < 2; index += 1) {
      const recorded = await stub.fetch("https://session/internal/usage", {
        method: "POST",
        body: JSON.stringify(report),
      });
      expect(await recorded.json()).toMatchObject({ kind: "recorded" });
    }

    const after = await handleSessionUsage(
      await double.requestAs(subject, url(sessionId)),
      ownerEnv,
      sessionId,
      createAllowlistCache(),
    );
    const body = (await after.json()) as {
      since: string | null;
      calls: number;
      estimatedUsd: number;
    };
    expect(after.status).toBe(200);
    expect(body.calls).toBe(2);
    expect(body.since).not.toBeNull();
    expect(body.estimatedUsd).toBeCloseTo(
      estimateCost("anthropic", "claude-sonnet-4-5-20250929", {
        inputTokens: 2000,
        cachedInputTokens: 10_000,
        cacheWriteTokens: 600,
        cacheWrite1hTokens: 0,
        outputTokens: 400,
        reasoningTokens: 0,
        longContextCalls: 0,
      }).usd ?? Number.NaN,
      12,
    );
  });

  it("answers 404 when the object holds no session, and 502 when the object cannot answer", async () => {
    const subject = "u_empty";
    await seedSessionIndex("ses_u_empty", await deriveWorkspaceId(subject));
    const double = await createClerkDouble();
    const response = await handleSessionUsage(
      await double.requestAs(subject, url("ses_u_empty")),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      "ses_u_empty",
      createAllowlistCache(),
    );
    expect(response.status).toBe(404);

    const failing = (fetch: () => Promise<Response>) =>
      ({
        ...env,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        SESSION: { idFromName: () => ({}), get: () => ({ fetch }) },
      }) as unknown as Env;
    for (const fetch of [
      async () => {
        throw new Error("evicted");
      },
      async () => new Response("no", { status: 500 }),
    ]) {
      const unreachable = await handleSessionUsage(
        await double.requestAs(subject, url("ses_u_empty")),
        failing(fetch),
        "ses_u_empty",
        createAllowlistCache(),
      );
      expect(unreachable.status).toBe(502);
    }
  });
});

describe("readSessionCostSoFar", () => {
  it("is the object's answer, for a caller in the Worker that has already authorized the session", async () => {
    expect(await readSessionCostSoFar(env, "ses_u_never_created")).toEqual({ kind: "none" });
  });
});
