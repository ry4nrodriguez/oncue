import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import worker from "../index";
import { createClerkDouble } from "../test/clerk-double";
import { createBody, eventTypes, seedSessionIndex, stubFor, waitFor } from "../test/session-world";
import { extractCostSessionId, handleSessionCost } from "./session-cost";

const url = (sessionId: string) => `https://oncue.example/api/sessions/${sessionId}/cost`;

function envWith(overrides: Record<string, unknown>): Env {
  return { ...env, ...overrides } as unknown as Env;
}

/** A session on the fake driver, so its object holds a session row to record usage against. */
async function fakeSession(sessionId: string, workspaceId: string): Promise<void> {
  await seedSessionIndex(sessionId, workspaceId);
  const stub = stubFor(sessionId);
  await runInDurableObject(stub, async (instance) => {
    Object.assign((instance as unknown as { env: Env }).env, {
      ONCUE_SANDBOX_CONTROLLER_ORIGIN: "",
      ONCUE_SANDBOX_CONTROLLER_TOKEN: "",
    });
    await instance.createSession(createBody(sessionId, { workspaceId, modalCredential: null }));
  });
  await waitFor(async () => (await eventTypes(stub)).includes("sandbox.attached"), "attachment");
}

describe("extractCostSessionId", () => {
  it("extracts the session id from the cost path and nothing else", () => {
    expect(extractCostSessionId("/api/sessions/sess_1/cost")).toBe("sess_1");
    expect(extractCostSessionId("/api/sessions/sess_1/cost/extra")).toBeNull();
    expect(extractCostSessionId("/api/sessions//cost")).toBeNull();
  });
});

describe("handleSessionCost", () => {
  it("refuses anything but a read", async () => {
    const response = await handleSessionCost(
      new Request(url("sess_cost_post"), { method: "POST" }),
      env,
      "sess_cost_post",
      createAllowlistCache(),
    );
    expect(response.status).toBe(405);
  });

  it("denies an unauthenticated request, through the Worker's own routing", async () => {
    const context = createExecutionContext();
    const response = await worker.fetch(new Request(url("sess_cost_anon")), env, context);
    await waitOnExecutionContext(context);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("denies a session owned by someone else, reading the same as a missing one", async () => {
    await seedSessionIndex("sess_cost_victim", await deriveWorkspaceId("cost_victim"));
    const double = await createClerkDouble();
    const as = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "cost_attacker" });
    for (const sessionId of ["sess_cost_victim", "sess_cost_nobody"]) {
      const response = await handleSessionCost(
        await double.requestAs("cost_attacker", url(sessionId)),
        as,
        sessionId,
        createAllowlistCache(),
      );
      expect(response.status).toBe(403);
    }
  });

  it("answers the owner with the object's reading, never cached", async () => {
    const subject = "cost_owner";
    await fakeSession("sess_cost_owned", await deriveWorkspaceId(subject));
    const double = await createClerkDouble();
    const as = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });

    const empty = await handleSessionCost(
      await double.requestAs(subject, url("sess_cost_owned")),
      as,
      "sess_cost_owned",
      createAllowlistCache(),
    );
    expect(empty.status).toBe(200);
    expect(empty.headers.get("cache-control")).toBe("no-store");
    expect(await empty.json()).toEqual({ cost: null });

    await stubFor("sess_cost_owned").fetch("https://session/internal/usage", {
      method: "POST",
      body: JSON.stringify({
        provider: "openai",
        modelId: "gpt-6-luna",
        tokens: {
          inputTokens: 10,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
        cacheWrite1hTokens: 0,
        interrupted: false,
        longContext: false,
        costNanoUsd: 1,
        costSource: "list",
        priceFrom: "2026-01-01",
      }),
    });
    const read = await handleSessionCost(
      await double.requestAs(subject, url("sess_cost_owned")),
      as,
      "sess_cost_owned",
      createAllowlistCache(),
    );
    expect(await read.json()).toMatchObject({
      cost: {
        totalNanoUsd: 1,
        partial: false,
        models: [{ modelId: "gpt-6-luna", costNanoUsd: 1 }],
      },
    });
  });

  it("answers 502 when the object cannot be reached or answers with an error", async () => {
    const subject = "cost_owner_down";
    await seedSessionIndex("sess_cost_down", await deriveWorkspaceId(subject));
    const double = await createClerkDouble();
    const withObject = (answer: () => Promise<Response>): Env =>
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        SESSION: {
          idFromName: (name: string) => env.SESSION.idFromName(name),
          get: () => ({ fetch: answer }),
        },
      });

    const unreachable = await handleSessionCost(
      await double.requestAs(subject, url("sess_cost_down")),
      withObject(async () => {
        throw new Error("object unreachable");
      }),
      "sess_cost_down",
      createAllowlistCache(),
    );
    expect(unreachable.status).toBe(502);
    expect(await unreachable.json()).toEqual({ error: "failed to reach the session object" });

    const refused = await handleSessionCost(
      await double.requestAs(subject, url("sess_cost_down")),
      withObject(async () => new Response("no", { status: 500 })),
      "sess_cost_down",
      createAllowlistCache(),
    );
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: "the session object could not read its cost" });
  });
});
