// The usage facts' D1 side (migration 0031) against the real D1 binding: the
// run and span rows, the day tables they keep, what a retried or reordered
// fact does, what a session being deleted refuses, and the deletion's
// statements.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usageDeletionStatements } from "./deletion";
import {
  type ModelCounts,
  parseRunUsageFact,
  parseSandboxSpanFact,
  RUN_USAGE_FACT,
  type RunUsageFact,
  SANDBOX_SPAN_FACT,
  type SandboxSpanFact,
  spanSeconds,
  utcDay,
} from "./facts";
import { applyUsageFact, isUsageFact, runFactStatements, spanFactStatements } from "./project";

const WS = "ws_usage";
const OTHER_WS = "ws_usage_other";
const META = { release: "test", environment: "local" };

const TABLES = [
  "usage_run",
  "usage_day",
  "usage_sandbox_span",
  "usage_sandbox_day",
  "session_index",
];

beforeEach(async () => {
  for (const table of TABLES) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

async function seedSession(
  sessionId: string,
  workspaceId = WS,
  state = "active",
  runtime = "opencode",
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO session_index (session_id, workspace_id, state, runtime, created_at, updated_at)
     VALUES (?, ?, ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  )
    .bind(sessionId, workspaceId, state, runtime)
    .run();
}

function counts(calls: number, scale = 1): Omit<ModelCounts, "provider" | "modelId"> {
  return {
    calls,
    interruptedCalls: 0,
    longContextCalls: 0,
    inputTokens: 100 * scale,
    cachedInputTokens: 1000 * scale,
    cacheWriteTokens: 50 * scale,
    cacheWrite1hTokens: 5 * scale,
    outputTokens: 20 * scale,
    reasoningTokens: 2 * scale,
  };
}

function runFact(overrides: Partial<RunUsageFact> = {}): RunUsageFact {
  return {
    runId: "run_1",
    runtimeId: "codex",
    modelConnectionId: "mc_1",
    startedAt: "2026-12-02T23:50:00.000Z",
    endedAt: "2026-12-03T00:10:00.000Z",
    models: [{ provider: "anthropic", modelId: "claude-sonnet-5", ...counts(3) }],
    ...overrides,
  };
}

const apply = (sessionId: string, fact: RunUsageFact | SandboxSpanFact, type = RUN_USAGE_FACT) =>
  applyUsageFact(env.DB, sessionId, type, JSON.stringify(fact), META);

const all = async (sql: string) => (await env.DB.prepare(sql).all()).results;

describe("a run's usage fact", () => {
  it("writes one row per model with every count, the harness, the connection, and both times, and adds the run to its day", async () => {
    await seedSession("ses_a");
    const fact = runFact({
      models: [
        { provider: "anthropic", modelId: "claude-sonnet-5", ...counts(3) },
        { provider: "openai", modelId: "gpt-6", ...counts(1, 2), longContextCalls: 1 },
      ],
    });

    expect(await apply("ses_a", fact)).toBe(true);

    expect(
      await all(
        "SELECT session_id, run_id, provider, model_id, workspace_id, runtime_id, model_connection_id, day, started_at, ended_at, calls, long_context_calls, input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens FROM usage_run ORDER BY provider",
      ),
    ).toEqual([
      {
        session_id: "ses_a",
        run_id: "run_1",
        provider: "anthropic",
        model_id: "claude-sonnet-5",
        workspace_id: WS,
        runtime_id: "codex",
        model_connection_id: "mc_1",
        // The day the run ended, in UTC, not the day it started.
        day: "2026-12-03",
        started_at: "2026-12-02T23:50:00.000Z",
        ended_at: "2026-12-03T00:10:00.000Z",
        calls: 3,
        long_context_calls: 0,
        input_tokens: 100,
        cached_input_tokens: 1000,
        cache_write_tokens: 50,
        cache_write_1h_tokens: 5,
        output_tokens: 20,
        reasoning_tokens: 2,
      },
      {
        session_id: "ses_a",
        run_id: "run_1",
        provider: "openai",
        model_id: "gpt-6",
        workspace_id: WS,
        runtime_id: "codex",
        model_connection_id: "mc_1",
        day: "2026-12-03",
        started_at: "2026-12-02T23:50:00.000Z",
        ended_at: "2026-12-03T00:10:00.000Z",
        calls: 1,
        long_context_calls: 1,
        input_tokens: 200,
        cached_input_tokens: 2000,
        cache_write_tokens: 100,
        cache_write_1h_tokens: 10,
        output_tokens: 40,
        reasoning_tokens: 4,
      },
    ]);
    expect(
      await all(
        "SELECT workspace_id, day, provider, model_id, runtime_id, runs, calls, input_tokens FROM usage_day ORDER BY provider",
      ),
    ).toEqual([
      {
        workspace_id: WS,
        day: "2026-12-03",
        provider: "anthropic",
        model_id: "claude-sonnet-5",
        runtime_id: "codex",
        runs: 1,
        calls: 3,
        input_tokens: 100,
      },
      {
        workspace_id: WS,
        day: "2026-12-03",
        provider: "openai",
        model_id: "gpt-6",
        runtime_id: "codex",
        runs: 1,
        calls: 1,
        input_tokens: 200,
      },
    ]);
  });

  it("takes the session's harness when the run's record names none", async () => {
    await seedSession("ses_rt", WS, "active", "claude");
    await apply("ses_rt", runFact({ runtimeId: null, modelConnectionId: null }));
    expect(await all("SELECT runtime_id, model_connection_id FROM usage_run")).toEqual([
      { runtime_id: "claude", model_connection_id: null },
    ]);
    expect(await all("SELECT runtime_id FROM usage_day")).toEqual([{ runtime_id: "claude" }]);
  });

  it("adds a later fact's growth to the run's first day, once, whatever is retried or arrives late", async () => {
    await seedSession("ses_b");
    await apply("ses_b", runFact());
    // A top-up after midnight: more calls, a later end. The day stays the run's first.
    const later = runFact({
      endedAt: "2026-12-04T01:00:00.000Z",
      models: [{ provider: "anthropic", modelId: "claude-sonnet-5", ...counts(5, 2) }],
    });
    await apply("ses_b", later);
    // The same fact again, and the older one after it: neither changes anything.
    await apply("ses_b", later);
    await apply("ses_b", runFact());

    expect(await all("SELECT day, ended_at, calls, input_tokens FROM usage_run")).toEqual([
      { day: "2026-12-03", ended_at: "2026-12-04T01:00:00.000Z", calls: 5, input_tokens: 200 },
    ]);
    expect(
      await all(
        "SELECT day, runs, calls, interrupted_calls, input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens FROM usage_day",
      ),
    ).toEqual([
      {
        day: "2026-12-03",
        runs: 1,
        calls: 5,
        interrupted_calls: 0,
        input_tokens: 200,
        cached_input_tokens: 2000,
        cache_write_tokens: 100,
        cache_write_1h_tokens: 10,
        output_tokens: 40,
        reasoning_tokens: 4,
      },
    ]);
  });

  it("sums two runs of a workspace on one day, and keeps other workspaces apart", async () => {
    await seedSession("ses_c");
    await seedSession("ses_d");
    await seedSession("ses_other", OTHER_WS);
    await apply("ses_c", runFact());
    await apply("ses_d", runFact({ runId: "run_2" }));
    await apply("ses_other", runFact());
    expect(
      await all("SELECT workspace_id, runs, calls FROM usage_day ORDER BY workspace_id"),
    ).toEqual([
      { workspace_id: WS, runs: 2, calls: 6 },
      { workspace_id: OTHER_WS, runs: 1, calls: 3 },
    ]);
  });

  it("writes nothing for a session being deleted, or one whose index row is gone", async () => {
    await seedSession("ses_gone", WS, "deletion_pending");
    expect(await apply("ses_gone", runFact())).toBe(true);
    expect(await apply("ses_never", runFact())).toBe(true);
    expect(await all("SELECT * FROM usage_run")).toEqual([]);
    expect(await all("SELECT * FROM usage_day")).toEqual([]);
  });

  it("writes nothing for a fact with no models", async () => {
    await seedSession("ses_empty");
    expect(await apply("ses_empty", runFact({ models: [] }))).toBe(true);
    expect(await all("SELECT * FROM usage_run")).toEqual([]);
  });

  it("drops a fact it cannot read, and logs it, so it never holds the drain's backoff up", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await seedSession("ses_bad");
    expect(await applyUsageFact(env.DB, "ses_bad", RUN_USAGE_FACT, "{not json", META)).toBe(true);
    expect(await applyUsageFact(env.DB, "ses_bad", SANDBOX_SPAN_FACT, "[]", META)).toBe(true);
    const logged = [...warn.mock.calls, ...log.mock.calls].map((call) => String(call[0]));
    expect(logged.filter((line) => line.includes("malformed_usage_fact"))).toHaveLength(2);
    expect(await all("SELECT * FROM usage_run")).toEqual([]);
    warn.mockRestore();
    log.mockRestore();
  });

  it("asks the drain to retry when D1 fails", async () => {
    const failing = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: () => Promise.reject(new Error("D1 is down")),
    } as unknown as D1Database;
    await seedSession("ses_down");
    expect(
      await applyUsageFact(failing, "ses_down", RUN_USAGE_FACT, JSON.stringify(runFact()), META),
    ).toBe(false);
  });
});

