// The session's spending limit in the object (record 06, "Spending limit").
// Checked on each usage report the broker sends, which is one per forwarded
// model call, so the state and the ledger's totals are read once a wake and
// then kept in memory (record 01, "Read cost"). The pause stops the sandbox at
// once, as a pause on a rejected key does, so a run past its limit stops
// spending.

import { buildEvent, MAX_USAGE_MODELS } from "@oncue/protocol";
import type { UsageReport } from "../../broker/usage-ledger";
import { readWorkspaceLimits } from "../../limits/store";
import { log } from "../../log";
import {
  decideSpend,
  INITIAL_SPEND_STATE,
  type LedgerModel,
  limitCents,
  pauseDetail,
  type SpendState,
  spentFromLedger,
} from "../spend";
import type { SessionHost } from "./host";
import { applyLifecycleRunEvent } from "./store-lifecycle";
import type { SessionRow } from "./types";

/**
 * The spend state and the ledger's token totals as last read, per object. The
 * state follows the pattern of the list facts: a read in the commit that wrote
 * is not kept, because that commit could still roll back. The ledger has one
 * writer, the usage report, which adds the same amounts here once its own
 * transaction has committed.
 */
interface SpendMemory {
  state: { readonly held: SpendState } | "written" | undefined;
  ledger: LedgerModel[] | undefined;
}

const spendMemory = new WeakMap<SqlStorage, SpendMemory>();

function memoryOf(sql: SqlStorage): SpendMemory {
  let memory = spendMemory.get(sql);
  if (memory === undefined) {
    memory = { state: undefined, ledger: undefined };
    spendMemory.set(sql, memory);
  }
  return memory;
}

/** Erasure empties storage, so what this object remembers of it goes too. */
export function forgetSpendMemory(sql: SqlStorage): void {
  spendMemory.delete(sql);
}

/** The ledger's rows by primary key, at most `MAX_USAGE_MODELS`, as the estimate needs them. */
function readLedgerModels(sql: SqlStorage): LedgerModel[] {
  return sql
    .exec<{
      provider: string;
      model_id: string;
      input_tokens: number;
      cached_input_tokens: number;
      cache_write_tokens: number;
      cache_write_1h_tokens: number;
      output_tokens: number;
      reasoning_tokens: number;
    }>(
      `SELECT provider, model_id, input_tokens, cached_input_tokens, cache_write_tokens,
              cache_write_1h_tokens, output_tokens, reasoning_tokens
         FROM model_usage ORDER BY provider, model_id LIMIT ?`,
      MAX_USAGE_MODELS,
    )
    .toArray()
    .map((row) => ({
      provider: row.provider,
      modelId: row.model_id,
      tokens: {
        inputTokens: row.input_tokens,
        cachedInputTokens: row.cached_input_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        outputTokens: row.output_tokens,
        reasoningTokens: row.reasoning_tokens,
      },
      cacheWrite1hTokens: row.cache_write_1h_tokens,
    }));
}

/** The ledger as the estimate needs it: read once a wake, then from memory. */
function ledgerModels(sql: SqlStorage): readonly LedgerModel[] {
  const memory = memoryOf(sql);
  if (memory.ledger === undefined) {
    memory.ledger = readLedgerModels(sql);
  }
  return memory.ledger;
}

/**
 * Adds a committed report to the remembered ledger exactly as the statement
 * that wrote it did, capped at `total`. Only called once a report was written,
 * so a model it does not hold yet is one the statement inserted.
 */
export function rememberUsage(sql: SqlStorage, report: UsageReport, total: number): void {
  const ledger = spendMemory.get(sql)?.ledger;
  if (ledger === undefined) {
    // Nothing remembered yet: the first estimate reads the ledger with this report in it.
    return;
  }
  const add = (held: number, more: number) => Math.min(held + more, total);
  const index = ledger.findIndex(
    (model) => model.provider === report.provider && model.modelId === report.modelId,
  );
  const held = index === -1 ? undefined : ledger[index];
  const next: LedgerModel = {
    provider: report.provider,
    modelId: report.modelId,
    tokens: {
      inputTokens: add(held?.tokens.inputTokens ?? 0, report.tokens.inputTokens),
      cachedInputTokens: add(held?.tokens.cachedInputTokens ?? 0, report.tokens.cachedInputTokens),
      cacheWriteTokens: add(held?.tokens.cacheWriteTokens ?? 0, report.tokens.cacheWriteTokens),
      outputTokens: add(held?.tokens.outputTokens ?? 0, report.tokens.outputTokens),
      reasoningTokens: add(held?.tokens.reasoningTokens ?? 0, report.tokens.reasoningTokens),
    },
    cacheWrite1hTokens: add(held?.cacheWrite1hTokens ?? 0, report.cacheWrite1hTokens),
  };
  if (index === -1) {
    ledger.push(next);
  } else {
    ledger[index] = next;
  }
}

