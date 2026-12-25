import { ANTHROPIC_MESSAGES_USAGE } from "@oncue/models/usage-reader";
import {
  ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
  ANTHROPIC_ANSWER_USAGE,
  answerStreamChunks,
} from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import { OPENAI_LONG_CONTEXT_ABOVE } from "./providers/catalog";
import { readUsage, type StreamEnd, type StreamUsage } from "./stream-usage";
import { type UsageReport, usageReportOf } from "./usage-ledger";

/** When the calls ended; each is priced at the list in force that day. */
const AT = "2026-12-03T10:00:00.000Z";

/** Every token a report counts, each once. */
function total(report: UsageReport): number {
  const { tokens } = report;
  return (
    tokens.inputTokens +
    tokens.cachedInputTokens +
    tokens.cacheWriteTokens +
    report.cacheWrite1hTokens +
    tokens.outputTokens +
    tokens.reasoningTokens
  );
}

describe("usageReportOf, Anthropic", () => {
  const call = { provider: "anthropic", modelId: "claude-opus-5-5", at: AT } as const;

  it("takes the counters as reported, with the 1-hour write out of the write total", () => {
    const report = usageReportOf({
      ...call,
      usage: {
        inputTokens: 8,
        outputTokens: 377,
        cacheReadTokens: 11_333,
        cacheWriteTokens: 927,
        cacheWrite1hTokens: 327,
      },
      ended: "complete",
    });
    expect(report).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      tokens: {
        inputTokens: 8,
        cachedInputTokens: 11_333,
        cacheWriteTokens: 600,
        outputTokens: 377,
        reasoningTokens: 0,
      },
      cacheWrite1hTokens: 327,
      interrupted: false,
      longContext: false,
      // Opus 5.5 at $4 in, $0.20 read, $5 and $8 written, $20 out per million:
      // 32,000 + 2,266,600 + 3,000,000 + 2,616,000 + 7,540,000 nanodollars.
      costNanoUsd: 15_454_600,
      costSource: "list",
      priceFrom: "2026-01-01",
    });
    // Disjoint: the kinds sum to what the provider billed, with no token counted twice.
    expect(total(report)).toBe(8 + 11_333 + 927 + 377);
  });

  it("counts a write with no split as all short-lived", () => {
    const report = usageReportOf({
      ...call,
      usage: { inputTokens: 2, outputTokens: 253, cacheReadTokens: 9_402, cacheWriteTokens: 457 },
      ended: "complete",
    });
    expect(report.tokens.cacheWriteTokens).toBe(457);
    expect(report.cacheWrite1hTokens).toBe(0);
  });

  it("never counts a write below zero when the 1-hour part is all there is, or exceeds the total", () => {
    const alone = usageReportOf({
      ...call,
      usage: { inputTokens: 1, outputTokens: 1, cacheWrite1hTokens: 500 },
      ended: "complete",
    });
    expect(alone.tokens.cacheWriteTokens).toBe(0);
    expect(alone.cacheWrite1hTokens).toBe(500);
    const over = usageReportOf({
      ...call,
      usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 100, cacheWrite1hTokens: 500 },
      ended: "complete",
    });
    expect(over.tokens.cacheWriteTokens).toBe(0);
    expect(over.cacheWrite1hTokens).toBe(500);
  });

  it("does not take reasoning out of the output: thinking is inside it", () => {
    const report = usageReportOf({
      ...call,
      usage: { inputTokens: 10, outputTokens: 900, reasoningTokens: 400 },
      ended: "complete",
    });
    expect(report.tokens.outputTokens).toBe(900);
    expect(report.tokens.reasoningTokens).toBe(0);
  });

  it("counts the input an interrupted call had reported, and none of its output", () => {
    // What `message_start` carries: the input and cache counters, and a placeholder output.
    const report = usageReportOf({
      ...call,
      usage: {
        inputTokens: 8,
        outputTokens: 1,
        cacheReadTokens: 11_333,
        cacheWriteTokens: 927,
        cacheWrite1hTokens: 327,
      },
      ended: "cancelled",
    });
    expect(report.interrupted).toBe(true);
    expect(report.tokens).toEqual({
      inputTokens: 8,
      cachedInputTokens: 11_333,
      cacheWriteTokens: 600,
      outputTokens: 0,
      reasoningTokens: 0,
    });
    expect(report.cacheWrite1hTokens).toBe(327);
  });

  it("is never long-context on a model priced flat across its window, however much the call read", () => {
    const report = usageReportOf({
      ...call,
      usage: { inputTokens: 900_000, outputTokens: 10, cacheReadTokens: 50_000 },
      ended: "complete",
    });
    expect(report.longContext).toBe(false);
  });

  it("marks a Haiku 5.5 call over 100,000 input tokens, cache included, and not one exactly at it", () => {
    const haiku = { provider: "anthropic", modelId: "claude-haiku-5-5", at: AT } as const;
    // Anthropic's input excludes the cache, so the line is drawn on the sum.
    const at = usageReportOf({
      ...haiku,
      usage: { inputTokens: 40_000, cacheReadTokens: 50_000, cacheWriteTokens: 10_000 },
      ended: "complete",
    });
    expect(at.longContext).toBe(false);
    const over = usageReportOf({
      ...haiku,
      usage: { inputTokens: 40_001, cacheReadTokens: 50_000, cacheWriteTokens: 10_000 },
      ended: "complete",
    });
    expect(over.longContext).toBe(true);
  });

  it("marks nothing for a model the catalog does not list", () => {
    const report = usageReportOf({
      provider: "anthropic",
      modelId: "claude-unknown",
      usage: { inputTokens: 5_000_000 },
      ended: "complete",
      at: AT,
    });
    expect(report.longContext).toBe(false);
    // No price is carried for it, so the call is counted and named unpriced, never guessed.
    expect(report).toMatchObject({ costNanoUsd: 0, costSource: "unpriced" });
    expect(report).not.toHaveProperty("priceFrom");
  });

  it("counts a model the catalog does not list as its provider counts", () => {
    const usage = {
      inputTokens: 1_000,
      cacheReadTokens: 400,
      outputTokens: 50,
      reasoningTokens: 30,
    };
    const of = (provider: "google" | "xai" | "meta" | "openai") =>
      usageReportOf({ provider, modelId: "not-listed", usage, ended: "complete", at: AT }).tokens;
    // Google reports thinking beside its answer; the Responses providers inside it.
    expect(of("google")).toMatchObject({ inputTokens: 600, outputTokens: 50, reasoningTokens: 30 });
    for (const provider of ["openai", "xai", "meta"] as const) {
      expect(of(provider)).toMatchObject({
        inputTokens: 600,
        outputTokens: 20,
        reasoningTokens: 30,
      });
    }
  });

  it("reads the recorded answer through the stream reader to the same report", async () => {
    const encoder = new TextEncoder();
    const ends: [StreamUsage, StreamEnd][] = [];
    const body = readUsage(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of answerStreamChunks(33)) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      }),
      ANTHROPIC_MESSAGES_USAGE,
      (usage, ended) => ends.push([usage, ended]),
    );
    await new Response(body).text();
    const [usage, ended] = ends[0] ?? [{}, "cancelled" as const];
    const report = usageReportOf({ ...call, usage, ended });
    expect(report.tokens).toEqual({
      inputTokens: ANTHROPIC_ANSWER_USAGE.inputTokens,
      cachedInputTokens: ANTHROPIC_ANSWER_USAGE.cacheReadTokens,
      cacheWriteTokens:
        ANTHROPIC_ANSWER_USAGE.cacheWriteTokens - ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
      outputTokens: ANTHROPIC_ANSWER_USAGE.outputTokens,
      reasoningTokens: 0,
    });
    expect(report.cacheWrite1hTokens).toBe(ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS);
    expect(report.interrupted).toBe(false);
  });
});