describe("a sandbox span fact", () => {
  const span = (overrides: Partial<SandboxSpanFact> = {}): SandboxSpanFact => ({
    generation: 1,
    provider: "modal",
    startedAt: "2026-12-03T10:00:00.000Z",
    stoppedAt: "2026-12-03T10:15:30.400Z",
    reason: "idle",
    ...overrides,
  });

  it("writes the span with its seconds and reason, and counts it into its day once", async () => {
    await seedSession("ses_s");
    expect(await apply("ses_s", span(), SANDBOX_SPAN_FACT)).toBe(true);
    await apply("ses_s", span(), SANDBOX_SPAN_FACT);
    await apply("ses_s", span({ generation: 2, reason: "failed" }), SANDBOX_SPAN_FACT);

    expect(
      await all(
        "SELECT session_id, generation, workspace_id, provider, day, seconds, reason FROM usage_sandbox_span ORDER BY generation",
      ),
    ).toEqual([
      {
        session_id: "ses_s",
        generation: 1,
        workspace_id: WS,
        provider: "modal",
        day: "2026-12-03",
        seconds: 930,
        reason: "idle",
      },
      {
        session_id: "ses_s",
        generation: 2,
        workspace_id: WS,
        provider: "modal",
        day: "2026-12-03",
        seconds: 930,
        reason: "failed",
      },
    ]);
    expect(await all("SELECT workspace_id, day, spans, seconds FROM usage_sandbox_day")).toEqual([
      { workspace_id: WS, day: "2026-12-03", spans: 2, seconds: 1860 },
    ]);
  });

  it("writes nothing for a session being deleted", async () => {
    await seedSession("ses_sd", WS, "deletion_pending");
    await apply("ses_sd", span(), SANDBOX_SPAN_FACT);
    expect(await all("SELECT * FROM usage_sandbox_span")).toEqual([]);
    expect(await all("SELECT * FROM usage_sandbox_day")).toEqual([]);
  });
});

