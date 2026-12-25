import { describe, expect, it } from "vitest";
import { parseSessionCostResponse, sessionCostPath } from "./session-cost";

const SINCE = "2026-12-03T10:00:00.000Z";

function model(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: "anthropic",
    modelId: "claude-sonnet-5",
    costNanoUsd: 1_500_000_000,
    pricedCalls: 3,
    unpricedCalls: 0,
    priceFrom: "2026-01-01",
    estimate: null,
    ...overrides,
  };
}

function body(models: unknown[], totalNanoUsd: unknown = 1_500_000_000): unknown {
  return { cost: { since: SINCE, models, totalNanoUsd, partial: false } };
}

describe("parseSessionCostResponse", () => {
  it("reads a stored cost in dollars", () => {
    expect(parseSessionCostResponse(200, body([model()]))).toEqual({
      kind: "cost",
      cost: {
        since: SINCE,
        usd: 1.5,
        estimatedCalls: 0,
        estimatedLongContextCalls: 0,
        unpricedCalls: 0,
      },
    });
  });

  it("reads a session with no calls yet as no cost", () => {
    expect(parseSessionCostResponse(200, { cost: null })).toEqual({ kind: "cost", cost: null });
  });

  it("counts the calls an estimate covers, those it prices low, and those with no price", () => {
    const result = parseSessionCostResponse(
      200,
      body(
        [
          model({ estimate: { calls: 4, nanoUsd: 200, longContextCalls: 1 } }),
          model({
            modelId: "claude-unknown",
            costNanoUsd: 0,
            pricedCalls: 0,
            unpricedCalls: 2,
            estimate: { calls: 5, nanoUsd: null, longContextCalls: 0 },
          }),
        ],
        1_500_000_200,
      ),
    );
    expect(result).toEqual({
      kind: "cost",
      cost: {
        since: SINCE,
        usd: 1.5000002,
        estimatedCalls: 9,
        estimatedLongContextCalls: 1,
        // Two unpriced calls, and five whose estimate has no price.
        unpricedCalls: 7,
      },
    });
  });

  it("has no dollar figure when nothing in the ledger has a price", () => {
    const result = parseSessionCostResponse(
      200,
      body([model({ costNanoUsd: 0, pricedCalls: 0, unpricedCalls: 1 })], 0),
    );
    expect(result).toMatchObject({ kind: "cost", cost: { usd: null, unpricedCalls: 1 } });
    // An estimate with a price is a figure, even with no priced call yet.
    expect(
      parseSessionCostResponse(
        200,
        body(
          [
            model({
              costNanoUsd: 0,
              pricedCalls: 0,
              estimate: { calls: 1, nanoUsd: 0, longContextCalls: 0 },
            }),
          ],
          0,
        ),
      ),
    ).toMatchObject({ kind: "cost", cost: { usd: 0 } });
  });

  it.each([401, 403])("is denied on %s", (status) => {
    expect(parseSessionCostResponse(status, { error: "forbidden" })).toEqual({ kind: "denied" });
  });

  it.each([
    ["an older Worker's 404", 404, { error: "not found" }],
    ["a failed object", 502, { error: "failed to reach the session object" }],
    ["a body that is not an object", 200, "cost"],
    ["a body with no cost", 200, {}],
    ["a cost that is not an object", 200, { cost: 5 }],
    ["a cost with no start", 200, { cost: { models: [], totalNanoUsd: 0 } }],
    ["a total that is not a count", 200, body([], -1)],
    ["models that are not a list", 200, { cost: { since: SINCE, models: {}, totalNanoUsd: 0 } }],
    ["a model that is not an object", 200, body([null])],
    ["a model with a fractional cost", 200, body([model({ costNanoUsd: 0.5 })])],
    ["a model with no call count", 200, body([model({ pricedCalls: undefined })])],
    ["a model with no unpriced count", 200, body([model({ unpricedCalls: "0" })])],
    ["an estimate that is not an object", 200, body([model({ estimate: 3 })])],
    [
      "an estimate with no calls",
      200,
      body([model({ estimate: { nanoUsd: 0, longContextCalls: 0 } })]),
    ],
    [
      "an estimate with no long-context count",
      200,
      body([model({ estimate: { calls: 1, nanoUsd: 0 } })]),
    ],
    [
      "an estimate with a negative figure",
      200,
      body([model({ estimate: { calls: 1, nanoUsd: -1, longContextCalls: 0 } })]),
    ],
  ])("reads %s as unreachable, so the estimate stands", (_name, status, raw) => {
    expect(parseSessionCostResponse(status, raw)).toEqual({ kind: "unreachable" });
  });
});

describe("sessionCostPath", () => {
  it("encodes the id as one path segment", () => {
    expect(sessionCostPath("sess_1")).toBe("/api/sessions/sess_1/cost");
    expect(sessionCostPath("a/b")).toBe("/api/sessions/a%2Fb/cost");
  });
});
