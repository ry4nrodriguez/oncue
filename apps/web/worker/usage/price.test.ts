import { costOf } from "@oncue/client";
import { describe, expect, it } from "vitest";
import { catalogFor, findModel } from "../broker/providers/catalog";
import { estimateCost, PRICES_READ_ON, type PricedTokens } from "./price";

const TOKENS: PricedTokens = {
  inputTokens: 1_000_000,
  cachedInputTokens: 2_000_000,
  cacheWriteTokens: 300_000,
  cacheWrite1hTokens: 0,
  outputTokens: 40_000,
  reasoningTokens: 10_000,
  longContextCalls: 0,
};

describe("estimateCost", () => {
  it("prices each token kind at its list price, reasoning as output", () => {
    // Sonnet 4.5: $3 in, $15 out, $0.30 cache read, $3.75 cache write a million.
    const estimate = estimateCost("anthropic", "claude-sonnet-4-5-20250929", TOKENS);
    expect(estimate.usd).toBeCloseTo(3 + 2 * 0.3 + 0.3 * 3.75 + 0.05 * 15, 10);
    expect(estimate).toMatchObject({
      modelName: findModel("anthropic", "claude-sonnet-4-5-20250929")?.name,
      oneHourAtShortPrice: false,
      longContext: false,
    });
  });

  it("gives the same figure as the browser's estimate for every listed model", () => {
    for (const provider of ["anthropic", "openai"] as const) {
      for (const spec of catalogFor(provider)) {
        const tokens = { ...TOKENS, cacheWrite1hTokens: 70_000 };
        expect(estimateCost(provider, spec.modelId, tokens).usd, spec.modelId).toBeCloseTo(
          costOf(
            {
              input: tokens.inputTokens,
              cacheRead: tokens.cachedInputTokens,
              cacheWrite: tokens.cacheWriteTokens,
              cacheWrite1h: tokens.cacheWrite1hTokens,
              output: tokens.outputTokens + tokens.reasoningTokens,
            },
            spec.price,
          ),
          10,
        );
      }
    }
  });

  it("says a one-hour write was priced at the short write's price when the model lists none", () => {
    const spec = catalogFor("openai").find(
      (model) => model.price.cacheWrite1hPerMTok === undefined,
    );
    expect(spec).toBeDefined();
    const priced = estimateCost("openai", spec?.modelId ?? "", {
      ...TOKENS,
      cacheWrite1hTokens: 1_000_000,
    });
    expect(priced.oneHourAtShortPrice).toBe(true);
    expect(estimateCost("openai", spec?.modelId ?? "", TOKENS).oneHourAtShortPrice).toBe(false);
  });

  it("says when calls were past the long-context line", () => {
    expect(
      estimateCost("openai", "gpt-6-luna", { ...TOKENS, longContextCalls: 1 }).longContext,
    ).toBe(true);
  });

  it("has no price and no name for a model or provider the catalog does not list", () => {
    expect(estimateCost("anthropic", "claude-unknown", TOKENS)).toEqual({
      usd: null,
      modelName: null,
      oneHourAtShortPrice: false,
      longContext: false,
    });
    expect(estimateCost("oncue-fake", "fake", { ...TOKENS, longContextCalls: 2 })).toMatchObject({
      usd: null,
      longContext: true,
    });
  });

  it("costs nothing for no tokens", () => {
    const none = Object.fromEntries(
      Object.keys(TOKENS).map((key) => [key, 0]),
    ) as unknown as PricedTokens;
    expect(estimateCost("anthropic", "claude-sonnet-4-5-20250929", none).usd).toBe(0);
  });

  it("names the dates its prices were read", () => {
    expect(PRICES_READ_ON.prices).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(PRICES_READ_ON.cachePrices).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
