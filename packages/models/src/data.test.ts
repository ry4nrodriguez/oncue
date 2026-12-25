import { describe, expect, it } from "vitest";
import { inputLimit } from "./context";
import {
  findEntry,
  MODEL_ENTRIES,
  MODEL_PROVIDERS,
  type ModelEntry,
  type ModelProvider,
  reaches,
} from "./index";

function entryOf(provider: ModelProvider, modelId: string): ModelEntry {
  const found = findEntry(provider, modelId);
  if (found === null) {
    throw new Error(`${modelId} is missing`);
  }
  return found;
}

const ALL = MODEL_PROVIDERS.flatMap((provider) => MODEL_ENTRIES[provider]);

// The table's internal soundness, so nothing downstream needs a fallback arm.
describe("the model data", () => {
  it("names each model once, under its own provider, with an alias no other model uses", () => {
    for (const provider of MODEL_PROVIDERS) {
      const ids = MODEL_ENTRIES[provider].flatMap((entry) => [entry.modelId, ...entry.aliases]);
      expect(new Set(ids).size).toBe(ids.length);
      for (const entry of MODEL_ENTRIES[provider]) {
        expect(entry.provider).toBe(provider);
      }
    }
  });

  it("recommends exactly one current model per provider", () => {
    for (const provider of MODEL_PROVIDERS) {
      const recommended = MODEL_ENTRIES[provider].filter((entry) => entry.recommended);
      expect(recommended).toHaveLength(1);
      expect(recommended[0]?.status).toBe("current");
    }
  });

  it("orders every model's schedules by date and its tiers by where they start", () => {
    for (const entry of ALL) {
      expect(entry.prices.length).toBeGreaterThan(0);
      const dates = entry.prices.map((schedule) => schedule.from);
      expect([...dates].sort()).toEqual(dates);
      for (const schedule of entry.prices) {
        expect(schedule.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(schedule.tiers[0]?.startsAt).toBeNull();
        const starts = schedule.tiers.slice(1).map((tier) => tier.startsAt?.tokens ?? 0);
        expect([...starts].sort((a, b) => a - b)).toEqual(starts);
        for (const tier of schedule.tiers) {
          // A cache read costs less than input, a write more, and output most.
          expect(tier.cacheRead).toBeLessThan(tier.input);
          expect(tier.cacheWriteShort ?? tier.input).toBeGreaterThanOrEqual(tier.input);
          expect(tier.output).toBeGreaterThan(tier.input);
          // Every price is a whole number of picodollars a token.
          for (const price of [tier.input, tier.cacheRead, tier.cacheWriteShort, tier.output]) {
            const pico = (price ?? 0) * 1_000_000;
            expect(Math.abs(pico - Math.round(pico))).toBeLessThan(1e-6);
          }
        }
        // Each later tier costs more per token, and starts inside the input the model takes.
        for (const tier of schedule.tiers.slice(1)) {
          expect(tier.input).toBeGreaterThan(schedule.tiers[0]?.input ?? 0);
          expect(tier.startsAt?.tokens ?? 0).toBeLessThan(inputLimit(entry));
        }
      }
    }
  });

  it("gives every model with effort a default among its own levels", () => {
    for (const entry of ALL) {
      if (entry.effort === null) {
        expect(entry.thinking).toBe("extended");
      } else {
        expect(entry.effort.levels).toContain(entry.effort.default);
        expect(entry.thinking).toBe("adaptive");
      }
    }
  });

  it("cites a source read on a date for every model", () => {
    for (const entry of ALL) {
      expect(entry.sources.length).toBeGreaterThan(0);
      for (const source of entry.sources) {
        expect(source.url).toMatch(/^https:\/\//);
        expect(source.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });

  it("carries the edges found: Haiku 5.5 over 100,000 and OpenAI over 272,000", () => {
    const haiku = findEntry("anthropic", "claude-haiku-5-5")?.prices[0]?.tiers[1]?.startsAt ?? null;
    expect(haiku).toEqual({ tokens: 100_000, inclusive: false });
    for (const entry of MODEL_ENTRIES.openai) {
      expect(entry.prices[0]?.tiers[1]?.startsAt).toEqual({ tokens: 272_000, inclusive: false });
      expect(reaches(entry.prices[0]?.tiers[1]?.startsAt ?? null, 272_000)).toBe(false);
    }
  });

  it("finds a model by its alias, and nothing by an id it does not carry", () => {
    expect(findEntry("anthropic", "claude-haiku-4-5")?.modelId).toBe("claude-haiku-4-5-20251001");
    expect(findEntry("anthropic", "gpt-6-luna")).toBeNull();
  });

  it("caps OpenAI's input below its window, and reads Anthropic against the window", () => {
    expect(inputLimit(entryOf("openai", "gpt-6.2-sol"))).toBe(922_000);
    expect(inputLimit(entryOf("anthropic", "claude-opus-5-5"))).toBe(1_000_000);
  });
});
