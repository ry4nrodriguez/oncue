// What the session's model calls cost (record 06, "Cost"). The broker prices
// each call when it ends and reports the figure with its tokens; this module
// keeps the sums beside the token ledger and reads them back. A stored cost is
// never recomputed, so a later price change touches only later calls.
//
// Calls recorded before costs were reported have tokens and no cost. The first
// priced call of a model keeps those tokens apart as its baseline, which is
// priced once, when read, at the schedule in force on the ledger's `since`,
// and shown as an estimate.
//
// Everything here is bounded per report (record 01, "Read cost"): one keyed
// update, and at a model's first priced call one keyed insert and the update
// again; a read of the cost is the mark and at most `MAX_USAGE_MODELS` rows.

import {
  type CountedCall,
  costOfCall,
  findEntry,
  MODEL_PROVIDERS,
  type ModelProvider,
} from "@oncue/models";
import { MAX_USAGE_MODELS } from "@oncue/protocol";
import type { UsageReport } from "../../broker/usage-ledger";

/** A total is held here, so it stays a number JSON can carry however many calls are added. */
const MAX_TOTAL = Number.MAX_SAFE_INTEGER;

/** The fields a report may carry about its cost, all optional so an older report still parses. */
export const REPORT_COST_KEYS = ["costNanoUsd", "costSource", "priceFrom"] as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A report's cost fields, checked: `{}` when it carries none, `null` when
 * what it carries is malformed. A list price names its schedule's date; an
 * unpriced call costs nothing and names none.
 */
export function parseReportCost(
  body: Readonly<Record<string, unknown>>,
): Pick<UsageReport, "costNanoUsd" | "costSource" | "priceFrom"> | null {
  const { costNanoUsd, costSource, priceFrom } = body;
  if (costNanoUsd === undefined && costSource === undefined && priceFrom === undefined) {
    return {};
  }
  if (
    costSource === "list" &&
    isCount(costNanoUsd) &&
    typeof priceFrom === "string" &&
    DATE.test(priceFrom)
  ) {
    return { costNanoUsd, costSource, priceFrom };
  }
  if (costSource === "unpriced" && costNanoUsd === 0 && priceFrom === undefined) {
    return { costNanoUsd: 0, costSource };
  }
  return null;
}

/**
 * The model's cost row, made at its first priced call with the tokens recorded
 * before that call as its baseline: the usage row as it now stands, less the
 * call just added to it. Kept when it is already there.
 */
const OPEN_COST_ROW = `
  INSERT INTO model_cost (
    provider, model_id, cost_nano_usd, priced_calls, unpriced_calls, last_price_from,
    baseline_calls, baseline_long_context_calls, baseline_input_tokens,
    baseline_cached_input_tokens, baseline_cache_write_tokens, baseline_cache_write_1h_tokens,
    baseline_output_tokens, baseline_reasoning_tokens
  )
  SELECT provider, model_id, 0, 0, 0, NULL,
         MAX(calls - 1, 0), MAX(long_context_calls - ?3, 0), MAX(input_tokens - ?4, 0),
         MAX(cached_input_tokens - ?5, 0), MAX(cache_write_tokens - ?6, 0),
         MAX(cache_write_1h_tokens - ?7, 0), MAX(output_tokens - ?8, 0),
         MAX(reasoning_tokens - ?9, 0)
    FROM model_usage WHERE provider = ?1 AND model_id = ?2
  ON CONFLICT (provider, model_id) DO NOTHING`;

const ADD_COST = `
  UPDATE model_cost SET
    cost_nano_usd = MIN(cost_nano_usd + ?3, ?6),
    priced_calls = MIN(priced_calls + ?4, ?6),
    unpriced_calls = MIN(unpriced_calls + ?5, ?6),
    last_price_from = COALESCE(?7, last_price_from)
  WHERE provider = ?1 AND model_id = ?2`;

/**
 * Adds one call's cost to its model's row, after the call's tokens were added
 * to `model_usage` in the same transaction. A report with no cost (an older
 * broker's) counts as an unpriced call. The row is opened only when the
 * update finds none, so a model's later calls read and write that one row.
 */
export function addCallCost(sql: SqlStorage, report: UsageReport): void {
  const priced = report.costSource === "list";
  const add = (): number =>
    sql.exec(
      ADD_COST,
      report.provider,
      report.modelId,
      // An unpriced call carries 0, and only an older broker's report carries none.
      report.costNanoUsd ?? 0,
      priced ? 1 : 0,
      priced ? 0 : 1,
      MAX_TOTAL,
      report.priceFrom ?? null,
    ).rowsWritten;
  if (add() > 0) {
    return;
  }
  sql.exec(
    OPEN_COST_ROW,
    report.provider,
    report.modelId,
    report.longContext ? 1 : 0,
    report.tokens.inputTokens,
    report.tokens.cachedInputTokens,
    report.tokens.cacheWriteTokens,
    report.cacheWrite1hTokens,
    report.tokens.outputTokens,
    report.tokens.reasoningTokens,
  );
  add();
}

/** One model's cost, as the API reports it and the usage totals read it. */
export interface ModelCost {
  readonly provider: string;
  readonly modelId: string;
  /** The sum of each priced call's cost when it ended, in nanodollars. */
  readonly costNanoUsd: number;
  readonly pricedCalls: number;
  /** Calls OnCue had no price for, which add nothing to the cost. */
  readonly unpricedCalls: number;
  /** The schedule that priced the latest priced call, `YYYY-MM-DD`, or null before any. */
  readonly priceFrom: string | null;
  /**
   * Calls recorded before costs were, priced once at the schedule in force on
   * the ledger's `since`, all at the first tier; null when there are none.
   * `nanoUsd` is null when OnCue has no price for the model.
   */
  readonly estimate: {
    readonly calls: number;
    readonly nanoUsd: number | null;
    readonly longContextCalls: number;
  } | null;
}