describe("usageReportOf, OpenAI", () => {
  const call = { provider: "openai", modelId: "gpt-6-sol", at: AT } as const;

  it("takes cache reads and writes out of the input, and reasoning out of the output", () => {
    const report = usageReportOf({
      ...call,
      usage: {
        inputTokens: 14_250,
        outputTokens: 1_840,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 2_500,
        reasoningTokens: 1_280,
      },
      ended: "complete",
    });
    expect(report).toEqual({
      provider: "openai",
      modelId: "gpt-6-sol",
      tokens: {
        inputTokens: 2_750,
        cachedInputTokens: 9_000,
        cacheWriteTokens: 2_500,
        outputTokens: 560,
        reasoningTokens: 1_280,
      },
      cacheWrite1hTokens: 0,
      interrupted: false,
      longContext: false,
      // GPT-6 Sol at $2 in, $0.20 read, $2.50 written, $10 out, reasoning as output:
      // 5,500,000 + 1,800,000 + 6,250,000 + 18,400,000 nanodollars.
      costNanoUsd: 31_950_000,
      costSource: "list",
      priceFrom: "2026-01-01",
    });
    // Disjoint: the kinds sum to the provider's input plus its output.
    expect(total(report)).toBe(14_250 + 1_840);
  });

  it("holds a difference at zero when the provider's parts exceed its total", () => {
    const report = usageReportOf({
      ...call,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 90,
        cacheWriteTokens: 40,
        reasoningTokens: 70,
      },
      ended: "complete",
    });
    expect(report.tokens.inputTokens).toBe(0);
    expect(report.tokens.outputTokens).toBe(0);
  });

  it("counts nothing but the interruption for a call cut off before its usage", () => {
    const report = usageReportOf({ ...call, usage: {}, ended: "cancelled" });
    expect(report).toEqual({
      provider: "openai",
      modelId: "gpt-6-sol",
      tokens: {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      cacheWrite1hTokens: 0,
      interrupted: true,
      longContext: false,
      costNanoUsd: 0,
      costSource: "list",
      priceFrom: "2026-01-01",
    });
  });

  it("drops the output of an interrupted call even when a count had passed", () => {
    const report = usageReportOf({
      ...call,
      usage: { inputTokens: 500, outputTokens: 300, reasoningTokens: 200 },
      ended: "cancelled",
    });
    expect(report.tokens.inputTokens).toBe(500);
    expect(report.tokens.outputTokens).toBe(0);
    expect(report.tokens.reasoningTokens).toBe(0);
  });

  it("marks a call past the short-context line as long-context, counting cached input toward it", () => {
    const at = usageReportOf({
      ...call,
      usage: { inputTokens: OPENAI_LONG_CONTEXT_ABOVE, outputTokens: 10 },
      ended: "complete",
    });
    expect(at.longContext).toBe(false);
    const past = usageReportOf({
      ...call,
      usage: {
        inputTokens: OPENAI_LONG_CONTEXT_ABOVE + 1,
        outputTokens: 10,
        cacheReadTokens: OPENAI_LONG_CONTEXT_ABOVE - 5_000,
      },
      ended: "complete",
    });
    expect(past.longContext).toBe(true);
    expect(past.tokens.inputTokens).toBe(5_001);
  });

  it("counts an answer that named no counters as a call with no tokens", () => {
    const report = usageReportOf({ ...call, usage: {}, ended: "complete" });
    expect(total(report)).toBe(0);
    expect(report.interrupted).toBe(false);
  });
});

