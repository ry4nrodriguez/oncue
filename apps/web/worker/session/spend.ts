/**
 * The session's spending limit (record 06, "Spending limit"): model spend
 * only, never Modal's, estimated from the usage ledger at the catalog's list
 * prices. Past the warning the clients are told once; at the limit a running
 * run pauses and its sandbox stops, and the person may allow a fixed amount
 * more. Pure: the object reads the rows and commits what this decides.
 */

import type { TokenCounts } from "@oncue/protocol";
import { findModel } from "../broker/providers/catalog";

/** What a workspace that has chosen nothing gets: warn at $1, pause at $2. */
export const DEFAULT_SPEND_LIMITS: SpendLimits = { warnCents: 100, pauseCents: 200 };

/** What one "Continue" on the spending card allows, set here so a client cannot choose it. */
export const SPEND_RAISE_CENTS = 100;

/**
 * The most a workspace may set either amount to, and the most a session can be
 * raised to by its card. A fixed ceiling in code, so a stored value or a
 * stream of clicks can never make the limit unbounded.
 */
export const MAX_SPEND_LIMIT_CENTS = 100_000;

export interface SpendLimits {
  readonly warnCents: number;
  readonly pauseCents: number;
}

/** The object's one row of spending state. */
export interface SpendState extends SpendLimits {
  /** What the person allowed past the limit with the card, in all. */
  readonly raisedCents: number;
  /** Whether the warning was stated this session. */
  readonly warned: boolean;
  /** The run the limit paused and no one has continued yet, or null. */
  readonly pausedRunId: string | null;
}

export const INITIAL_SPEND_STATE: SpendState = {
  ...DEFAULT_SPEND_LIMITS,
  raisedCents: 0,
  warned: false,
  pausedRunId: null,
};

/** One model's totals as the ledger holds them. */
export interface LedgerModel {
  readonly provider: string;
  readonly modelId: string;
  readonly tokens: TokenCounts;
  readonly cacheWrite1hTokens: number;
}

export interface SpendReading {
  /** The estimate, rounded up to a whole cent so a limit is never reached late by rounding. */
  readonly cents: number;
  /** Models the catalog has no price for, which the estimate leaves out. */
  readonly unpriced: number;
}

/**
 * What the session has spent on models, from its own usage ledger. This is
 * the one place cost is computed for the limit, so a better source (the
 * usage session's cost-so-far, once there is one) replaces only this.
 */
export function spentFromLedger(models: readonly LedgerModel[]): SpendReading {
  let usd = 0;
  let unpriced = 0;
  for (const model of models) {
    const price = findModel(model.provider, model.modelId)?.price;
    if (price === undefined) {
      unpriced += 1;
      continue;
    }
    const tokens = model.tokens;
    const perToken =
      tokens.inputTokens * price.inputPerMTok +
      tokens.cachedInputTokens * price.cacheReadPerMTok +
      tokens.cacheWriteTokens * price.cacheWritePerMTok +
      model.cacheWrite1hTokens * (price.cacheWrite1hPerMTok ?? price.cacheWritePerMTok) +
      // Reasoning is billed as output where a provider reports it apart.
      (tokens.outputTokens + tokens.reasoningTokens) * price.outputPerMTok;
    usd += perToken / 1_000_000;
  }
  // A float sum just over a whole cent is not charged one more; nothing is below zero.
  return { cents: Math.max(0, Math.ceil(usd * 100 - 1e-9)), unpriced };
}

/** The limit in force: the workspace's amount and what the card allowed since. */
export function limitCents(state: SpendState): number {
  return Math.min(state.pauseCents + state.raisedCents, MAX_SPEND_LIMIT_CENTS);
}

export type SpendStep =
  | { readonly kind: "none" }
  | { readonly kind: "warn" }
  | { readonly kind: "pause"; readonly runId: string };

/**
 * What one report's new total calls for. Only a running run is paused: a run
 * waiting on a card makes no calls, and a paused or ended one has nothing to
 * stop. The warning is stated once, and not when the same report pauses.
 */
export function decideSpend(
  state: SpendState,
  spentCents: number,
  run: { readonly id: string; readonly state: string } | null,
): SpendStep {
  if (run !== null && run.state === "running" && spentCents >= limitCents(state)) {
    return { kind: "pause", runId: run.id };
  }
  if (!state.warned && spentCents >= state.warnCents && spentCents < limitCents(state)) {
    return { kind: "warn" };
  }
  return { kind: "none" };
}

/**
 * The card's "Continue": allowed only for the run the limit paused, and never
 * past the ceiling. The new limit is a fixed step past whichever is higher,
 * the limit or what was spent, so a session that was already past its limit
 * (a ledger older than the limit, or a long call) is not paused again by its
 * next call. Returns the new state, or a refusal in words.
 */
export function raiseSpend(
  state: SpendState,
  runId: string,
  spentCents: number,
):
  | { readonly kind: "raised"; readonly state: SpendState }
  | { readonly kind: "refuse"; readonly detail: string } {
  if (state.pausedRunId !== runId) {
    return { kind: "refuse", detail: "the spending limit did not pause this run" };
  }
  if (limitCents(state) >= MAX_SPEND_LIMIT_CENTS) {
    return { kind: "refuse", detail: "this session is at the highest spending limit OnCue allows" };
  }
  const from = Math.max(limitCents(state), spentCents);
  const limit = Math.min(from + SPEND_RAISE_CENTS, MAX_SPEND_LIMIT_CENTS);
  return {
    kind: "raised",
    state: { ...state, raisedCents: limit - state.pauseCents, pausedRunId: null },
  };
}

/** A workspace's stored amounts, held to what makes sense: both within the ceiling, the warning at or below the limit. */
export function isValidSpendLimits(value: SpendLimits): boolean {
  return (
    Number.isSafeInteger(value.warnCents) &&
    Number.isSafeInteger(value.pauseCents) &&
    value.warnCents >= 0 &&
    value.pauseCents >= 1 &&
    value.pauseCents <= MAX_SPEND_LIMIT_CENTS &&
    value.warnCents <= value.pauseCents
  );
}

/** Plain dollars for the object's own words, such as the pause's detail. */
export function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** The run's pause detail, in the object's words. */
export function pauseDetail(spentCents: number, limit: number): string {
  return `Model spend reached about ${dollars(spentCents)} this session, at its ${dollars(limit)} limit. Modal's compute is not counted.`;
}

/** The resumed run's first message after the person allowed more. */
export function raisedMessage(limit: number): string {
  return `The person allowed more model spend for this session, up to ${dollars(limit)}. Carry on with the task where you left off.`;
}