export function readSpendState(sql: SqlStorage): SpendState {
  const memory = memoryOf(sql);
  const held = memory.state;
  if (held !== undefined && held !== "written") {
    return held.held;
  }
  const row = sql
    .exec<{
      warn_cents: number;
      pause_cents: number;
      raised_cents: number;
      warned: number;
      paused_run_id: string | null;
    }>(
      "SELECT warn_cents, pause_cents, raised_cents, warned, paused_run_id FROM spend_limit WHERE id = 1",
    )
    .toArray()[0];
  const state: SpendState =
    row === undefined
      ? INITIAL_SPEND_STATE
      : {
          warnCents: row.warn_cents,
          pauseCents: row.pause_cents,
          raisedCents: row.raised_cents,
          warned: row.warned === 1,
          pausedRunId: row.paused_run_id,
        };
  memory.state = held === "written" ? undefined : { held: state };
  return state;
}

export function writeSpendState(sql: SqlStorage, state: SpendState): void {
  memoryOf(sql).state = "written";
  sql.exec(
    `INSERT INTO spend_limit (id, warn_cents, pause_cents, raised_cents, warned, paused_run_id)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       warn_cents = excluded.warn_cents,
       pause_cents = excluded.pause_cents,
       raised_cents = excluded.raised_cents,
       warned = excluded.warned,
       paused_run_id = excluded.paused_run_id`,
    state.warnCents,
    state.pauseCents,
    state.raisedCents,
    state.warned ? 1 : 0,
    state.pausedRunId,
  );
}

/** A `spend.raise`'s planning input: the state and the spend so far, at most 17 keyed rows a wake. */
export function readSpendFact(sql: SqlStorage): {
  readonly state: SpendState;
  readonly spentCents: number;
} {
  return { state: readSpendState(sql), spentCents: spentFromLedger(ledgerModels(sql)).cents };
}

/**
 * After a usage report was added: states the warning once, or pauses a
 * running run at the limit. Both are the object's own events, so the sandbox
 * can neither write nor suppress them.
 */
export function checkSpend(
  host: SessionHost,
  session: SessionRow,
  run: { readonly id: string; readonly state: string } | null,
): void {
  const sql = host.objectCtx.storage.sql;
  const state = readSpendState(sql);
  const spent = spentFromLedger(ledgerModels(sql)).cents;
  const step = decideSpend(state, spent, run);
  if (step.kind === "none") {
    return;
  }
  const now = new Date().toISOString();
  const limit = limitCents(state);
  const spendEvent = buildEvent("spend.limit", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      state: step.kind === "warn" ? "warned" : "paused",
      spentCents: spent,
      warnCents: state.warnCents,
      limitCents: limit,
    },
  });
  if (step.kind === "warn") {
    host.commitControlEvents(session, [spendEvent], now, () => {
      writeSpendState(sql, { ...state, warned: true });
    });
    return;
  }
  const paused = buildEvent("run.paused", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: step.runId,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: { reason: "spending_limit", detail: pauseDetail(spent, limit), checkpointId: null },
  });
  host.commitControlEvents(session, [spendEvent, paused], now, () => {
    writeSpendState(sql, { ...state, warned: true, pausedRunId: step.runId });
    applyLifecycleRunEvent(sql, paused, now);
  });
  // The rearm sees the pause and stops the sandbox at once.
  host.objectCtx.waitUntil(host.rearm());
}

/**
 * The workspace's amounts, read from D1 when a run starts, so a change in
 * Settings reaches a session at its next run. A failed read keeps the copy
 * the session has, which is the defaults for one that never read any.
 */
export async function refreshSpendLimits(host: SessionHost, session: SessionRow): Promise<void> {
  let spend: { readonly warnCents: number; readonly pauseCents: number };
  try {
    spend = (await readWorkspaceLimits(host.objectEnv.DB, session.workspaceId)).spend;
  } catch {
    log({
      timestamp: new Date().toISOString(),
      severity: "warn",
      service: "session-object",
      release: host.objectEnv.ONCUE_RELEASE,
      environment: host.objectEnv.ONCUE_ENV,
      operation: "session.spend_limits",
      result: "failed",
      errorCategory: "limits_unreadable",
      sessionId: session.id,
    });
    return;
  }
  const sql = host.objectCtx.storage.sql;
  // Read after the await, so a raise or pause committed meanwhile is kept.
  const state = readSpendState(sql);
  if (state.warnCents === spend.warnCents && state.pauseCents === spend.pauseCents) {
    return;
  }
  writeSpendState(sql, { ...state, warnCents: spend.warnCents, pauseCents: spend.pauseCents });
}
