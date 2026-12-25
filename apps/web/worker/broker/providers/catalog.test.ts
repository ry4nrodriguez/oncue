import { MODEL_ENTRIES, MODEL_PROVIDERS, scheduleAt } from "@oncue/models";
import { describe, expect, it } from "vitest";
import { PROVIDER_IDS } from "./adapter";
import {
  ANTHROPIC_MODELS,
  acceptsEffort,
  CACHE_PRICES_AS_OF,
  catalogFor,
  EFFORT_LEVELS,
  findModel,
  HOLD_UNDER_LONG_CONTEXT,
  harnessWindowOf,
  inputLimit,
  isEffortLevel,
  OPENAI_LONG_CONTEXT_ABOVE,
  OPENAI_MODELS,
  PRICES_AS_OF,
  pastLongContextLine,
  recommendedModel,
  retiredModels,
  selectableModels,
  specOf,
} from "./catalog";

// The table's internal soundness, so nothing downstream needs a fallback arm.
// The rows themselves are transcriptions of provider pages.
describe("the model catalog", () => {
  const all = [...ANTHROPIC_MODELS, ...OPENAI_MODELS];

  it("names each model once, under its own provider", () => {
    const ids = all.map((spec) => spec.modelId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of ANTHROPIC_MODELS) {
      expect(spec.provider).toBe("anthropic");
    }
    for (const spec of OPENAI_MODELS) {
      expect(spec.provider).toBe("openai");
    }
  });

  it("recommends exactly one current model per provider", () => {
    for (const provider of PROVIDER_IDS) {
      expect(catalogFor(provider).filter((spec) => spec.recommended)).toHaveLength(1);
      expect(recommendedModel(provider).status).toBe("current");
    }
    expect(recommendedModel("anthropic").modelId).toBe("claude-opus-5-5");
    expect(recommendedModel("openai").modelId).toBe("gpt-6.2-sol");
  });

  it("says which models read images, true only where a source was read (composer attachments)", () => {
    // Every row reads images.
    expect(all.filter((spec) => spec.imageInput).map((spec) => spec.modelId)).toEqual([
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-sonnet-5",
      "claude-fable-5-1",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-5-20250929",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-astra",
    ]);
  });

  it("gives every model with effort a default among its own levels, and adaptive thinking", () => {
    for (const spec of all) {
      if (spec.effort === null) {
        expect(spec.defaultEffort).toBeNull();
        expect(spec.thinking).not.toBe("adaptive");
        continue;
      }
      expect(spec.effort.length).toBeGreaterThan(0);
      expect(spec.defaultEffort).not.toBeNull();
      expect(spec.effort).toContain(spec.defaultEffort);
      expect(spec.thinking).toBe("adaptive");
      // Levels are listed in the catalog's own ascending order, each once.
      const ranks = spec.effort.map((level) => EFFORT_LEVELS.indexOf(level));
      expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
      expect(new Set(ranks).size).toBe(ranks.length);
    }
  });

  it("carries the documented facts that matter most: which models refuse none, and each status", () => {
    for (const id of ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol"]) {
      expect(findModel("openai", id)?.effort).not.toContain("none");
    }
    expect(findModel("openai", "gpt-6-sol")?.effort).toContain("none");
    expect(findModel("openai", "gpt-6.1-terra")?.effort).toContain("none");
    expect(all.filter((spec) => spec.status === "legacy").map((spec) => spec.modelId)).toEqual([
      "claude-sonnet-5",
      "claude-fable-5-1",
      "claude-haiku-4-5-20251001",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-astra",
    ]);
    // Anthropic retired Sonnet 4.5 on 2026-11-30.
    expect(
      all.filter((spec) => spec.status === "history_only").map((spec) => spec.modelId),
    ).toEqual(["claude-sonnet-4-5-20250929"]);
    expect(findModel("anthropic", "claude-haiku-4-5-20251001")?.effort).toBeNull();
    for (const spec of all) {
      expect(spec.contextWindow).toBeGreaterThan(0);
      expect(spec.maxOutput).toBeGreaterThan(0);
      expect(spec.price.inputPerMTok).toBeGreaterThan(0);
      expect(spec.price.outputPerMTok).toBeGreaterThan(0);
      expect(spec.name.length).toBeGreaterThan(0);
    }
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("prices a cache read below input and a cache write above it, as both providers do", () => {
    for (const spec of all) {
      expect(spec.price.cacheReadPerMTok).toBeGreaterThan(0);
      expect(spec.price.cacheReadPerMTok).toBeLessThan(spec.price.inputPerMTok);
      // Both providers price a short-lived cache write at 1.25 times input:
      // Anthropic's 5-minute write and OpenAI's 30-minute one, as of `CACHE_PRICES_AS_OF`.
      expect(spec.price.cacheWritePerMTok).toBeCloseTo(spec.price.inputPerMTok * 1.25, 6);
    }
    // Opus 5.5 and Sonnet 5.5 read their cache at 0.05 times input, Fable 5.2
    // and 5.1 at 0.025; the rest of Anthropic's at 0.1.
    const read = (id: string) => findModel("anthropic", id)?.price.cacheReadPerMTok;
    expect(read("claude-opus-5-5")).toBe(0.2);
    expect(read("claude-sonnet-5-5")).toBe(0.1);
    expect(read("claude-fable-5-2")).toBe(0.2);
    expect(read("claude-fable-5-1")).toBe(0.25);
    expect(read("claude-sonnet-5")).toBe(0.2);
    expect(findModel("anthropic", "claude-sonnet-4-5-20250929")?.price.cacheReadPerMTok).toBe(0.3);
    expect(CACHE_PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("lists a 1-hour cache write price for every Anthropic model, at twice input, and none for OpenAI", () => {
    for (const spec of ANTHROPIC_MODELS) {
      // Anthropic's 1-hour write is 2 times base input on every model the pricing page lists.
      expect(spec.price.cacheWrite1hPerMTok).toBeCloseTo(spec.price.inputPerMTok * 2, 6);
    }
    for (const spec of OPENAI_MODELS) {
      expect(spec.price.cacheWrite1hPerMTok).toBeUndefined();
    }
  });

  it("draws each model's long-context line with its provider's own edge, inside its window", () => {
    for (const spec of OPENAI_MODELS) {
      expect(spec.longContext).toEqual({ tokens: OPENAI_LONG_CONTEXT_ABOVE, inclusive: false });
      expect(spec.contextWindow).toBeGreaterThan(OPENAI_LONG_CONTEXT_ABOVE);
    }
    expect(findModel("anthropic", "claude-haiku-5-5")?.longContext).toEqual({
      tokens: 100_000,
      inclusive: false,
    });
    expect(
      ANTHROPIC_MODELS.filter((spec) => spec.longContext !== null).map((spec) => spec.modelId),
    ).toEqual(["claude-haiku-5-5"]);
  });

  it("caps OpenAI's input below the window less the output, and reads a run against the cap", () => {
    for (const spec of OPENAI_MODELS) {
      expect(spec.maxInput).toBe(922_000);
      expect(spec.maxInput).toBeLessThanOrEqual(spec.contextWindow - spec.maxOutput);
      expect(inputLimit(spec)).toBe(922_000);
    }
    for (const spec of ANTHROPIC_MODELS) {
      expect(spec.maxInput).toBeNull();
      expect(inputLimit(spec)).toBe(spec.contextWindow);
    }
  });

  it("holds no harness under a price line by default, and an OpenAI one at the line when switched on", () => {
    expect(HOLD_UNDER_LONG_CONTEXT).toEqual({
      anthropic: false,
      openai: false,
      google: false,
      xai: false,
      meta: false,
    });
    const OPENAI_HELD = { ...HOLD_UNDER_LONG_CONTEXT, openai: true };
    for (const spec of OPENAI_MODELS) {
      expect(harnessWindowOf(spec)).toBeNull();
      expect(harnessWindowOf(spec, OPENAI_HELD)).toBe(OPENAI_LONG_CONTEXT_ABOVE);
    }
    for (const spec of ANTHROPIC_MODELS) {
      expect(harnessWindowOf(spec, OPENAI_HELD)).toBeNull();
    }
    const sol = findModel("openai", "gpt-6.2-sol");
    if (sol === null) {
      throw new Error("GPT-6.2 Sol is missing");
    }
    // An "at or over" line holds one token under it; no line holds nothing.
    expect(
      harnessWindowOf({ ...sol, longContext: { tokens: 200_000, inclusive: true } }, OPENAI_HELD),
    ).toBe(199_999);
    expect(harnessWindowOf({ ...sol, longContext: null }, OPENAI_HELD)).toBeNull();
    // A line past the input cap holds at the cap.
    expect(
      harnessWindowOf(
        { ...sol, longContext: { tokens: 2_000_000, inclusive: false } },
        OPENAI_HELD,
      ),
    ).toBe(922_000);
  });

  it("puts a call exactly on an exclusive line under it, and one over it past it", () => {
    const over = { tokens: 100_000, inclusive: false };
    const atOrOver = { tokens: 200_000, inclusive: true };
    expect(pastLongContextLine(null, 5_000_000)).toBe(false);
    expect(pastLongContextLine(over, 100_000)).toBe(false);
    expect(pastLongContextLine(over, 100_001)).toBe(true);
    expect(pastLongContextLine(atOrOver, 199_999)).toBe(false);
    expect(pastLongContextLine(atOrOver, 200_000)).toBe(true);
  });

  it("offers every model but the retired ones, and keeps the retired ones findable", () => {
    for (const provider of PROVIDER_IDS) {
      const offered = selectableModels(provider);
      const retired = retiredModels(provider);
      expect(offered.length + retired.length).toBe(catalogFor(provider).length);
      expect(offered.every((spec) => spec.status !== "history_only")).toBe(true);
      expect(retired.every((spec) => spec.status === "history_only")).toBe(true);
    }
    expect(findModel("anthropic", "claude-sonnet-4-5-20250929")?.status).toBe("history_only");
  });

  it("finds a model by id under its provider only", () => {
    expect(findModel("anthropic", "claude-opus-5-5")?.name).toBe("Claude Opus 5.5");
    expect(findModel("openai", "claude-opus-5-5")).toBeNull();
    expect(findModel("anthropic", "not-a-model")).toBeNull();
  });

  it("accepts an effort only from the model's own list, and null only where there is no list", () => {
    const opus = findModel("anthropic", "claude-opus-5-5");
    const haiku = findModel("anthropic", "claude-haiku-4-5-20251001");
    const astra = findModel("openai", "gpt-6-astra");
    if (opus === null || haiku === null || astra === null) {
      throw new Error("catalog rows missing");
    }
    expect(acceptsEffort(opus, "medium")).toBe(true);
    expect(acceptsEffort(opus, "none")).toBe(false);
    expect(acceptsEffort(opus, null)).toBe(false);
    expect(acceptsEffort(haiku, null)).toBe(true);
    expect(acceptsEffort(haiku, "low")).toBe(false);
    expect(acceptsEffort(astra, "none")).toBe(false);
    expect(acceptsEffort(astra, "max")).toBe(true);
  });

  it("tells a level from any other value", () => {
    expect(isEffortLevel("xhigh")).toBe(true);
    expect(isEffortLevel("very high")).toBe(false);
    expect(isEffortLevel(3)).toBe(false);
    expect(isEffortLevel(null)).toBe(false);
  });

  it("recommends the row the table flags, for every provider", () => {
    for (const provider of PROVIDER_IDS) {
      const flagged = catalogFor(provider).find((spec) => spec.recommended);
      expect(recommendedModel(provider)).toBe(flagged);
    }
  });
});

describe("the catalog's source", () => {
  it("serves exactly the models package's providers", () => {
    expect(PROVIDER_IDS).toEqual(MODEL_PROVIDERS);
  });

  it("is the models package: every model it carries and no other, at the first tier's price in force on the date read", () => {
    for (const provider of PROVIDER_IDS) {
      const entries = MODEL_ENTRIES[provider];
      expect(catalogFor(provider).map((spec) => spec.modelId)).toEqual(
        entries.map((entry) => entry.modelId),
      );
      for (const entry of entries) {
        const spec = findModel(provider, entry.modelId);
        const schedule = scheduleAt(entry, PRICES_AS_OF);
        const first = schedule?.tiers[0];
        expect(spec).toMatchObject({
          name: entry.name,
          status: entry.status,
          contextWindow: entry.context.window,
          maxInput: entry.context.maxInput,
          longContext: schedule?.tiers[1]?.startsAt ?? null,
          price: {
            inputPerMTok: first?.input,
            outputPerMTok: first?.output,
            cacheReadPerMTok: first?.cacheRead,
          },
        });
      }
    }
  });
});

describe("specOf", () => {
  it("shows a model whose first price starts after the catalog's date at that first price", () => {
    const opus = MODEL_ENTRIES.anthropic.find((entry) => entry.modelId === "claude-opus-5-5");
    if (opus === undefined) {
      throw new Error("expected Opus 5.5 in the models package");
    }
    const first = opus.prices[0];
    if (first === undefined) {
      throw new Error("expected a price schedule");
    }
    const later = {
      ...opus,
      prices: [{ ...first, from: "2099-01-01", tiers: [{ ...first.tiers[0], input: 9 }] }],
    } as typeof opus;
    expect(specOf(later).price.inputPerMTok).toBe(9);
  });

  it("prices a cache write at the input rate for a model whose provider charges none apart", () => {
    const opus = MODEL_ENTRIES.anthropic.find((entry) => entry.modelId === "claude-opus-5-5");
    const first = opus?.prices[0];
    if (opus === undefined || first === undefined) {
      throw new Error("expected Opus 5.5 with a price schedule");
    }
    const implicit = {
      ...opus,
      prices: [{ ...first, tiers: [{ ...first.tiers[0], cacheWriteShort: null }] }],
    } as typeof opus;
    const price = specOf(implicit).price;
    expect(price.cacheWritePerMTok).toBe(price.inputPerMTok);
  });
});
