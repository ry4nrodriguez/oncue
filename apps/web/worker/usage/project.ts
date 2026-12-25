// Writes the session object's usage facts into D1 (migration 0031), from the
// outbox drain that already projects the session's index row, so usage adds
// no Worker request. Each fact is one `batch`, which D1 runs as one
// transaction, so a day table never disagrees with the rows it sums.
//
// Every statement writes only while the session's index row exists and is not
// being deleted: a fact drained after the deletion job removed the session's
// rows cannot bring them back.

import { log } from "../log";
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

export function isUsageFact(factType: string): boolean {
  return factType === RUN_USAGE_FACT || factType === SANDBOX_SPAN_FACT;
}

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

function countValues(model: ModelCounts): number[] {
  return [
    model.calls,
    model.interruptedCalls,
    model.longContextCalls,
    model.inputTokens,
    model.cachedInputTokens,
    model.cacheWriteTokens,
    model.cacheWrite1hTokens,
    model.outputTokens,
    model.reasoningTokens,
  ];
}

const COLUMN_LIST = COUNT_COLUMNS.join(", ");
// The run statements' parameters: ?1 session, ?2 run, ?3 day, ?4 provider,
// ?5 model, ?6 harness, ?7 connection, ?8 to ?16 the nine counts in
// `COUNT_COLUMNS` order, ?17 started, ?18 ended, ?19 now. The day's statement
// takes the first 16, since a statement may not be bound past its highest.
const COUNT_PARAMS = COUNT_COLUMNS.map((_, index) => `?${index + 8}`);
const DAY_PARAMS = 16;

/**
 * Adds a run's growth to its day's row: the fact's totals less what the run's
 * row already holds, and one run when the row is new. Runs before the run's
 * own row is written, and only when the fact carries more calls than that
 * row, so a fact applied twice, or an older one after a newer, adds nothing.
 * A row already there keeps its day and harness, so a top-up lands where the
 * run was first counted.
 */
const ADD_TO_DAY = `
  INSERT INTO usage_day (workspace_id, day, provider, model_id, runtime_id, runs, ${COLUMN_LIST})
  SELECT si.workspace_id,
         COALESCE(old.day, ?3),
         ?4, ?5,
         COALESCE(old.runtime_id, ?6, si.runtime),
         CASE WHEN old.run_id IS NULL THEN 1 ELSE 0 END,
         ${COUNT_COLUMNS.map((column, index) => `${COUNT_PARAMS[index]} - COALESCE(old.${column}, 0)`).join(",\n         ")}
    FROM session_index AS si
    LEFT JOIN usage_run AS old
      ON old.session_id = si.session_id AND old.run_id = ?2 AND old.provider = ?4 AND old.model_id = ?5
   WHERE si.session_id = ?1 AND si.state <> 'deletion_pending' AND ?8 > COALESCE(old.calls, 0)
  ON CONFLICT (workspace_id, day, provider, model_id, runtime_id) DO UPDATE SET
    runs = runs + excluded.runs,
    ${COUNT_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(",\n    ")}`;

/** The run's row for one model: inserted, or replaced by totals with more calls. */
const WRITE_RUN = `
  INSERT INTO usage_run (
    session_id, run_id, provider, model_id, workspace_id, runtime_id, model_connection_id,
    day, started_at, ended_at, ${COLUMN_LIST}, updated_at
  )
  SELECT si.session_id, ?2, ?4, ?5, si.workspace_id, COALESCE(?6, si.runtime), ?7,
         ?3, ?17, ?18, ${COUNT_PARAMS.join(", ")}, ?19
    FROM session_index AS si
   WHERE si.session_id = ?1 AND si.state <> 'deletion_pending'
  ON CONFLICT (session_id, run_id, provider, model_id) DO UPDATE SET
    ${COUNT_COLUMNS.map((column) => `${column} = excluded.${column}`).join(",\n    ")},
    ended_at = excluded.ended_at,
    updated_at = excluded.updated_at
   WHERE excluded.calls > usage_run.calls`;