export interface SessionCost {
  /** When the ledger began; calls before it are in no figure. */
  readonly since: string;
  readonly models: readonly ModelCost[];
  /** Every priced call's cost and every estimate, in nanodollars. */
  readonly totalNanoUsd: number;
  /** True when some of the total is an estimate, or some call had no price. */
  readonly partial: boolean;
}

interface CostRow extends Record<string, SqlStorageValue> {
  provider: string;
  model_id: string;
  cost_nano_usd: number | null;
  priced_calls: number | null;
  unpriced_calls: number | null;
  last_price_from: string | null;
  baseline_calls: number;
  baseline_long_context_calls: number;
  baseline_input_tokens: number;
  baseline_cached_input_tokens: number;
  baseline_cache_write_tokens: number;
  baseline_cache_write_1h_tokens: number;
  baseline_output_tokens: number;
  baseline_reasoning_tokens: number;
}

/** The calls a model's estimate covers, as one call's counts. */
function baselineCall(row: CostRow): CountedCall {
  return {
    input: row.baseline_input_tokens,
    cacheRead: row.baseline_cached_input_tokens,
    cacheWriteShort: row.baseline_cache_write_tokens,
    cacheWriteLong: row.baseline_cache_write_1h_tokens,
    output: row.baseline_output_tokens,
    reasoning: row.baseline_reasoning_tokens,
  };
}

/**
 * Calls summed together priced at `at`, or null where OnCue carries no price
 * for the model then. The sum says nothing of any one call's size, so the
 * first tier prices it; the calls that read past the line are counted beside it.
 */
function estimateOf(
  provider: string,
  modelId: string,
  call: CountedCall,
  at: string,
): number | null {
  const entry = (MODEL_PROVIDERS as readonly string[]).includes(provider)
    ? findEntry(provider as ModelProvider, modelId)
    : null;
  if (entry === null) {
    return null;
  }
  const firstTier = {
    ...entry,
    prices: entry.prices.map((schedule) => ({ ...schedule, tiers: schedule.tiers.slice(0, 1) })),
  };
  return costOfCall(firstTier, call, at)?.nanoUsd ?? null;
}

/**
 * The session's cost, or null for a session with no ledger. This is the one
 * reading of stored cost: the API answers with it and a usage total sums its
 * `totalNanoUsd`. One read of the mark and at most `MAX_USAGE_MODELS` rows.
 */
export function sessionCostOf(sql: SqlStorage): SessionCost | null {
  const mark = sql
    .exec<{ since: string }>("SELECT since FROM usage_mark WHERE id = 1")
    .toArray()[0];
  if (mark === undefined) {
    return null;
  }
  const rows = sql
    .exec<CostRow>(
      `SELECT u.provider, u.model_id,
              c.cost_nano_usd, c.priced_calls, c.unpriced_calls, c.last_price_from,
              -- A model with no cost row has had no priced call: its whole
              -- usage is the baseline.
              COALESCE(c.baseline_calls, u.calls) AS baseline_calls,
              COALESCE(c.baseline_long_context_calls, u.long_context_calls)
                AS baseline_long_context_calls,
              COALESCE(c.baseline_input_tokens, u.input_tokens) AS baseline_input_tokens,
              COALESCE(c.baseline_cached_input_tokens, u.cached_input_tokens)
                AS baseline_cached_input_tokens,
              COALESCE(c.baseline_cache_write_tokens, u.cache_write_tokens)
                AS baseline_cache_write_tokens,
              COALESCE(c.baseline_cache_write_1h_tokens, u.cache_write_1h_tokens)
                AS baseline_cache_write_1h_tokens,
              COALESCE(c.baseline_output_tokens, u.output_tokens) AS baseline_output_tokens,
              COALESCE(c.baseline_reasoning_tokens, u.reasoning_tokens)
                AS baseline_reasoning_tokens
         FROM model_usage u
         LEFT JOIN model_cost c ON c.provider = u.provider AND c.model_id = u.model_id
        ORDER BY u.provider, u.model_id LIMIT ?`,
      MAX_USAGE_MODELS,
    )
    .toArray();
  let total = 0;
  let partial = false;
  const models = rows.map((row): ModelCost => {
    const estimate =
      row.baseline_calls === 0
        ? null
        : {
            calls: row.baseline_calls,
            nanoUsd: estimateOf(row.provider, row.model_id, baselineCall(row), mark.since),
            longContextCalls: row.baseline_long_context_calls,
          };
    const cost = row.cost_nano_usd ?? 0;
    const unpriced = row.unpriced_calls ?? 0;
    total = Math.min(total + cost + (estimate?.nanoUsd ?? 0), MAX_TOTAL);
    partial = partial || estimate !== null || unpriced > 0;
    return {
      provider: row.provider,
      modelId: row.model_id,
      costNanoUsd: cost,
      pricedCalls: row.priced_calls ?? 0,
      unpricedCalls: unpriced,
      priceFrom: row.last_price_from,
      estimate,
    };
  });
  return { since: mark.since, models, totalNanoUsd: total, partial };
}