describe("a deleted session's usage", () => {
  it("leaves the day totals and its own rows go, while other sessions' stay", async () => {
    await seedSession("ses_del");
    await seedSession("ses_keep");
    await seedSession("ses_foreign", OTHER_WS);
    await apply("ses_del", runFact());
    await apply("ses_del", runFact({ runId: "run_2", endedAt: "2026-12-05T00:00:00.000Z" }));
    await apply("ses_keep", runFact());
    await apply("ses_foreign", runFact());
    const span: SandboxSpanFact = {
      generation: 1,
      provider: "modal",
      startedAt: "2026-12-03T10:00:00.000Z",
      stoppedAt: "2026-12-03T10:01:00.000Z",
      reason: "idle",
    };
    await apply("ses_del", span, SANDBOX_SPAN_FACT);
    await apply("ses_keep", span, SANDBOX_SPAN_FACT);
    await apply(
      "ses_del",
      { ...span, generation: 2, stoppedAt: "2026-12-05T10:01:00.000Z" },
      SANDBOX_SPAN_FACT,
    );

    // A statement for another workspace touches nothing.
    await env.DB.batch(usageDeletionStatements(env.DB, "ses_del", OTHER_WS));
    expect(await all("SELECT COUNT(*) AS n FROM usage_run WHERE session_id = 'ses_del'")).toEqual([
      { n: 2 },
    ]);

    await env.DB.batch(usageDeletionStatements(env.DB, "ses_del", WS));
    // Safe to repeat: the second finds nothing to subtract.
    await env.DB.batch(usageDeletionStatements(env.DB, "ses_del", WS));

    expect(await all("SELECT session_id FROM usage_run ORDER BY session_id")).toEqual([
      { session_id: "ses_foreign" },
      { session_id: "ses_keep" },
    ]);
    expect(await all("SELECT session_id FROM usage_sandbox_span")).toEqual([
      { session_id: "ses_keep" },
    ]);
    // The day only the deleted session had is gone; the shared one holds the rest.
    expect(
      await all(
        "SELECT workspace_id, day, runs, calls, input_tokens, reasoning_tokens FROM usage_day ORDER BY workspace_id, day",
      ),
    ).toEqual([
      {
        workspace_id: WS,
        day: "2026-12-03",
        runs: 1,
        calls: 3,
        input_tokens: 100,
        reasoning_tokens: 2,
      },
      {
        workspace_id: OTHER_WS,
        day: "2026-12-03",
        runs: 1,
        calls: 3,
        input_tokens: 100,
        reasoning_tokens: 2,
      },
    ]);
    expect(await all("SELECT day, spans, seconds FROM usage_sandbox_day")).toEqual([
      { day: "2026-12-03", spans: 1, seconds: 60 },
    ]);
  });
});

