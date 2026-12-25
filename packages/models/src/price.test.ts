import { describe, expect, it } from "vitest";
import { type CountedCall, countCall } from "./count";
import type { ModelEntry, PriceTier } from "./entry";
import { costOfCall, findEntry, reaches, scheduleAt, tierFor } from "./index";

const NONE: CountedCall = {
  input: 0,
  cacheRead: 0,
  cacheWriteShort: 0,
  cacheWriteLong: 0,
  output: 0,
  reasoning: 0,
};

function entry(provider: "anthropic" | "openai", modelId: string): ModelEntry {
  const found = findEntry(provider, modelId);
  if (found === null) {
    throw new Error(`${modelId} is missing`);
  }
  return found;
}

const AT = "2026-12-03T10:00:00.000Z";

function firstTier(model: ModelEntry): PriceTier {
  const tier = model.prices[0]?.tiers[0];
  if (tier === undefined) {
    throw new Error(`${model.modelId} has no price`);
  }
  return tier;
}

describe("a tier's edge", () => {
  it("is exclusive for 'over' and inclusive for 'at or over'", () => {
    expect(reaches(null, 0)).toBe(true);
    expect(reaches({ tokens: 100, inclusive: false }, 100)).toBe(false);
    expect(reaches({ tokens: 100, inclusive: false }, 101)).toBe(true);
    expect(reaches({ tokens: 200, inclusive: true }, 199)).toBe(false);
    expect(reaches({ tokens: 200, inclusive: true }, 200)).toBe(true);
  });

  it("puts a Haiku 5.5 call of exactly 100,000 input tokens, cache included, at the base price", () => {
    const haiku = entry("anthropic", "claude-haiku-5-5");
    const at = { ...NONE, input: 60_000, cacheRead: 30_000, cacheWriteShort: 10_000 };
    const base = costOfCall(haiku, at, AT);
    // 60,000 × $0.10 + 30,000 × $0.01 + 10,000 × $0.125 per million.
    expect(base).toEqual({ nanoUsd: 7_550_000, priceFrom: "2026-01-01", aboveFirstTier: false });
    // One more cached token takes the whole request to five times the price.
    const over = costOfCall(haiku, { ...at, cacheRead: 30_001 }, AT);
    expect(over).toEqual({ nanoUsd: 37_750_050, priceFrom: "2026-01-01", aboveFirstTier: true });
  });

  it("prices an OpenAI call over 272,000 input tokens at twice input and cache, and 1.5 times output", () => {
    const luna = entry("openai", "gpt-6-luna");
    const call = { ...NONE, input: 200_000, cacheRead: 72_000, output: 1_000, reasoning: 1_000 };
    // 200,000 × $0.10 + 72,000 × $0.01 + 2,000 × $0.50 per million.
    expect(costOfCall(luna, call, AT)?.nanoUsd).toBe(21_720_000);
    const long = costOfCall(luna, { ...call, input: 200_001 }, AT);
    // 200,001 × $0.20 + 72,000 × $0.02 + 2,000 × $0.75 per million.
    expect(long).toMatchObject({ nanoUsd: 42_940_200, aboveFirstTier: true });
  });

  it("prices each cache write at its own lifetime's price", () => {
    const opus = entry("anthropic", "claude-opus-5-5");
    // A million of each: $5 for the 5-minute write, $8 for the 1-hour write.
    expect(costOfCall(opus, { ...NONE, cacheWriteShort: 1_000_000 }, AT)?.nanoUsd).toBe(5e9);
    expect(costOfCall(opus, { ...NONE, cacheWriteLong: 1_000_000 }, AT)?.nanoUsd).toBe(8e9);
  });
});

describe("a dated price change", () => {
  const base = entry("openai", "gpt-6-luna");
  const changing: ModelEntry = {
    ...base,
    prices: [
      { from: "2026-01-01", tiers: [{ ...firstTier(base), input: 1 }] },
      { from: "2027-01-01", tiers: [{ ...firstTier(base), input: 2 }] },
    ],
  };
  const million = { ...NONE, input: 1_000_000 };

  it("applies from its first day, in UTC, and not the day before", () => {
    expect(costOfCall(changing, million, "2026-12-31T23:59:59.999Z")).toMatchObject({
      nanoUsd: 1e9,
      priceFrom: "2026-01-01",
    });
    expect(costOfCall(changing, million, "2027-01-01T00:00:00.000Z")).toMatchObject({
      nanoUsd: 2e9,
      priceFrom: "2027-01-01",
    });
    expect(scheduleAt(changing, "2027-01-01")?.from).toBe("2027-01-01");
  });

  it("prices nothing before the first schedule", () => {
    expect(scheduleAt(changing, "2025-12-31")).toBeNull();
    expect(costOfCall(changing, million, "2025-12-31T00:00:00.000Z")).toBeNull();
  });
});