describe("usageReportOf, the price of a call", () => {
  it("prices a Haiku 5.5 call over its line at the higher tier, and one exactly at it at the first", () => {
    const haiku = { provider: "anthropic", modelId: "claude-haiku-5-5", at: AT } as const;
    const at = usageReportOf({
      ...haiku,
      usage: { inputTokens: 40_000, cacheReadTokens: 50_000, cacheWriteTokens: 10_000 },
      ended: "complete",
    });
    // $0.10 in, $0.01 read, $0.125 written: 4,000,000 + 500,000 + 1,250,000.
    expect(at.costNanoUsd).toBe(5_750_000);
    const over = usageReportOf({
      ...haiku,
      usage: { inputTokens: 40_001, cacheReadTokens: 50_000, cacheWriteTokens: 10_000 },
      ended: "complete",
    });
    // Every token at the higher tier, not only those past the line.
    expect(over.costNanoUsd).toBe(20_000_500 + 2_500_000 + 6_250_000);
  });

  it("charges an interrupted call's input and none of its output", () => {
    const report = usageReportOf({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      usage: { inputTokens: 500, outputTokens: 300 },
      ended: "cancelled",
      at: AT,
    });
    expect(report.costNanoUsd).toBe(2_000_000);
  });

  it("prices a call made under a model's older id at that model's price", () => {
    const report = usageReportOf({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      usage: { inputTokens: 1_000_000 },
      ended: "complete",
      at: AT,
    });
    expect(report).toMatchObject({ costNanoUsd: 3_000_000_000, costSource: "list" });
  });

  it("names a call made before any price OnCue carries unpriced", () => {
    const report = usageReportOf({
      provider: "openai",
      modelId: "gpt-6-sol",
      usage: { inputTokens: 1_000 },
      ended: "complete",
      at: "2025-12-31T23:59:59.999Z",
    });
    expect(report).toMatchObject({ costNanoUsd: 0, costSource: "unpriced", longContext: false });
    expect(report.tokens.inputTokens).toBe(1_000);
  });
});
