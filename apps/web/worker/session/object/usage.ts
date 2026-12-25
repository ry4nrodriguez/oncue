// The session's usage ledger (record 06): what the Model Broker read from the
// provider's own counters on each call it forwarded, summed per provider and
// model, and published to the timeline as `usage.updated` at a bounded rate.
//
// The broker reports once per call, so everything here is bounded per report
// (record 01, "Read cost"): keyed reads, one write, and a fixed number of
// rows. A report carries numbers and the two ids, never content.

import { buildEvent, MAX_USAGE_MODELS, type ModelUsageView } from "@oncue/protocol";
import { isPlainObject, type ProviderId, parseProviderId } from "../../broker/providers/adapter";
import type { UsageReport } from "../../broker/usage-ledger";
import { safeJsonParse } from "../../json";
import { log } from "../../log";
import {
  type ModelCounts,
  RUN_USAGE_FACT,
  type RunUsageFact,
  SANDBOX_SPAN_FACT,
  type SandboxSpanFact,
  type SpanReason,
  USAGE_FACT_SCHEMA_VERSION,
} from "../../usage/facts";
import { estimateCost, PRICES_READ_ON } from "../../usage/price";
import type { SessionHost } from "./host";
import { checkSpend, rememberUsage } from "./spend-gate";
import { readNextSessionSequence } from "./store-session";
import type { SessionRow } from "./types";
import { addCallCost, parseReportCost, REPORT_COST_KEYS } from "./usage-cost";

/**
 * While a run is working, the least time between two `usage.updated` events.
 * A run makes a model call every few seconds and each event is a stored row
 * and a projection, so the timeline follows the ledger at this rate and the
 * run's end brings it level.
 */
export const USAGE_EMIT_INTERVAL_MS = 60_000;

/**
 * How many more events one interval may hold for reports that find no run
 * working. Such a report publishes at once, since no run's end is coming to
 * do it, but code in the sandbox can call a model whenever it likes, so the
 * rows it can make the object store this way are bounded too.
 */
export const MAX_QUIET_USAGE_EMITS = 4;

/**
 * What the object remembers of its own publishing between reports. In memory,
 * so no report reads a row for it; an eviction forgets it, and the next
 * report then publishes, which only brings the timeline level sooner.
 */
export class UsageMemory {
  /** When the last `usage.updated` was committed, or null since this wake. */
  emittedAtMs: number | null = null;
  /** Events published since the last one that was due, for reports that found no run working. */
  quietEmits = 0;
  /** True once this wake has seen the ledger's mark written, so later reports do not try again. */
  marked = false;
  /** True once this wake has seen the projection's mark written (`usage_projection_mark`). */
  projectionMarked = false;

  reset(): void {
    this.emittedAtMs = null;
    this.quietEmits = 0;
    this.marked = false;
    this.projectionMarked = false;
  }
}

/** The longest model id a report may name; the catalog's are far shorter. */
export const MAX_USAGE_MODEL_ID_CHARS = 128;

/** A total is held here, so it stays a number the timeline can carry however many calls are added. */
const MAX_TOTAL = Number.MAX_SAFE_INTEGER;

/**
 * The states in which the bridge is making model calls, so reports arrive in
 * a stream and the run's own end will publish the last of them. A paused or
 * interrupted run has no end coming soon, so its late reports publish at once.
 */
const WORKING_RUN_STATES: ReadonlySet<string> = new Set(["running", "waiting_for_approval"]);

export type UsageRecordResult =
  | { readonly kind: "recorded"; readonly emitted: boolean }
  /** No session here, or one being deleted: nothing was written. */
  | { readonly kind: "no_session" }
  | { readonly kind: "refused"; readonly reason: "malformed" | "too_many_models" };

const REPORT_KEYS = [
  "provider",
  "modelId",
  "tokens",
  "cacheWrite1hTokens",
  "interrupted",
  "longContext",
] as const;

