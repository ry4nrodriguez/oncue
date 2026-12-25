// The usage read against the real D1 binding: the range and grouping a
// request may ask for, each view's rows and totals, the workspace boundary,
// and the bounds on what one request reads.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { estimateCost } from "./price";
import { MAX_SESSION_ROWS, parseUsageQuery, readUsage } from "./read";

const WS = "ws_read";
const OTHER_WS = "ws_read_other";
const NOW = new Date("2026-12-03T15:00:00.000Z");

beforeEach(async () => {
  for (const table of [
    "usage_run",
    "usage_day",
    "usage_sandbox_span",
    "usage_sandbox_day",
    "session_index",
  ]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

const query = (search: string) => parseUsageQuery(new URL(`https://w/api/usage${search}`), NOW);

describe("parseUsageQuery", () => {
  it("reads the last 30 days by day when the request names nothing", () => {
    expect(query("")).toEqual({
      kind: "query",
      range: { from: "2026-11-04", to: "2026-12-03" },
      group: "day",
    });
  });

  it("takes a named range and grouping, and a range of one day", () => {
    expect(query("?from=2026-01-01&to=2026-03-31&group=session")).toEqual({
      kind: "query",
      range: { from: "2026-01-01", to: "2026-03-31" },
      group: "session",
    });
    expect(query("?from=2026-12-03&to=2026-12-03&group=model")).toMatchObject({ kind: "query" });
    expect(query("?to=2026-06-30&group=harness")).toEqual({
      kind: "query",
      range: { from: "2026-06-01", to: "2026-06-30" },
      group: "harness",
    });
  });

  it("refuses a grouping, a day, or a range it cannot read", () => {
    for (const search of [
      "?group=user",
      "?to=2026-13-01",
      "?to=2026-02-30",
      "?to=yesterday",
      "?from=2026-1-1",
      "?from=2026-12-04&to=2026-12-03",
      "?from=2025-12-01&to=2026-12-03",
    ]) {
      expect(query(search), search).toMatchObject({ kind: "invalid" });
    }
    // 366 days, both ends counted, is the most one request reads.
    expect(query("?from=2025-12-02&to=2026-12-03")).toMatchObject({ kind: "invalid" });
    expect(query("?from=2025-12-03&to=2026-12-03")).toMatchObject({ kind: "query" });
  });
});

interface Tokens {
  calls: number;
  input?: number;
  cached?: number;
  write?: number;
  write1h?: number;
  output?: number;
  reasoning?: number;
  longContext?: number;
}

function countsOf(t: Tokens): number[] {
  return [
    t.calls,
    0,
    t.longContext ?? 0,
    t.input ?? 0,
    t.cached ?? 0,
    t.write ?? 0,
    t.write1h ?? 0,
    t.output ?? 0,
    t.reasoning ?? 0,
  ];
}

const COUNTS = `calls, interrupted_calls, long_context_calls, input_tokens, cached_input_tokens,
  cache_write_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens`;

function dayRow(
  workspaceId: string,
  day: string,
  model: string,
  runtime: string,
  runs: number,
  t: Tokens,
  provider = "anthropic",
) {
  return env.DB.prepare(
    `INSERT INTO usage_day (workspace_id, day, provider, model_id, runtime_id, runs, ${COUNTS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(workspaceId, day, provider, model, runtime, runs, ...countsOf(t));
}

function runRow(
  workspaceId: string,
  sessionId: string,
  runId: string,
  day: string,
  model: string,
  t: Tokens,
  provider = "anthropic",
) {
  return env.DB.prepare(
    `INSERT INTO usage_run (session_id, run_id, provider, model_id, workspace_id, runtime_id,
       model_connection_id, day, started_at, ended_at, ${COUNTS}, updated_at)
     VALUES (?, ?, ?, ?, ?, 'opencode', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    sessionId,
    runId,
    provider,
    model,
    workspaceId,
    day,
    `${day}T10:00:00.000Z`,
    `${day}T10:30:00.000Z`,
    ...countsOf(t),
    `${day}T10:30:00.000Z`,
  );
}

function spanRow(
  workspaceId: string,
  sessionId: string,
  generation: number,
  day: string,
  seconds: number,
) {
  return env.DB.prepare(
    `INSERT INTO usage_sandbox_span (session_id, generation, workspace_id, provider, started_at,
       stopped_at, day, seconds, reason) VALUES (?, ?, ?, 'modal', ?, ?, ?, ?, 'idle')`,
  ).bind(
    sessionId,
    generation,
    workspaceId,
    `${day}T10:00:00.000Z`,
    `${day}T11:00:00.000Z`,
    day,
    seconds,
  );
}

function sandboxDay(workspaceId: string, day: string, spans: number, seconds: number) {
  return env.DB.prepare(
    "INSERT INTO usage_sandbox_day (workspace_id, day, spans, seconds) VALUES (?, ?, ?, ?)",
  ).bind(workspaceId, day, spans, seconds);
}

function indexRow(sessionId: string, workspaceId: string, title: string, state = "active") {
  return env.DB.prepare(
    `INSERT INTO session_index (session_id, workspace_id, state, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).bind(sessionId, workspaceId, state, title);
}

const SONNET = { calls: 4, input: 1_000_000, cached: 2_000_000, output: 100_000 };
const HAIKU = { calls: 2, input: 500_000, output: 50_000 };
const usd = (model: string, t: Tokens, provider = "anthropic") =>
  estimateCost(provider, model, {
    inputTokens: t.input ?? 0,
    cachedInputTokens: t.cached ?? 0,
    cacheWriteTokens: t.write ?? 0,
    cacheWrite1hTokens: t.write1h ?? 0,
    outputTokens: t.output ?? 0,
    reasoningTokens: t.reasoning ?? 0,
    longContextCalls: t.longContext ?? 0,
  }).usd ?? 0;

/**
 * Two days of one workspace, sonnet on both and haiku on one, under two
 * harnesses; two sessions; and another workspace's rows on the same days.
 */
async function seed(): Promise<void> {
  await env.DB.batch([
    dayRow(WS, "2026-12-01", "claude-sonnet-4-5-20250929", "opencode", 2, SONNET),
    dayRow(WS, "2026-12-01", "claude-haiku-4-5-20251001", "opencode", 1, HAIKU),
    dayRow(WS, "2026-12-02", "claude-sonnet-4-5-20250929", "codex", 1, SONNET),
    // Outside the range asked for below.
    dayRow(WS, "2026-11-01", "claude-sonnet-4-5-20250929", "opencode", 9, SONNET),
    dayRow(OTHER_WS, "2026-12-01", "claude-sonnet-4-5-20250929", "opencode", 7, SONNET),
    sandboxDay(WS, "2026-12-01", 2, 600),
    sandboxDay(WS, "2026-12-03", 1, 60),
    sandboxDay(OTHER_WS, "2026-12-01", 5, 9000),
    indexRow("ses_a", WS, "Fix the bug"),
    indexRow("ses_b", WS, "Write docs", "archived"),
    indexRow("ses_x", OTHER_WS, "Not yours"),
    // ses_a: two runs on day 1, the first calling both models.
    runRow(WS, "ses_a", "run_1", "2026-12-01", "claude-sonnet-4-5-20250929", SONNET),
    runRow(WS, "ses_a", "run_1", "2026-12-01", "claude-haiku-4-5-20251001", HAIKU),
    runRow(WS, "ses_a", "run_2", "2026-12-01", "claude-sonnet-4-5-20250929", SONNET),
    // ses_b: one run on day 2.
    runRow(WS, "ses_b", "run_1", "2026-12-02", "claude-sonnet-4-5-20250929", SONNET),
    runRow(WS, "ses_b", "run_0", "2026-11-01", "claude-sonnet-4-5-20250929", SONNET),
    runRow(OTHER_WS, "ses_x", "run_1", "2026-12-01", "claude-sonnet-4-5-20250929", SONNET),
    spanRow(WS, "ses_a", 1, "2026-12-01", 400),
    spanRow(WS, "ses_a", 2, "2026-12-01", 200),
    spanRow(WS, "ses_b", 1, "2026-12-03", 60),
    spanRow(OTHER_WS, "ses_x", 1, "2026-12-01", 9000),
  ]);
}

const RANGE = { from: "2026-11-20", to: "2026-12-03" };

describe("readUsage", () => {
  it("adds the range's days up, priced model by model, with sandbox time, for this workspace only", async () => {
    await seed();
    const report = await readUsage(env.DB, WS, RANGE, "day");
    const sonnet = usd("claude-sonnet-4-5-20250929", SONNET);
    const haiku = usd("claude-haiku-4-5-20251001", HAIKU);

    expect(report).toMatchObject({
      from: RANGE.from,
      to: RANGE.to,
      group: "day",
      truncated: false,
    });
    expect(report.recordedSince).toBe("2026-11-01");
    expect(report.totals).toMatchObject({
      runs: null,
      calls: 10,
      inputTokens: 2_500_000,
      cachedInputTokens: 4_000_000,
      outputTokens: 250_000,
      sandboxSeconds: 660,
      sandboxSpans: 3,
      unpriced: false,
    });
    expect(report.totals.estimatedUsd).toBeCloseTo(2 * sonnet + haiku, 10);
    expect(report.rows.map((row) => [row.key, row.calls, row.sandboxSeconds, row.runs])).toEqual([
      ["2026-12-01", 6, 600, null],
      ["2026-12-02", 4, 0, null],
      ["2026-12-03", 0, 60, null],
    ]);
    expect(report.rows[0]?.estimatedUsd).toBeCloseTo(sonnet + haiku, 10);
    expect(report.rows[2]?.estimatedUsd).toBe(0);
  });

  it("groups by model, counting each model's runs, the costliest first", async () => {
    await seed();
    const report = await readUsage(env.DB, WS, RANGE, "model");
    expect(
      report.rows.map((row) => ({
        key: row.key,
        provider: row.provider,
        modelId: row.modelId,
        runs: row.runs,
        calls: row.calls,
        sandboxSeconds: row.sandboxSeconds,
      })),
    ).toEqual([
      {
        key: "anthropic/claude-sonnet-4-5-20250929",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5-20250929",
        runs: 3,
        calls: 8,
        sandboxSeconds: null,
      },
      {
        key: "anthropic/claude-haiku-4-5-20251001",
        provider: "anthropic",
        modelId: "claude-haiku-4-5-20251001",
        runs: 1,
        calls: 2,
        sandboxSeconds: null,
      },
    ]);
    expect(report.rows[0]?.modelName).toBe(
      estimateCost("anthropic", "claude-sonnet-4-5-20250929", {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        longContextCalls: 0,
      }).modelName,
    );
    // The totals are the same whatever the grouping.
    expect(report.totals).toEqual((await readUsage(env.DB, WS, RANGE, "day")).totals);
  });

  it("groups by harness", async () => {
    await seed();
    const report = await readUsage(env.DB, WS, RANGE, "harness");
    expect(report.rows.map((row) => [row.key, row.runtimeId, row.calls, row.runs])).toEqual([
      ["opencode", "opencode", 6, null],
      ["codex", "codex", 4, null],
    ]);
  });

  it("groups by session with its title, its runs counted once, and its sandbox time", async () => {
    await seed();
    const report = await readUsage(env.DB, WS, RANGE, "session");
    expect(
      report.rows.map((row) => ({
        key: row.key,
        title: row.title,
        sessionState: row.sessionState,
        runs: row.runs,
        calls: row.calls,
        sandboxSeconds: row.sandboxSeconds,
        sandboxSpans: row.sandboxSpans,
      })),
    ).toEqual([
      {
        key: "ses_a",
        title: "Fix the bug",
        sessionState: "active",
        runs: 2,
        calls: 10,
        sandboxSeconds: 600,
        sandboxSpans: 2,
      },
      {
        key: "ses_b",
        title: "Write docs",
        sessionState: "archived",
        runs: 1,
        calls: 4,
        sandboxSeconds: 60,
        sandboxSpans: 1,
      },
    ]);
    expect(report.rows[0]?.estimatedUsd).toBeCloseTo(
      2 * usd("claude-sonnet-4-5-20250929", SONNET) + usd("claude-haiku-4-5-20251001", HAIKU),
      10,
    );
  });

  it("lists a session whose index row is gone, without a title", async () => {
    await env.DB.batch([
      runRow(WS, "ses_gone", "run_1", "2026-12-01", "claude-sonnet-4-5-20250929", SONNET),
    ]);
    const report = await readUsage(env.DB, WS, RANGE, "session");
    expect(report.rows).toMatchObject([
      { key: "ses_gone", title: null, sessionState: null, runs: 1 },
    ]);
  });

  it("reads nothing recorded as nothing spent, and says nothing was recorded", async () => {
    for (const group of ["day", "model", "harness", "session"] as const) {
      const report = await readUsage(env.DB, WS, RANGE, group);
      expect(report.rows).toEqual([]);
      expect(report.recordedSince).toBeNull();
      expect(report.totals).toMatchObject({
        calls: 0,
        estimatedUsd: 0,
        sandboxSeconds: 0,
        unpriced: false,
      });
    }
  });

  it("leaves a model with no listed price out of the estimate and says so", async () => {
    await env.DB.batch([
      dayRow(
        WS,
        "2026-12-01",
        "mystery-model",
        "opencode",
        1,
        { calls: 3, input: 1000 },
        "oncue-fake",
      ),
    ]);
    const unpricedOnly = await readUsage(env.DB, WS, RANGE, "day");
    expect(unpricedOnly.totals).toMatchObject({ calls: 3, estimatedUsd: null, unpriced: true });
    expect(unpricedOnly.rows[0]).toMatchObject({ estimatedUsd: null, unpriced: true });

    await env.DB.batch([
      dayRow(WS, "2026-12-01", "claude-sonnet-4-5-20250929", "opencode", 1, SONNET),
      dayRow(WS, "2026-12-02", "another-model", "opencode", 1, { calls: 3 }, "oncue-fake"),
    ]);
    const mixed = await readUsage(env.DB, WS, RANGE, "model");
    expect(mixed.totals.unpriced).toBe(true);
    expect(mixed.totals.estimatedUsd).toBeCloseTo(usd("claude-sonnet-4-5-20250929", SONNET), 10);
    // Unpriced rows sort as costing nothing, then by calls, then by name.
    expect(mixed.rows.map((row) => [row.key, row.modelName, row.estimatedUsd === null])).toEqual([
      ["anthropic/claude-sonnet-4-5-20250929", expect.any(String), false],
      ["oncue-fake/another-model", null, true],
      ["oncue-fake/mystery-model", null, true],
    ]);
  });

  it("says when one-hour writes or long-context calls make the estimate low", async () => {
    await env.DB.batch([
      dayRow(WS, "2026-12-01", "gpt-6-luna", "opencode", 1, { calls: 1, write1h: 1000 }, "openai"),
      dayRow(WS, "2026-12-02", "gpt-6-luna", "opencode", 1, { calls: 1, longContext: 1 }, "openai"),
    ]);
    const report = await readUsage(env.DB, WS, RANGE, "day");
    expect(report.totals).toMatchObject({ costLow: true, longContext: true });
    expect(report.rows.map((row) => [row.costLow, row.longContext])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  it(`lists at most ${MAX_SESSION_ROWS} sessions, the costliest, and says more had usage`, async () => {
    const rows = Array.from({ length: MAX_SESSION_ROWS + 1 }, (_, index) =>
      runRow(
        WS,
        `ses_${String(index).padStart(4, "0")}`,
        "run_1",
        "2026-12-01",
        "claude-sonnet-4-5-20250929",
        {
          calls: index + 1,
          input: (index + 1) * 1000,
        },
      ),
    );
    for (let start = 0; start < rows.length; start += 100) {
      await env.DB.batch(rows.slice(start, start + 100));
    }
    const report = await readUsage(env.DB, WS, RANGE, "session");
    expect(report.truncated).toBe(true);
    expect(report.rows).toHaveLength(MAX_SESSION_ROWS);
    expect(report.rows[0]?.key).toBe(`ses_${String(MAX_SESSION_ROWS).padStart(4, "0")}`);
    expect(report.rows.some((row) => row.key === "ses_0000")).toBe(false);
  });

  it("reads the day tables by key and the run rows through the workspace and day index", async () => {
    await seed();
    const plans = await env.DB.batch(
      [
        "EXPLAIN QUERY PLAN SELECT day FROM usage_day WHERE workspace_id = ?1 AND day >= ?2 AND day <= ?3",
        "EXPLAIN QUERY PLAN SELECT day FROM usage_sandbox_day WHERE workspace_id = ?1 AND day >= ?2 AND day <= ?3",
        "EXPLAIN QUERY PLAN SELECT session_id FROM usage_run INDEXED BY idx_usage_run_workspace_day WHERE workspace_id = ?1 AND day >= ?2 AND day <= ?3",
        "EXPLAIN QUERY PLAN SELECT session_id FROM usage_sandbox_span INDEXED BY idx_usage_sandbox_span_workspace_day WHERE workspace_id = ?1 AND day >= ?2 AND day <= ?3",
      ].map((sql) => env.DB.prepare(sql).bind(WS, RANGE.from, RANGE.to)),
    );
    for (const plan of plans) {
      const detail = (plan.results as { detail: string }[]).map((row) => row.detail).join(" ");
      expect(detail).toMatch(/SEARCH .* USING (INDEX|PRIMARY KEY|COVERING INDEX)/);
      expect(detail).not.toMatch(/\bSCAN\b/);
    }
  });
});
