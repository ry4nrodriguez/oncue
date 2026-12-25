// The session's stored cost (record 06, "Cost") through the object's real
// seams: the broker's priced report over `/internal/usage`, the rows it
// leaves, and the reading `/internal/cost` answers with.

import { runInDurableObject } from "cloudflare:test";
import { MAX_USAGE_MODELS, parseCommittedEvent } from "@oncue/protocol";
import { describe, expect, it, vi } from "vitest";
import type { UsageReport } from "../broker/usage-ledger";
import {
  eventsOfType,
  finishRun,
  MODAL_CREDENTIAL,
  readyBridge,
  registerSessionWorlds,
  sessionOnRealDriver,
  stubFor,
} from "../test/session-world";
import { parseUsageReport } from "./object/usage";
import { parseReportCost, type SessionCost } from "./object/usage-cost";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

type World = Awaited<ReturnType<typeof sessionOnRealDriver>>;
type Stub = World["stub"];

/** A report as an older broker sent it: tokens and no cost. */
const UNPRICED_SHAPE: UsageReport = {
  provider: "anthropic",
  modelId: "claude-sonnet-5",
  tokens: {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  },
  cacheWrite1hTokens: 0,
  interrupted: false,
  longContext: false,
};

function priced(costNanoUsd: number, overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    ...UNPRICED_SHAPE,
    costNanoUsd,
    costSource: "list",
    priceFrom: "2026-01-01",
    ...overrides,
  };
}

async function send(stub: Stub, body: unknown): Promise<unknown> {
  const response = await stub.fetch("https://session/internal/usage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function costOf(stub: Stub): Promise<SessionCost | null> {
  const response = await stub.fetch("https://session/internal/cost");
  expect(response.status).toBe(200);
  return (await response.json()) as SessionCost | null;
}

/** Makes the object look as one did before costs were stored: its usage rows and none of cost. */
const forgetCosts = (stub: Stub) =>
  runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("DELETE FROM model_cost");
  });

const sinceOf = (stub: Stub) =>
  runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql.exec<{ since: string }>("SELECT since FROM usage_mark").toArray()[0]
        ?.since ?? null,
  );

async function quietWorld(sessionId: string) {
  const world = await sessionOnRealDriver(sessionId);
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  await finishRun(world, bridge);
  return world;
}

describe("parseReportCost", () => {
  it("is empty for a report with no cost, as an older broker sends", () => {
    expect(parseReportCost({})).toEqual({});
  });

  it("takes a list price with its schedule's date, and an unpriced call at nothing", () => {
    expect(
      parseReportCost({ costNanoUsd: 5, costSource: "list", priceFrom: "2026-01-01" }),
    ).toEqual({ costNanoUsd: 5, costSource: "list", priceFrom: "2026-01-01" });
    expect(parseReportCost({ costNanoUsd: 0, costSource: "unpriced" })).toEqual({
      costNanoUsd: 0,
      costSource: "unpriced",
    });
  });

  it.each([
    ["a cost alone", { costNanoUsd: 5 }],
    ["a source alone", { costSource: "list" }],
    ["a date alone", { priceFrom: "2026-01-01" }],
    ["a list price with no date", { costNanoUsd: 5, costSource: "list" }],
    [
      "a list price with a time",
      { costNanoUsd: 5, costSource: "list", priceFrom: "2026-01-01T00:00:00Z" },
    ],
    ["a negative cost", { costNanoUsd: -1, costSource: "list", priceFrom: "2026-01-01" }],
    ["a fraction", { costNanoUsd: 0.5, costSource: "list", priceFrom: "2026-01-01" }],
    [
      "a cost past a safe integer",
      { costNanoUsd: 2 ** 53, costSource: "list", priceFrom: "2026-01-01" },
    ],
    ["a cost as text", { costNanoUsd: "5", costSource: "list", priceFrom: "2026-01-01" }],
    ["an unpriced call that cost something", { costNanoUsd: 1, costSource: "unpriced" }],
    [
      "an unpriced call with a date",
      { costNanoUsd: 0, costSource: "unpriced", priceFrom: "2026-01-01" },
    ],
    ["a source OnCue does not name", { costNanoUsd: 0, costSource: "invoice" }],
  ])("refuses %s", (_name, body) => {
    expect(parseReportCost(body)).toBeNull();
  });
});