const TOKEN_KEYS = [
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A report as the broker sends it, or null for anything else. The caller is
 * the Worker, but the body still crosses a boundary into stored totals, so
 * every field is checked and an unknown one refuses the whole report.
 */
export function parseUsageReport(body: unknown): UsageReport | null {
  if (!isPlainObject(body) || !hasExactly(body, [...REPORT_KEYS, ...presentCostKeys(body)])) {
    return null;
  }
  const cost = parseReportCost(body);
  if (cost === null) {
    return null;
  }
  const { provider, modelId, tokens, cacheWrite1hTokens, interrupted, longContext } = body;
  const providerId: ProviderId | null =
    typeof provider === "string" ? parseProviderId(provider) : null;
  if (
    providerId === null ||
    typeof modelId !== "string" ||
    modelId.length === 0 ||
    modelId.length > MAX_USAGE_MODEL_ID_CHARS ||
    !isPlainObject(tokens) ||
    !hasExactly(tokens, TOKEN_KEYS) ||
    !TOKEN_KEYS.every((key) => isCount(tokens[key])) ||
    !isCount(cacheWrite1hTokens) ||
    typeof interrupted !== "boolean" ||
    typeof longContext !== "boolean"
  ) {
    return null;
  }
  return {
    provider: providerId,
    modelId,
    tokens: {
      inputTokens: tokens.inputTokens as number,
      outputTokens: tokens.outputTokens as number,
      cachedInputTokens: tokens.cachedInputTokens as number,
      cacheWriteTokens: tokens.cacheWriteTokens as number,
      reasoningTokens: tokens.reasoningTokens as number,
    },
    cacheWrite1hTokens,
    interrupted,
    longContext,
    ...cost,
  };
}

/** The optional cost fields a body carries, so the exact-keys check allows them and nothing else. */
function presentCostKeys(body: Record<string, unknown>): readonly string[] {
  return REPORT_COST_KEYS.filter((key) => Object.hasOwn(body, key));
}

function logRefusal(host: SessionHost, errorCategory: string, sessionId: string | null): void {
  log({
    timestamp: new Date().toISOString(),
    severity: "warn",
    service: "session-object",
    release: host.objectEnv.ONCUE_RELEASE,
    environment: host.objectEnv.ONCUE_ENV,
    operation: "session.usage",
    result: "refused",
    errorCategory,
    ...(sessionId === null ? {} : { sessionId }),
  });
}

/**
 * Adds the call to its model's row, or writes nothing when the model is new
 * and the ledger already holds `MAX_USAGE_MODELS`: the existence test is one
 * keyed read, and the count runs only for a new key, over at most that many
 * rows. One statement, so the bound cannot be raced.
 */
const ADD_CALL = `
  INSERT INTO model_usage (
    provider, model_id, calls, interrupted_calls, long_context_calls,
    input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens,
    output_tokens, reasoning_tokens
  )
  SELECT ?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
   WHERE EXISTS (SELECT 1 FROM model_usage WHERE provider = ?1 AND model_id = ?2)
      OR (SELECT COUNT(*) FROM model_usage) < ?11
  ON CONFLICT (provider, model_id) DO UPDATE SET
    calls = MIN(calls + 1, ?12),
    interrupted_calls = MIN(interrupted_calls + excluded.interrupted_calls, ?12),
    long_context_calls = MIN(long_context_calls + excluded.long_context_calls, ?12),
    input_tokens = MIN(input_tokens + excluded.input_tokens, ?12),
    cached_input_tokens = MIN(cached_input_tokens + excluded.cached_input_tokens, ?12),
    cache_write_tokens = MIN(cache_write_tokens + excluded.cache_write_tokens, ?12),
    cache_write_1h_tokens = MIN(cache_write_1h_tokens + excluded.cache_write_1h_tokens, ?12),
    output_tokens = MIN(output_tokens + excluded.output_tokens, ?12),
    reasoning_tokens = MIN(reasoning_tokens + excluded.reasoning_tokens, ?12)`;

interface Ledger {
  readonly since: string;
  /** The calls the last `usage.updated` stated. */
  readonly reportedCalls: number;
  /** The calls the ledger holds now. */
  readonly calls: number;
  readonly models: ModelUsageView[];
}

interface ModelUsageRow extends Record<string, SqlStorageValue> {
  provider: string;
  model_id: string;
  calls: number;
  interrupted_calls: number;
  long_context_calls: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

/**
 * The whole ledger, or null for a session with none, which then costs the one
 * empty read of the mark. At most one row of the mark and `MAX_USAGE_MODELS`
 * rows by primary key.
 */
function readLedger(sql: SqlStorage): Ledger | null {
  const mark = sql
    .exec<{ since: string; reported_calls: number }>(
      "SELECT since, reported_calls FROM usage_mark WHERE id = 1",
    )
    .toArray()[0];
  if (mark === undefined) {
    return null;
  }
  const rows = sql
    .exec<ModelUsageRow>(
      `SELECT provider, model_id, calls, interrupted_calls, long_context_calls,
              input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens,
              output_tokens, reasoning_tokens
         FROM model_usage ORDER BY provider, model_id LIMIT ?`,
      MAX_USAGE_MODELS,
    )
    .toArray();
  const models = rows.map(
    (row): ModelUsageView => ({
      provider: row.provider,
      modelId: row.model_id,
      calls: row.calls,
      interruptedCalls: row.interrupted_calls,
      longContextCalls: row.long_context_calls,
      tokens: {
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cachedInputTokens: row.cached_input_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        reasoningTokens: row.reasoning_tokens,
      },
      cacheWrite1hTokens: row.cache_write_1h_tokens,
    }),
  );
  return {
    since: mark.since,
    reportedCalls: mark.reported_calls,
    calls: models.reduce((sum, model) => sum + model.calls, 0),
    models,
  };
}

/**
 * Commits the ledger's totals as one `usage.updated`, through the same path as
 * every other event the object mints. The totals are absolute, so a reader
 * that missed an earlier event loses nothing.
 */
function publish(host: SessionHost, session: SessionRow, ledger: Ledger, nowMs: number): void {
  const now = new Date(nowMs).toISOString();
  const event = buildEvent("usage.updated", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: { since: ledger.since, models: ledger.models },
  });
  host.commitControlEvents(session, [event], now, () => {
    host.objectCtx.storage.sql.exec(
      "UPDATE usage_mark SET reported_calls = ? WHERE id = 1",
      ledger.calls,
    );
  });
  host.usageMemory.emittedAtMs = nowMs;
}

/**
 * One forwarded model call, from the broker (`POST /internal/usage`). Writes
 * nothing for a body that is not a report, for an object with no session, and
 * for a session being deleted or already erased, whose content is going or
 * gone. Otherwise the call is added to its model's row, and the totals are
 * published when the last event is old enough, or when no run is working and
 * the interval's few such events are not yet used up.
 */
export function recordUsage(host: SessionHost, raw: string): UsageRecordResult {
  const parsed = safeJsonParse(raw);
  const report = parsed.ok ? parseUsageReport(parsed.value) : null;
  if (report === null) {
    // Before any read: a refused report pays for nothing.
    logRefusal(host, "malformed_usage_report", null);
    return { kind: "refused", reason: "malformed" };
  }
  if (host.erased) {
    return { kind: "no_session" };
  }
  const session = host.readSession();
  // A delete marks the session `deletion_pending` in the same step as its
  // tombstone, so the row already read says whether one has arrived.
  if (session === null || session.state === "deletion_pending") {
    return { kind: "no_session" };
  }
  const sql = host.objectCtx.storage.sql;
  const nowMs = Date.now();
  const run =
    session.currentRunId === null
      ? undefined
      : sql
          .exec<{ state: string; queued_at: string }>(
            "SELECT state, queued_at FROM run WHERE id = ?",
            session.currentRunId,
          )
          .toArray()[0];
  let added = false;
  host.objectCtx.storage.transactionSync(() => {
    if (!host.usageMemory.projectionMarked) {
      markProjection(sql, new Date(nowMs).toISOString());
      host.usageMemory.projectionMarked = true;
    }
    added =
      sql.exec(
        ADD_CALL,
        report.provider,
        report.modelId,
        report.interrupted ? 1 : 0,
        report.longContext ? 1 : 0,
        report.tokens.inputTokens,
        report.tokens.cachedInputTokens,
        report.tokens.cacheWriteTokens,
        report.cacheWrite1hTokens,
        report.tokens.outputTokens,
        report.tokens.reasoningTokens,
        MAX_USAGE_MODELS,
        MAX_TOTAL,
      ).rowsWritten > 0;
    if (added) {
      addCallCost(sql, report);
    }
    if (added && !host.usageMemory.marked) {
      // The ledger begins with the run that was current at its first call, so
      // a reader can tell the runs it covers from the ones before it. Tried
      // once a wake: the row is kept when it is already there.
      sql.exec(
        "INSERT OR IGNORE INTO usage_mark (id, since, reported_calls) VALUES (1, ?, 0)",
        run?.queued_at ?? new Date(nowMs).toISOString(),
      );
      host.usageMemory.marked = true;
    }
  });
  if (!added) {
    logRefusal(host, "too_many_usage_models", session.id);
    return { kind: "refused", reason: "too_many_models" };
  }
  rememberUsage(sql, report, MAX_TOTAL);
  checkSpend(
    host,
    session,
    run === undefined ? null : { id: session.currentRunId as string, state: run.state },
  );
  const memory = host.usageMemory;
  const due = memory.emittedAtMs === null || nowMs - memory.emittedAtMs >= USAGE_EMIT_INTERVAL_MS;
  const working = run !== undefined && WORKING_RUN_STATES.has(run.state);
  if (!due && (working || memory.quietEmits >= MAX_QUIET_USAGE_EMITS)) {
    return { kind: "recorded", emitted: false };
  }
  memory.quietEmits = due ? 0 : memory.quietEmits + 1;
  // The mark was written with the row above, so the ledger is there to read.
  publish(host, session, readLedger(sql) as Ledger, nowMs);
  return { kind: "recorded", emitted: true };
}

/**
 * A run has ended: publish the ledger when the timeline is behind it, so the
 * calls held back while the run worked are stated with its outcome. A session
 * with no ledger reads one empty row and commits nothing.
 */
export function flushUsage(host: SessionHost, session: SessionRow): void {
  const ledger = readLedger(host.objectCtx.storage.sql);
  if (ledger === null) {
    return;
  }
  if (ledger.calls !== ledger.reportedCalls) {
    publish(host, session, ledger, Date.now());
  }
  if (session.currentRunId !== null) {
    projectRunUsage(host, session, session.currentRunId);
  }
}

/* =============================================================================
 * The projection to D1 (record 03, "Usage"): each run's share of the ledger,
 * and each sandbox's span, queued as outbox facts the drain already writes.
 * Nothing here runs per model call; a run's end and a sandbox's stop each read
 * at most a few dozen rows by key.
 * ========================================================================== */

const COUNT_COLUMNS = [
  "calls",
  "interrupted_calls",
  "long_context_calls",
  "input_tokens",
  "cached_input_tokens",
  "cache_write_tokens",
  "cache_write_1h_tokens",
  "output_tokens",
  "reasoning_tokens",
] as const;

type CountColumn = (typeof COUNT_COLUMNS)[number];

type CountRow = Record<CountColumn, number> & {
  provider: string;
  model_id: string;
} & Record<string, SqlStorageValue>;

const COLUMN_LIST = COUNT_COLUMNS.join(", ");

/**
 * The first report a session takes from this release on marks where its
 * projection begins, and takes whatever the ledger already holds as projected:
 * a session whose ledger predates usage history keeps its earlier calls out
 * of D1, and a new session's ledger is empty, so it loses nothing. Tried once
 * a wake: the mark is kept when it is already there.
 */
function markProjection(sql: SqlStorage, now: string): void {
  const marked =
    sql.exec("INSERT OR IGNORE INTO usage_projection_mark (id, since) VALUES (1, ?)", now)
      .rowsWritten > 0;
  if (marked) {
    sql.exec(
      `INSERT OR REPLACE INTO usage_projection (provider, model_id, ${COLUMN_LIST})
         SELECT provider, model_id, ${COLUMN_LIST} FROM model_usage LIMIT ?`,
      MAX_USAGE_MODELS,
    );
  }
}

// The projection's reads name their table `t`, so the read-cost test can tell
// them from the ledger's own reads of the same columns.
const T_COLUMNS = ["provider", "model_id", ...COUNT_COLUMNS]
  .map((column) => `t.${column}`)
  .join(", ");

function readCountRows(sql: SqlStorage, table: "model_usage" | "usage_projection"): CountRow[] {
  return sql
    .exec<CountRow>(`SELECT ${T_COLUMNS} FROM ${table} AS t LIMIT ?`, MAX_USAGE_MODELS)
    .toArray();
}

const keyOf = (row: { provider: string; model_id: string }) =>
  `${row.provider}\u0000${row.model_id}`;

/** What the ledger holds past what was last handed to a run, per model; only models that grew. */
function growthSinceProjection(sql: SqlStorage): { row: CountRow; growth: CountRow }[] {
  const projected = new Map(readCountRows(sql, "usage_projection").map((row) => [keyOf(row), row]));
  const grown: { row: CountRow; growth: CountRow }[] = [];
  for (const row of readCountRows(sql, "model_usage")) {
    const before = projected.get(keyOf(row));
    const growth = { ...row };
    let any = false;
    for (const column of COUNT_COLUMNS) {
      // The ledger's totals only grow, so a smaller ledger than its projection
      // is never expected; it hands over nothing rather than a negative.
      growth[column] = Math.max(0, row[column] - (before?.[column] ?? 0));
      any ||= growth[column] > 0;
    }
    if (any) {
      grown.push({ row, growth });
    }
  }
  return grown;
}

function toModelCounts(row: CountRow): ModelCounts {
  return {
    provider: row.provider,
    modelId: row.model_id,
    calls: row.calls,
    interruptedCalls: row.interrupted_calls,
    longContextCalls: row.long_context_calls,
    inputTokens: row.input_tokens,
    cachedInputTokens: row.cached_input_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheWrite1hTokens: row.cache_write_1h_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
  };
}

/**
 * The run's model connection and harness, from its `run.queued`; each null
 * where the record names none. Only the session's current run is asked for,
 * which is the newest, so reading the type's index newest first finds it
 * without walking every earlier run's.
 */
function readRunQueued(
  sql: SqlStorage,
  runId: string,
): { modelConnectionId: string | null; runtimeId: string | null } {
  const row = sql
    .exec<{ envelope_json: string }>(
      `SELECT envelope_json FROM event INDEXED BY idx_event_type_generation
        WHERE event_type = 'run.queued' AND run_id = ?
        ORDER BY sandbox_generation DESC, session_sequence DESC LIMIT 1`,
      runId,
    )
    .toArray()[0];
  const payload =
    row === undefined
      ? undefined
      : (
          JSON.parse(row.envelope_json) as {
            payload?: { model?: { modelConnectionId?: unknown }; runtime?: { id?: unknown } };
          }
        ).payload;
  const connection = payload?.model?.modelConnectionId;
  const runtime = payload?.runtime?.id;
  return {
    modelConnectionId: typeof connection === "string" ? connection : null,
    runtimeId: typeof runtime === "string" ? runtime : null,
  };
}

function queueFact(sql: SqlStorage, sessionId: string, factType: string, fact: unknown): void {
  sql.exec(
    `INSERT INTO outbox (id, session_id, sequence, fact_type, schema_version, payload_json, created_at, attempts)
       VALUES (?,?,?,?,?,?,?,0)`,
    crypto.randomUUID(),
    sessionId,
    readNextSessionSequence(sql) - 1,
    factType,
    USAGE_FACT_SCHEMA_VERSION,
    JSON.stringify(fact),
    new Date().toISOString(),
  );
}

/**
 * Hands the ledger's growth since the last hand-over to `runId`, and queues
 * the run's totals so far for D1. Called inside a transaction. Calls reported
 * after a run ended and before the next run's end go to whichever run's end
 * or sandbox stop comes next, so a late call is counted once, if not always
 * against the run that made it. Returns whether a fact was queued.
 */
function handOverRunUsage(host: SessionHost, sessionId: string, runId: string): boolean {
  const sql = host.objectCtx.storage.sql;
  const marked = sql.exec("SELECT 1 AS marked FROM usage_projection_mark WHERE id = 1").toArray();
  if (marked.length === 0) {
    return false;
  }
  const grown = growthSinceProjection(sql);
  if (grown.length === 0) {
    return false;
  }
  for (const { row, growth } of grown) {
    sql.exec(
      `INSERT INTO run_usage (run_id, provider, model_id, ${COLUMN_LIST})
         VALUES (?, ?, ?, ${COUNT_COLUMNS.map(() => "?").join(", ")})
       ON CONFLICT (run_id, provider, model_id) DO UPDATE SET
         ${COUNT_COLUMNS.map((column) => `${column} = MIN(${column} + excluded.${column}, ${Number.MAX_SAFE_INTEGER})`).join(", ")}`,
      runId,
      row.provider,
      row.model_id,
      ...COUNT_COLUMNS.map((column) => growth[column]),
    );
    sql.exec(
      `INSERT OR REPLACE INTO usage_projection (provider, model_id, ${COLUMN_LIST})
         VALUES (?, ?, ${COUNT_COLUMNS.map(() => "?").join(", ")})`,
      row.provider,
      row.model_id,
      ...COUNT_COLUMNS.map((column) => row[column]),
    );
  }
  const totals = sql
    .exec<CountRow>(
      `SELECT ${T_COLUMNS} FROM run_usage AS t WHERE t.run_id = ? ORDER BY t.provider, t.model_id LIMIT ?`,
      runId,
      MAX_USAGE_MODELS,
    )
    .toArray();
  const run = sql
    .exec<{ queued_at: string; started_at: string | null; ended_at: string | null }>(
      "SELECT queued_at, started_at, ended_at FROM run WHERE id = ?",
      runId,
    )
    .toArray()[0];
  const now = new Date().toISOString();
  const queued = readRunQueued(sql, runId);
  const fact: RunUsageFact = {
    runId,
    runtimeId: queued.runtimeId,
    modelConnectionId: queued.modelConnectionId,
    startedAt: run?.started_at ?? run?.queued_at ?? now,
    endedAt: run?.ended_at ?? now,
    models: totals.map(toModelCounts),
  };
  queueFact(sql, sessionId, RUN_USAGE_FACT, fact);
  return true;
}

/**
 * A run has ended: its share of the ledger is queued for D1, and drained now.
 * The run's terminal frame was committed and drained before this, and its end
 * may commit nothing more, so without a drain of its own the fact would wait
 * for the session's next commit. One drain a run, and only a run that called
 * a model.
 */
export function projectRunUsage(host: SessionHost, session: SessionRow, runId: string): void {
  if (host.erased) {
    return;
  }
  let queued = false;
  host.objectCtx.storage.transactionSync(() => {
    queued = handOverRunUsage(host, session.id, runId);
  });
  if (queued) {
    host.objectCtx.waitUntil(host.drainOutboxNow());
  }
}

const ENDED_STATES: ReadonlySet<string> = new Set(["stopped", "failed", "replaced"]);

/**
 * A sandbox generation has just ended (its attachment moved to `stopped`,
 * `failed`, or `replaced`): queue its span, with why it stopped, and hand any
 * calls not yet projected to the session's latest run, so a call made after
 * the run's end is not left behind. Called inside the transaction that moved
 * the attachment, whose commit drains the outbox.
 */
export function recordSandboxSpan(host: SessionHost, generation: number, to: string): void {
  if (!ENDED_STATES.has(to) || host.erased) {
    return;
  }
  const sql = host.objectCtx.storage.sql;
  const session = host.readSession();
  if (session === null) {
    return;
  }
  const attachment = sql
    .exec<{ provider: string | null; started_at: string | null }>(
      "SELECT provider, started_at FROM sandbox_attachment WHERE generation = ?",
      generation,
    )
    .toArray()[0];
  if (attachment === undefined || attachment.started_at === null) {
    return;
  }
  const stop = sql
    .exec<{ cause: string }>("SELECT cause FROM sandbox_stop WHERE generation = ?", generation)
    .toArray()[0];
  const reason: SpanReason =
    to === "stopped"
      ? ((stop?.cause as SpanReason | undefined) ?? "stopped")
      : (to as "failed" | "replaced");
  const fact: SandboxSpanFact = {
    generation,
    provider: attachment.provider,
    startedAt: attachment.started_at,
    stoppedAt: new Date().toISOString(),
    reason,
  };
  queueFact(sql, session.id, SANDBOX_SPAN_FACT, fact);
  if (session.currentRunId !== null) {
    handOverRunUsage(host, session.id, session.currentRunId);
  }
}

/**
 * What the session has spent so far, at list prices, from its own ledger:
 * every call the broker reported since the ledger began, current to the last
 * report and never behind a projection. A spending limit reads this, not the
 * usage tables in D1.
 */
export interface SessionCostSoFar {
  readonly kind: "cost";
  /**
   * When the ledger began, or `null` when no call has been reported. Calls of
   * runs queued before it are not in the figure (record 06).
   */
  readonly since: string | null;
  readonly calls: number;
  /** At list prices; `null` when every call was to a model with no listed price. */
  readonly estimatedUsd: number | null;
  /** Some calls were to a model with no listed price, and are not in the estimate. */
  readonly unpriced: boolean;
  /** One-hour cache writes were priced at the short write's price, so the estimate is low. */
  readonly costLow: boolean;
  /** Some calls were past a provider's long-context line, where list prices rise. */
  readonly longContext: boolean;
  readonly pricesReadOn: typeof PRICES_READ_ON;
}

/**
 * The session's cost so far, or `{ kind: "none" }` for an object that holds no
 * session. Reads the mark and at most `MAX_USAGE_MODELS` rows by key, and
 * writes nothing, so it may be called on every report.
 */
export function sessionCostSoFar(host: SessionHost): SessionCostSoFar | { readonly kind: "none" } {
  if (host.erased || host.readSession() === null) {
    return { kind: "none" };
  }
  const ledger = readLedger(host.objectCtx.storage.sql);
  let usd = 0;
  let priced = false;
  let unpriced = false;
  let costLow = false;
  let longContext = false;
  for (const model of ledger?.models ?? []) {
    // `readLedger` fills every kind from its column; the wire type leaves them optional.
    const tokens = model.tokens as Required<typeof model.tokens>;
    const estimate = estimateCost(model.provider, model.modelId, {
      ...tokens,
      cacheWrite1hTokens: model.cacheWrite1hTokens,
      longContextCalls: model.longContextCalls,
    });
    if (estimate.usd === null) {
      unpriced ||= model.calls > 0;
    } else {
      usd += estimate.usd;
      priced = true;
    }
    costLow ||= estimate.oneHourAtShortPrice;
    longContext ||= estimate.longContext;
  }
  return {
    kind: "cost",
    since: ledger?.since ?? null,
    calls: ledger?.calls ?? 0,
    estimatedUsd: priced || !unpriced ? usd : null,
    unpriced,
    costLow,
    longContext,
    pricesReadOn: PRICES_READ_ON,
  };
}
