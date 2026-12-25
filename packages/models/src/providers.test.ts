import { describe, expect, it } from "vitest";
import { countCall } from "./count";
import type { ModelEntry, ModelProvider } from "./entry";
import {
  costOfCall,
  findEntry,
  META_EMBER_LONG_TIER_START,
  MODEL_ENTRIES,
  reaches,
  scheduleAt,
  XAI_LONG_TIER_START,
} from "./index";
import {
  answerCountsOf,
  createUsageReader,
  GOOGLE_GENERATE_CONTENT_USAGE,
  OPENAI_RESPONSES_USAGE,
} from "./usage-reader";

function entry(provider: ModelProvider, modelId: string): ModelEntry {
  const found = findEntry(provider, modelId);
  if (found === null) {
    throw new Error(`${modelId} is missing`);
  }
  return found;
}

const AT = "2026-12-03T10:00:00.000Z";

describe("Google's counting", () => {
  it("takes cache reads out of the prompt and keeps thinking beside the answer", () => {
    const counted = countCall("google", {
      inputTokens: 10_500,
      cacheReadTokens: 8_000,
      outputTokens: 1_000,
      reasoningTokens: 2_000,
    });
    expect(counted).toEqual({
      input: 2_500,
      cacheRead: 8_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      output: 1_000,
      reasoning: 2_000,
    });
    // 2,500 × $1.50 + 8,000 × $0.075 + (1,000 + 2,000) × $7.50 per million.
    expect(costOfCall(entry("google", "gemini-4-hydrogen"), counted, AT)?.nanoUsd).toBe(26_850_000);
  });

  it("reads missing counters as zero and holds a cache larger than its prompt at zero", () => {
    expect(countCall("google", {})).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      output: 0,
      reasoning: 0,
    });
    expect(countCall("google", { inputTokens: 3, cacheReadTokens: 5 }).input).toBe(0);
  });

  it("reads the last chunk's usage, the tool prompt summed into the prompt", () => {
    const chunk = (usage: object, text: string) =>
      `data: ${JSON.stringify({
        responseId: "r-1",
        candidates: [{ content: { parts: [{ text, thoughtSignature: "c2ln" }] } }],
        usageMetadata: usage,
      })}\r\n\r\n`;
    const stream =
      chunk({ promptTokenCount: 10_000, cachedContentTokenCount: 8_000 }, "Hel") +
      chunk(
        {
          promptTokenCount: 10_000,
          toolUsePromptTokenCount: 500,
          cachedContentTokenCount: 8_000,
          candidatesTokenCount: 1_000,
          thoughtsTokenCount: 2_000,
          totalTokenCount: 13_500,
        },
        '"usageMetadata":{"promptTokenCount":999999}',
      );
    const reader = createUsageReader(GOOGLE_GENERATE_CONTENT_USAGE);
    reader.push(stream);
    const reading = reader.end();
    expect(answerCountsOf(reading)).toEqual({
      inputTokens: 10_500,
      cacheReadTokens: 8_000,
      outputTokens: 1_000,
      reasoningTokens: 2_000,
    });
    expect(reading.ids).toEqual({ answerId: "r-1" });
  });
});

describe("xAI's prices", () => {
  it("matches the charge xAI's own streaming example reports", () => {
    // usage: input 1,270 with 1,152 cached; output 294 with 252 reasoning;
    // cost_in_usd_ticks 25,760,000, which is $0.002576.
    const reader = createUsageReader(OPENAI_RESPONSES_USAGE);
    reader.push(
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_x",
          usage: {
            input_tokens: 1_270,
            input_tokens_details: { cached_tokens: 1_152 },
            output_tokens: 294,
            output_tokens_details: { reasoning_tokens: 252 },
            total_tokens: 1_564,
            cost_in_usd_ticks: 25_760_000,
          },
        },
      })}\n\n`,
    );
    const counted = countCall("openai-responses", answerCountsOf(reader.end()));
    expect(costOfCall(entry("xai", "grok-4.7"), counted, AT)?.nanoUsd).toBe(2_576_000);
  });

  it("reprices the whole request from 200,000 prompt tokens, that number included", () => {
    expect(XAI_LONG_TIER_START).toEqual({ tokens: 200_000, inclusive: true });
    expect(reaches(XAI_LONG_TIER_START, 199_999)).toBe(false);
    expect(reaches(XAI_LONG_TIER_START, 200_000)).toBe(true);
    const grok = entry("xai", "grok-4.3");
    const call = countCall("openai-responses", { inputTokens: 200_000, outputTokens: 1_000 });
    // 200,000 × $2.50 + 1,000 × $5 per million.
    expect(costOfCall(grok, call, AT)?.nanoUsd).toBe(505_000_000);
  });

  it("knows a model by its moving alias in history", () => {
    expect(findEntry("xai", "grok-4.7-latest")?.modelId).toBe("grok-4.7");
  });
});

describe("Meta's prices", () => {
  it("reprices Muse Ember only over 200,000 input tokens", () => {
    expect(META_EMBER_LONG_TIER_START).toEqual({ tokens: 200_000, inclusive: false });
    const ember = entry("meta", "muse-ember-1.0");
    const at = (input: number) =>
      costOfCall(ember, countCall("openai-responses", { inputTokens: input }), AT)?.nanoUsd;
    // 200,000 × $0.10, then 200,001 × $0.30, per million.
    expect(at(200_000)).toBe(20_000_000);
    expect(at(200_001)).toBe(60_000_300);
  });

  it("carries no contributor id, whose content Meta may train on", () => {
    for (const model of MODEL_ENTRIES.meta) {
      expect(model.modelId).not.toMatch(/contributor/);
      expect(model.effort?.levels).not.toContain("none");
    }
  });
});

describe("Google's dated prices", () => {
  it("doubles Gemini 3.8 Flash from 2027-01-01", () => {
    const flash = entry("google", "gemini-3.8-flash");
    expect(scheduleAt(flash, "2026-12-31T23:59:59Z")?.tiers[0]?.input).toBe(0.75);
    expect(scheduleAt(flash, "2027-01-01T00:00:00Z")?.tiers[0]?.input).toBe(1.5);
  });

  it("ends Gemini 4 Carbon's introductory price on 2026-11-30", () => {
    const carbon = entry("google", "gemini-4-carbon");
    expect(scheduleAt(carbon, "2026-11-30T12:00:00Z")?.tiers[0]?.output).toBe(10);
    expect(scheduleAt(carbon, AT)?.tiers[0]?.output).toBe(20);
  });

  it("gives Gemini 3 its input budget beside its output, and Gemini 4 one shared window", () => {
    expect(entry("google", "gemini-3.8-flash").context).toEqual({
      window: 1_114_112,
      maxInput: 1_048_576,
      maxOutput: 65_536,
    });
    expect(entry("google", "gemini-4-neon").context.maxInput).toBeNull();
  });
});