describe("parseUsageReport with a cost", () => {
  it("still takes a report with no cost fields, unchanged", () => {
    expect(parseUsageReport(UNPRICED_SHAPE)).toEqual(UNPRICED_SHAPE);
  });

  it("takes the cost fields beside the tokens", () => {
    expect(parseUsageReport(priced(42))).toEqual(priced(42));
  });

  it("refuses a malformed cost, and a key that is neither a report's nor a cost's", () => {
    expect(parseUsageReport({ ...UNPRICED_SHAPE, costNanoUsd: -1 })).toBeNull();
    expect(parseUsageReport({ ...priced(42), costCurrency: "USD" })).toBeNull();
  });
});

describe("the stored cost", () => {
  it("is null for a session with no model calls", async () => {
    const world = await quietWorld("sess_cost_none");
    expect(await costOf(world.stub)).toBeNull();
  });

  it("sums each call's cost as the broker priced it, and never prices it again", async () => {
    const world = await quietWorld("sess_cost_sum");
    await send(world.stub, priced(2_000_000_000));
    await send(world.stub, priced(500));
    await send(world.stub, priced(7, { modelId: "claude-opus-5-5", priceFrom: "2026-06-01" }));

    expect(await costOf(world.stub)).toEqual({
      since: await sinceOf(world.stub),
      models: [
        {
          provider: "anthropic",
          modelId: "claude-opus-5-5",
          costNanoUsd: 7,
          pricedCalls: 1,
          unpricedCalls: 0,
          priceFrom: "2026-06-01",
          estimate: null,
        },
        {
          provider: "anthropic",
          modelId: "claude-sonnet-5",
          // The figures as sent: two million input tokens at $2 would be $4, but
          // the stored cost is what each call was charged when it ended.
          costNanoUsd: 2_000_000_500,
          pricedCalls: 2,
          unpricedCalls: 0,
          priceFrom: "2026-01-01",
          estimate: null,
        },
      ],
      totalNanoUsd: 2_000_000_507,
      partial: false,
    });
  });

  it("leaves the usage event as it was, so a client released before costs reads it", async () => {
    const world = await quietWorld("sess_cost_event");
    await send(world.stub, priced(2_000_000_000));
    const [event] = await eventsOfType(world.stub, "usage.updated");
    // The strict parser an installed client carries refuses an event with a field it does not know.
    expect(parseCommittedEvent(event).ok).toBe(true);
    const payload = (event as { payload: { models: Record<string, unknown>[] } }).payload;
    expect(Object.keys(payload.models[0] ?? {}).sort()).toEqual([
      "cacheWrite1hTokens",
      "calls",
      "interruptedCalls",
      "longContextCalls",
      "modelId",
      "provider",
      "tokens",
    ]);
  });

  it("counts an unpriced call, and a report with no cost, as calls with no price, and says the total is partial", async () => {
    const world = await quietWorld("sess_cost_unpriced");
    await send(world.stub, priced(100));
    await send(world.stub, { ...UNPRICED_SHAPE, costNanoUsd: 0, costSource: "unpriced" });
    await send(world.stub, UNPRICED_SHAPE);

    const cost = await costOf(world.stub);
    expect(cost?.models[0]).toMatchObject({
      costNanoUsd: 100,
      pricedCalls: 1,
      unpricedCalls: 2,
      // An unpriced call names no schedule, so the last priced one's stands.
      priceFrom: "2026-01-01",
      estimate: null,
    });
    expect(cost).toMatchObject({ totalNanoUsd: 100, partial: true });
  });

  it("holds a total at the largest number JSON carries exactly", async () => {
    const world = await quietWorld("sess_cost_cap");
    await send(world.stub, priced(Number.MAX_SAFE_INTEGER));
    await send(world.stub, priced(Number.MAX_SAFE_INTEGER));
    await send(world.stub, priced(1, { modelId: "claude-opus-5-5" }));

    const cost = await costOf(world.stub);
    expect(cost?.models[1]?.costNanoUsd).toBe(Number.MAX_SAFE_INTEGER);
    expect(cost?.totalNanoUsd).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("estimates the calls an object kept before it stored costs, at the first tier on the ledger's first day", async () => {
    const world = await quietWorld("sess_cost_baseline");
    // Two calls of a million input tokens, recorded before costs were.
    await send(world.stub, UNPRICED_SHAPE);
    await send(world.stub, { ...UNPRICED_SHAPE, longContext: true });
    await forgetCosts(world.stub);
    // The first priced call keeps those two apart as the baseline.
    await send(world.stub, priced(123));
    await send(world.stub, priced(1));

    const cost = await costOf(world.stub);
    expect(cost?.models).toEqual([
      {
        provider: "anthropic",
        modelId: "claude-sonnet-5",
        costNanoUsd: 124,
        pricedCalls: 2,
        unpricedCalls: 0,
        priceFrom: "2026-01-01",
        // Two million input tokens at Sonnet 5's $2 per million.
        estimate: { calls: 2, nanoUsd: 4_000_000_000, longContextCalls: 1 },
      },
    ]);
    expect(cost).toMatchObject({ totalNanoUsd: 4_000_000_124, partial: true });
  });

  it("estimates the whole of a model's usage when it has had no priced call since", async () => {
    const world = await quietWorld("sess_cost_old_only");
    await send(world.stub, { ...UNPRICED_SHAPE, longContext: true });
    await forgetCosts(world.stub);

    expect((await costOf(world.stub))?.models[0]).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-5",
      costNanoUsd: 0,
      pricedCalls: 0,
      unpricedCalls: 0,
      priceFrom: null,
      estimate: { calls: 1, nanoUsd: 2_000_000_000, longContextCalls: 1 },
    });
  });

  it("gives no estimate's figure for a model OnCue carries no price for", async () => {
    const world = await quietWorld("sess_cost_unknown");
    await send(world.stub, { ...UNPRICED_SHAPE, modelId: "claude-unknown" });
    await forgetCosts(world.stub);
    // A row from a provider this Worker does not know, as a newer one might have left.
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO model_usage (provider, model_id, calls, interrupted_calls, long_context_calls,
           input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens,
           output_tokens, reasoning_tokens)
         VALUES ('elsewhere', 'model-x', 1, 0, 0, 10, 0, 0, 0, 0, 0)`,
      );
    });

    const cost = await costOf(world.stub);
    expect(cost?.models.map((model) => model.estimate)).toEqual([
      { calls: 1, nanoUsd: null, longContextCalls: 0 },
      { calls: 1, nanoUsd: null, longContextCalls: 0 },
    ]);
    expect(cost).toMatchObject({ totalNanoUsd: 0, partial: true });
  });

  it("gives no estimate's figure for calls from before any price OnCue carries", async () => {
    const world = await quietWorld("sess_cost_before_prices");
    await send(world.stub, UNPRICED_SHAPE);
    await forgetCosts(world.stub);
    // A ledger that began before the model's first schedule has no price to estimate at.
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE usage_mark SET since = '2025-06-01T00:00:00.000Z'");
    });

    const cost = await costOf(world.stub);
    expect(cost?.models[0]?.estimate).toEqual({ calls: 1, nanoUsd: null, longContextCalls: 0 });
    expect(cost).toMatchObject({ totalNanoUsd: 0, partial: true });
  });

  it("reads at most the ledger's own bound of models", async () => {
    const world = await quietWorld("sess_cost_bound");
    for (let index = 0; index <= MAX_USAGE_MODELS; index += 1) {
      await send(
        world.stub,
        priced(1, { modelId: `claude-model-${String(index).padStart(3, "0")}` }),
      );
    }
    // The ledger refuses a model past its bound, so no cost row is made for it either.
    const rows = await runInDurableObject(world.stub, (_instance, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM model_cost").toArray(),
    );
    expect(rows[0]?.n).toBe(MAX_USAGE_MODELS);
    expect((await costOf(world.stub))?.models).toHaveLength(MAX_USAGE_MODELS);
  });

  it("is null once a delete has reached the session, before and after its storage is erased", async () => {
    const world = await quietWorld("sess_cost_erased");
    await send(world.stub, priced(9));
    await runInDurableObject(world.stub, (instance) =>
      instance.deleteSession({ requestedByUserId: "user_1", modalCredential: MODAL_CREDENTIAL }),
    );
    expect(await costOf(world.stub)).toBeNull();
    expect(await runInDurableObject(world.stub, (instance) => instance.eraseSession())).toEqual({
      kind: "erased",
    });
    expect(await costOf(world.stub)).toBeNull();
    // The erase took the cost rows with everything else.
    const rows = await runInDurableObject(world.stub, (_instance, state) =>
      state.storage.sql.exec("SELECT 1 FROM model_cost").toArray(),
    );
    expect(rows).toEqual([]);
  });

  it("is null for an object that holds no session", async () => {
    expect(await costOf(stubFor("sess_cost_no_session"))).toBeNull();
  });
});