describe("rounding", () => {
  const base = entry("anthropic", "claude-opus-5-5");
  const tiny: ModelEntry = {
    ...base,
    prices: [
      {
        from: "2026-01-01",
        tiers: [
          {
            startsAt: null,
            input: 0.0001234,
            cacheRead: 0,
            cacheWriteShort: null,
            cacheWriteLong: null,
            output: 0,
          },
        ],
      },
    ],
  };

  it("works in whole picodollars per token and rounds the call once to nanodollars", () => {
    // 123 picodollars a token: one token rounds to nothing, five to one nanodollar.
    expect(costOfCall(tiny, { ...NONE, input: 1 }, AT)?.nanoUsd).toBe(0);
    expect(costOfCall(tiny, { ...NONE, input: 5 }, AT)?.nanoUsd).toBe(1);
    expect(costOfCall(tiny, { ...NONE, input: 4 }, AT)?.nanoUsd).toBe(0);
  });

  it("prices a write with no listed price at the other lifetime's, then at input", () => {
    const one = { ...NONE, cacheWriteShort: 1_000_000, cacheWriteLong: 1_000_000 };
    // Both lifetimes at the input price: 2,000,000 × 123 picodollars.
    expect(costOfCall(tiny, one, AT)?.nanoUsd).toBe(246_000);
    const longOnly: ModelEntry = {
      ...tiny,
      prices: [
        {
          from: "2026-01-01",
          tiers: [{ ...firstTier(tiny), cacheWriteLong: 0.001 }],
        },
      ],
    };
    // Both lifetimes at the 1-hour price.
    expect(costOfCall(longOnly, one, AT)?.nanoUsd).toBe(2_000_000);
  });
});

describe("the provider's own usage, counted and priced", () => {
  it("prices an Anthropic answer from its usage block", () => {
    // usage: input_tokens 2,000, cache_read_input_tokens 50,000,
    // cache_creation_input_tokens 10,000 of which ephemeral_1h 4,000,
    // output_tokens 3,000 (thinking inside).
    const counted = countCall("anthropic", {
      inputTokens: 2_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 10_000,
      cacheWriteLongTokens: 4_000,
      outputTokens: 3_000,
    });
    const sonnet = entry("anthropic", "claude-sonnet-5-5");
    // 2,000 × $2 + 50,000 × $0.10 + 6,000 × $2.50 + 4,000 × $4 + 3,000 × $10 per million.
    expect(costOfCall(sonnet, counted, AT)?.nanoUsd).toBe(70_000_000);
  });

  it("prices an OpenAI answer whose input holds its cache and whose output holds its reasoning", () => {
    // usage: input_tokens 10,000 with input_tokens_details.cached_tokens 8,000;
    // output_tokens 1,500 with output_tokens_details.reasoning_tokens 1,000.
    const counted = countCall("openai-responses", {
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      outputTokens: 1_500,
      reasoningTokens: 1_000,
    });
    expect(counted).toEqual({
      input: 2_000,
      cacheRead: 8_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      output: 500,
      reasoning: 1_000,
    });
    const sol = entry("openai", "gpt-6.2-sol");
    // 2,000 × $2 + 8,000 × $0.10 + 1,500 × $10 per million.
    expect(costOfCall(sol, counted, AT)?.nanoUsd).toBe(19_800_000);
  });
});

describe("tierFor", () => {
  it("falls to the first tier for a call below every later one", () => {
    const schedule = entry("anthropic", "claude-haiku-5-5").prices[0];
    if (schedule === undefined) {
      throw new Error("no schedule");
    }
    expect(tierFor(schedule, 0)).toBe(schedule.tiers[0]);
    expect(tierFor(schedule, 100_001)).toBe(schedule.tiers[1]);
  });
});
