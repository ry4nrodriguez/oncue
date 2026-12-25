import { describe, expect, it } from "vitest";
import type { UsageFigures, UsageReport, UsageRow } from "./api/usage";
import {
  costText,
  dayText,
  estimateNotes,
  historyNote,
  rowLabel,
  runsText,
  sandboxText,
  tokensIn,
  tokensOut,
  tokensText,
} from "./usage-view";

const FIGURES: UsageFigures = {
  runs: null,
  calls: 3,
  interruptedCalls: 0,
  longContextCalls: 0,
  inputTokens: 1_000,
  cachedInputTokens: 20_000,
  cacheWriteTokens: 500,
  cacheWrite1hTokens: 50,
  outputTokens: 900,
  reasoningTokens: 100,
  estimatedUsd: 0.4567,
  unpriced: false,
  costLow: false,
  longContext: false,
  sandboxSeconds: 3725,
  sandboxSpans: 2,
};

function row(overrides: Partial<UsageRow>): UsageRow {
  return {
    key: "k",
    provider: null,
    modelId: null,
    modelName: null,
    runtimeId: null,
    sessionId: null,
    title: null,
    sessionState: null,
    ...FIGURES,
    ...overrides,
  };
}

function report(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    from: "2026-11-04",
    to: "2026-12-03",
    group: "day",
    pricesAsOf: "2026-09-23",
    recordedSince: "2026-12-01",
    totals: FIGURES,
    rows: [],
    truncated: false,
    ...overrides,
  };
}

describe("the usage view's words", () => {
  it("counts every token read as in, and output with reasoning as out", () => {
    expect(tokensIn(FIGURES)).toBe(21_550);
    expect(tokensOut(FIGURES)).toBe(1_000);
    expect(tokensText(21_550)).toBe("21.6k");
  });

  it("writes the estimate in dollars, and a dash where nothing had a price", () => {
    expect(costText(FIGURES)).toBe("$0.46");
    expect(costText({ ...FIGURES, estimatedUsd: 0 })).toBe("$0.00");
    expect(costText({ ...FIGURES, estimatedUsd: null })).toBe("—");
  });

  it("writes sandbox time in whole units, and a dash where it cannot be told apart", () => {
    expect(sandboxText(FIGURES)).toBe("1h 2m");
    expect(sandboxText({ ...FIGURES, sandboxSeconds: 0 })).toBe("0s");
    expect(sandboxText({ ...FIGURES, sandboxSeconds: null })).toBe("—");
  });

  it("names runs only where a run counts once", () => {
    expect(runsText(FIGURES)).toBeNull();
    expect(runsText({ ...FIGURES, runs: 1 })).toBe("1 run");
    expect(runsText({ ...FIGURES, runs: 4 })).toBe("4 runs");
  });

  it("writes a day short in its year and with the year outside it", () => {
    expect(dayText("2026-12-02", "2026-12-03")).toBe("Dec 2");
    expect(dayText("2025-01-31", "2026-12-03")).toBe("Jan 31, 2025");
  });

  it("labels each view's row by its day, model, harness, or session", () => {
    const today = "2026-12-03";
    expect(rowLabel(row({ key: "2026-12-01" }), "day", today)).toBe("Dec 1");
    expect(rowLabel(row({ key: "a/m", modelId: "m", modelName: "Model M" }), "model", today)).toBe(
      "Model M",
    );
    expect(rowLabel(row({ key: "a/m", modelId: "m" }), "model", today)).toBe("m");
    expect(rowLabel(row({ key: "a/m" }), "model", today)).toBe("a/m");
    expect(rowLabel(row({ key: "opencode", runtimeId: "opencode" }), "harness", today)).toBe(
      "OpenCode",
    );
    expect(rowLabel(row({ key: "someday", runtimeId: "someday" }), "harness", today)).toBe(
      "someday",
    );
    expect(rowLabel(row({ key: "x" }), "harness", today)).toBe("x");
    expect(rowLabel(row({ key: "ses", title: "Fix it" }), "session", today)).toBe("Fix it");
    expect(rowLabel(row({ key: "ses" }), "session", today)).toBe("Untitled session");
  });

  it("says the cost is an estimate from list prices, and each way it can fall short", () => {
    expect(estimateNotes(report())).toEqual([
      "Estimated cost, from list prices as of 2026-09-23. Your provider's bill may differ.",
    ]);
    expect(
      estimateNotes(
        report({
          pricesAsOf: null,
          totals: { ...FIGURES, unpriced: true, costLow: true, longContext: true },
        }),
      ),
    ).toEqual([
      "Estimated cost, from list prices.",
      "Some calls were to a model with no listed price and are not in the estimate.",
      "One-hour cache writes are priced at the 5-minute rate, so the estimate is low.",
      "Some calls were past a long-context limit, where prices are higher than listed.",
    ]);
  });

  it("says where the record starts, so an older session is not read as free", () => {
    expect(historyNote(report(), "2026-12-03")).toBe(
      "Usage is recorded from Dec 1. Sessions from before then have no history here.",
    );
    expect(historyNote(report({ recordedSince: null }), "2026-12-03")).toBe(
      "No usage recorded yet. Sessions from before usage was recorded have no history here.",
    );
  });
});
