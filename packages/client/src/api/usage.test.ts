import { describe, expect, it } from "vitest";
import {
  lastDays,
  parseReadSessionCostResponse,
  parseReadUsageResponse,
  parseUsageReport,
  sessionUsagePath,
  usagePath,
} from "./usage";

const FIGURES = {
  runs: null,
  calls: 10,
  interruptedCalls: 1,
  longContextCalls: 0,
  inputTokens: 2500,
  cachedInputTokens: 4000,
  cacheWriteTokens: 30,
  cacheWrite1hTokens: 3,
  outputTokens: 250,
  reasoningTokens: 25,
  estimatedUsd: 1.25,
  unpriced: false,
  costLow: true,
  longContext: false,
  sandboxSeconds: 660,
  sandboxSpans: 3,
};

const REPORT = {
  from: "2026-11-04",
  to: "2026-12-03",
  group: "session",
  pricesReadOn: { prices: "2026-09-23", cachePrices: "2026-10-05" },
  recordedSince: "2026-12-01",
  totals: FIGURES,
  rows: [
    {
      key: "ses_a",
      sessionId: "ses_a",
      title: "Fix the bug",
      sessionState: "active",
      ...FIGURES,
      runs: 2,
    },
  ],
  truncated: false,
};

describe("usage paths", () => {
  it("names the range and grouping, and the session, in the path", () => {
    expect(usagePath({ from: "2026-11-04", to: "2026-12-03" }, "model")).toBe(
      "/api/usage?from=2026-11-04&to=2026-12-03&group=model",
    );
    expect(sessionUsagePath("ses/a b")).toBe("/api/sessions/ses%2Fa%20b/usage");
  });

  it("takes the last days as UTC days, today included", () => {
    expect(lastDays(30, new Date("2026-12-03T23:30:00.000Z"))).toEqual({
      from: "2026-11-04",
      to: "2026-12-03",
    });
    expect(lastDays(1, new Date("2026-12-03T00:00:00.000Z"))).toEqual({
      from: "2026-12-03",
      to: "2026-12-03",
    });
  });
});

describe("parseUsageReport", () => {
  it("reads a report as the Worker writes it", () => {
    expect(parseUsageReport(REPORT)).toEqual({
      from: "2026-11-04",
      to: "2026-12-03",
      group: "session",
      pricesAsOf: "2026-09-23",
      recordedSince: "2026-12-01",
      totals: FIGURES,
      rows: [
        {
          key: "ses_a",
          provider: null,
          modelId: null,
          modelName: null,
          runtimeId: null,
          sessionId: "ses_a",
          title: "Fix the bug",
          sessionState: "active",
          ...FIGURES,
          runs: 2,
        },
      ],
      truncated: false,
    });
  });

  it("reads a field an older Worker lacks, or one it cannot use, as unknown rather than failing", () => {
    const report = parseUsageReport({
      ...REPORT,
      pricesReadOn: undefined,
      recordedSince: 7,
      truncated: "yes",
      totals: { calls: 3, estimatedUsd: -1, sandboxSeconds: "a while", runs: Number.NaN },
      rows: [
        { key: "ses_b", sessionState: "deleted", newField: { anything: true } },
        { noKey: true },
        "not a row",
      ],
    });
    expect(report).toMatchObject({
      pricesAsOf: null,
      recordedSince: null,
      truncated: false,
      totals: { calls: 3, inputTokens: 0, estimatedUsd: null, sandboxSeconds: null, runs: null },
    });
    expect(report?.rows).toHaveLength(1);
    expect(report?.rows[0]).toMatchObject({
      key: "ses_b",
      sessionState: null,
      calls: 0,
      unpriced: false,
    });
  });

  it("is no report without its range, grouping, totals, and rows", () => {
    for (const broken of [
      null,
      [],
      "report",
      { ...REPORT, from: undefined },
      { ...REPORT, to: 3 },
      { ...REPORT, group: "user" },
      { ...REPORT, totals: null },
      { ...REPORT, rows: {} },
    ]) {
      expect(parseUsageReport(broken)).toBeNull();
    }
  });
});

describe("parseReadUsageResponse", () => {
  it("maps each status to its result", () => {
    expect(parseReadUsageResponse(200, REPORT)).toMatchObject({ kind: "read" });
    expect(parseReadUsageResponse(200, { nonsense: true })).toEqual({ kind: "unreachable" });
    expect(parseReadUsageResponse(400, { error: "a range is at most 366 days" })).toEqual({
      kind: "invalid",
      error: "a range is at most 366 days",
    });
    expect(parseReadUsageResponse(400, "bad")).toEqual({ kind: "invalid", error: null });
    expect(parseReadUsageResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseReadUsageResponse(403, null)).toEqual({ kind: "denied" });
    expect(parseReadUsageResponse(500, null)).toEqual({ kind: "unreachable" });
    // A Worker from before the usage routes answers the app's fallback.
    expect(parseReadUsageResponse(404, null)).toEqual({ kind: "unreachable" });
  });
});

describe("parseReadSessionCostResponse", () => {
  it("reads the session's cost so far, and maps each other status", () => {
    expect(
      parseReadSessionCostResponse(200, {
        kind: "cost",
        since: "2026-12-01T00:00:00.000Z",
        calls: 4,
        estimatedUsd: 0.5,
        unpriced: false,
        costLow: false,
        longContext: true,
        pricesReadOn: { prices: "2026-09-23", cachePrices: "2026-10-05" },
      }),
    ).toEqual({
      kind: "read",
      cost: {
        since: "2026-12-01T00:00:00.000Z",
        calls: 4,
        estimatedUsd: 0.5,
        unpriced: false,
        costLow: false,
        longContext: true,
        pricesAsOf: "2026-09-23",
      },
    });
    expect(parseReadSessionCostResponse(200, { kind: "cost" })).toEqual({
      kind: "read",
      cost: {
        since: null,
        calls: 0,
        estimatedUsd: null,
        unpriced: false,
        costLow: false,
        longContext: false,
        pricesAsOf: null,
      },
    });
    expect(parseReadSessionCostResponse(200, { kind: "none" })).toEqual({ kind: "unreachable" });
    expect(parseReadSessionCostResponse(404, null)).toEqual({ kind: "not_found" });
    expect(parseReadSessionCostResponse(403, null)).toEqual({ kind: "denied" });
    expect(parseReadSessionCostResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseReadSessionCostResponse(502, null)).toEqual({ kind: "unreachable" });
  });
});
