// The session's cost so far (`sessionCostSoFar`), read from the object's own
// ledger: what a spending limit reads, current to the last report.

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { UsageReport } from "../broker/usage-ledger";
import {
  registerSessionWorlds,
  type SessionWorld,
  sessionOnRealDriver,
} from "../test/session-world";
import { estimateCost } from "../usage/price";
import { sessionCostSoFar } from "./object/usage";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

function report(
  provider: string,
  modelId: string,
  overrides: Partial<UsageReport> = {},
): UsageReport {
  return {
    provider,
    modelId,
    tokens: {
      inputTokens: 1000,
      outputTokens: 100,
      cachedInputTokens: 2000,
      cacheWriteTokens: 50,
      reasoningTokens: 10,
    },
    cacheWrite1hTokens: 0,
    interrupted: false,
    longContext: false,
    ...overrides,
  } as UsageReport;
}

async function send(world: SessionWorld, body: UsageReport): Promise<void> {
  const response = await world.stub.fetch("https://session/internal/usage", {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(await response.json()).toMatchObject({ kind: "recorded" });
}

const costOf = (world: SessionWorld) =>
  runInDurableObject(world.stub, (instance) => sessionCostSoFar(instance));

const ONE_CALL = {
  inputTokens: 1000,
  cachedInputTokens: 2000,
  cacheWriteTokens: 50,
  cacheWrite1hTokens: 0,
  outputTokens: 100,
  reasoningTokens: 10,
  longContextCalls: 0,
};

describe("a session's cost so far", () => {
  it("is nothing before any call, and every model's calls at list prices after", async () => {
    const world = await sessionOnRealDriver("ses_cost_sum");
    expect(await costOf(world)).toMatchObject({
      kind: "cost",
      since: null,
      calls: 0,
      estimatedUsd: 0,
      unpriced: false,
      costLow: false,
      longContext: false,
    });

    await send(world, report("anthropic", "claude-sonnet-4-5-20250929"));
    await send(world, report("anthropic", "claude-sonnet-4-5-20250929"));
    await send(world, report("openai", "gpt-6-luna"));
    const cost = await costOf(world);
    const sonnet = estimateCost("anthropic", "claude-sonnet-4-5-20250929", ONE_CALL).usd ?? 0;
    const luna = estimateCost("openai", "gpt-6-luna", ONE_CALL).usd ?? 0;
    expect(cost).toMatchObject({ kind: "cost", calls: 3, unpriced: false });
    expect(cost.kind === "cost" && cost.since).toEqual(expect.any(String));
    expect(cost.kind === "cost" ? cost.estimatedUsd : null).toBeCloseTo(2 * sonnet + luna, 12);
  });

  it("leaves an unpriced model out and says so, and says when the estimate is low", async () => {
    const world = await sessionOnRealDriver("ses_cost_unpriced");
    await send(world, report("anthropic", "claude-not-in-the-catalog"));
    expect(await costOf(world)).toMatchObject({ calls: 1, estimatedUsd: null, unpriced: true });

    await send(world, report("openai", "gpt-6-luna", { cacheWrite1hTokens: 500 }));
    await send(world, report("openai", "gpt-6-luna", { longContext: true }));
    const cost = await costOf(world);
    expect(cost).toMatchObject({ calls: 3, unpriced: true, costLow: true, longContext: true });
    expect(cost.kind === "cost" ? cost.estimatedUsd : null).toBeGreaterThan(0);
  });

  it("is none for an object that holds no session, or one that was erased", async () => {
    const world = await sessionOnRealDriver("ses_cost_erased");
    await runInDurableObject(world.stub, (instance) => {
      (instance as unknown as { erased: boolean }).erased = true;
    });
    expect(await costOf(world)).toEqual({ kind: "none" });
  });
});