describe("reading a stored fact", () => {
  it("knows the two fact types and no other", () => {
    expect(isUsageFact(RUN_USAGE_FACT)).toBe(true);
    expect(isUsageFact(SANDBOX_SPAN_FACT)).toBe(true);
    expect(isUsageFact("session_index.snapshot")).toBe(false);
  });

  it("reads a run fact back as written, and refuses each malformed part", () => {
    const fact = runFact();
    expect(parseRunUsageFact(JSON.stringify(fact))).toEqual(fact);
    const model = fact.models[0] as ModelCounts;
    for (const broken of [
      "nope",
      "[]",
      { ...fact, runId: "" },
      { ...fact, runtimeId: 4 },
      { ...fact, modelConnectionId: false },
      { ...fact, startedAt: "yesterday" },
      { ...fact, endedAt: null },
      { ...fact, models: {} },
      { ...fact, models: [null] },
      { ...fact, models: [{ ...model, provider: "" }] },
      { ...fact, models: [{ ...model, calls: -1 }] },
      { ...fact, models: [{ ...model, outputTokens: 1.5 }] },
      { ...fact, models: [{ ...model, modelId: "x".repeat(257) }] },
    ]) {
      expect(
        parseRunUsageFact(typeof broken === "string" ? broken : JSON.stringify(broken)),
      ).toBeNull();
    }
  });

  it("reads a span fact back as written, and refuses each malformed part", () => {
    const span: SandboxSpanFact = {
      generation: 3,
      provider: null,
      startedAt: "2026-12-03T10:00:00.000Z",
      stoppedAt: "2026-12-03T10:00:01.000Z",
      reason: "lifetime_ceiling",
    };
    expect(parseSandboxSpanFact(JSON.stringify(span))).toEqual(span);
    for (const broken of [
      "{",
      "null",
      { ...span, generation: 1.5 },
      { ...span, provider: 7 },
      { ...span, startedAt: "" },
      { ...span, stoppedAt: "later" },
      { ...span, reason: "bored" },
    ]) {
      expect(
        parseSandboxSpanFact(typeof broken === "string" ? broken : JSON.stringify(broken)),
      ).toBeNull();
    }
  });

  it("days are UTC and spans are whole, never negative, seconds", () => {
    expect(utcDay("2026-12-03T23:59:59.999-01:00")).toBe("2026-12-04");
    expect(spanSeconds("2026-12-03T10:00:00.000Z", "2026-12-03T10:00:01.600Z")).toBe(2);
    expect(spanSeconds("2026-12-03T10:00:05.000Z", "2026-12-03T10:00:00.000Z")).toBe(0);
  });
});

describe("what a fact costs D1", () => {
  // The free plan's daily allowance is counted in rows (record 03, "Usage"),
  // so each fact's cost is held to a small, fixed number of rows per model.
  async function cost(statements: D1PreparedStatement[]) {
    const results = await env.DB.batch(statements);
    return results.reduce(
      (sum, result) => ({
        read: sum.read + (result.meta.rows_read ?? 0),
        written: sum.written + (result.meta.rows_written ?? 0),
      }),
      { read: 0, written: 0 },
    );
  }

  it("reads and writes a few rows a model for a run, and a few for a span", async () => {
    await seedSession("ses_cost");
    const models: ModelCounts[] = [
      { provider: "anthropic", modelId: "claude-sonnet-5", ...counts(3) },
      { provider: "openai", modelId: "gpt-5", ...counts(2) },
    ];
    const first = await cost(
      runFactStatements(env.DB, "ses_cost", runFact({ models }), "2026-12-03T00:10:00.000Z"),
    );
    const topUp = await cost(
      runFactStatements(
        env.DB,
        "ses_cost",
        runFact({ models: models.map((model) => ({ ...model, calls: model.calls + 1 })) }),
        "2026-12-03T00:20:00.000Z",
      ),
    );
    const repeat = await cost(
      runFactStatements(env.DB, "ses_cost", runFact({ models }), "2026-12-03T00:30:00.000Z"),
    );
    const span = await cost(
      spanFactStatements(env.DB, "ses_cost", {
        generation: 1,
        provider: "modal",
        startedAt: "2026-12-03T00:00:00.000Z",
        stoppedAt: "2026-12-03T00:30:00.000Z",
        reason: "idle",
      }),
    );
    // Two models: each row written also writes its key and index entries.
    expect(first).toEqual({ read: 4, written: 10 });
    expect(topUp).toEqual({ read: 10, written: 4 });
    // A retried fact reads its rows and writes nothing.
    expect(repeat).toEqual({ read: 8, written: 0 });
    expect(span).toEqual({ read: 2, written: 5 });
  });
});