/** Two statements a model, the day's first, each bound to the same parameters. */
export function runFactStatements(
  db: D1Database,
  sessionId: string,
  fact: RunUsageFact,
  now: string,
): D1PreparedStatement[] {
  const day = utcDay(fact.endedAt);
  return fact.models.flatMap((model) => {
    const params = [
      sessionId,
      fact.runId,
      day,
      model.provider,
      model.modelId,
      fact.runtimeId,
      fact.modelConnectionId,
      ...countValues(model),
      fact.startedAt,
      fact.endedAt,
      now,
    ];
    return [
      db.prepare(ADD_TO_DAY).bind(...params.slice(0, DAY_PARAMS)),
      db.prepare(WRITE_RUN).bind(...params),
    ];
  });
}

// The span statements' parameters: ?1 session, ?2 generation, ?3 day,
// ?4 seconds, ?5 provider, ?6 started, ?7 stopped, ?8 reason; the day's
// statement takes the first four.
const SPAN_DAY_PARAMS = 4;

/** Counts the span into its day once: only while the span's own row is not yet there. */
const ADD_SPAN_TO_DAY = `
  INSERT INTO usage_sandbox_day (workspace_id, day, spans, seconds)
  SELECT si.workspace_id, ?3, 1, ?4
    FROM session_index AS si
   WHERE si.session_id = ?1 AND si.state <> 'deletion_pending'
     AND NOT EXISTS (SELECT 1 FROM usage_sandbox_span WHERE session_id = ?1 AND generation = ?2)
  ON CONFLICT (workspace_id, day) DO UPDATE SET
    spans = spans + 1,
    seconds = seconds + excluded.seconds`;

const WRITE_SPAN = `
  INSERT INTO usage_sandbox_span (
    session_id, generation, workspace_id, provider, started_at, stopped_at, day, seconds, reason
  )
  SELECT si.session_id, ?2, si.workspace_id, ?5, ?6, ?7, ?3, ?4, ?8
    FROM session_index AS si
   WHERE si.session_id = ?1 AND si.state <> 'deletion_pending'
  ON CONFLICT (session_id, generation) DO NOTHING`;

export function spanFactStatements(
  db: D1Database,
  sessionId: string,
  fact: SandboxSpanFact,
): D1PreparedStatement[] {
  const params = [
    sessionId,
    fact.generation,
    utcDay(fact.stoppedAt),
    spanSeconds(fact.startedAt, fact.stoppedAt),
    fact.provider,
    fact.startedAt,
    fact.stoppedAt,
    fact.reason,
  ];
  return [
    db.prepare(ADD_SPAN_TO_DAY).bind(...params.slice(0, SPAN_DAY_PARAMS)),
    db.prepare(WRITE_SPAN).bind(...params),
  ];
}

/**
 * Applies one usage fact, resolving `false` when D1 fails so the drain keeps
 * the row and retries it. A fact that cannot be read is dropped and logged:
 * retrying it could never succeed, and it would hold the backoff up for ever.
 */
export function applyUsageFact(
  db: D1Database,
  sessionId: string,
  factType: string,
  payloadJson: string,
  meta: { readonly release: string; readonly environment: string },
): Promise<boolean> {
  let statements: D1PreparedStatement[] | null = null;
  if (factType === RUN_USAGE_FACT) {
    const fact = parseRunUsageFact(payloadJson);
    statements =
      fact === null ? null : runFactStatements(db, sessionId, fact, new Date().toISOString());
  } else {
    const fact = parseSandboxSpanFact(payloadJson);
    statements = fact === null ? null : spanFactStatements(db, sessionId, fact);
  }
  if (statements === null) {
    log({
      timestamp: new Date().toISOString(),
      severity: "warn",
      service: "session-object",
      release: meta.release,
      environment: meta.environment,
      operation: "usage.project",
      result: "refused",
      errorCategory: "malformed_usage_fact",
      sessionId,
    });
    return Promise.resolve(true);
  }
  if (statements.length === 0) {
    return Promise.resolve(true);
  }
  return db.batch(statements).then(
    () => true,
    () => false,
  );
}
