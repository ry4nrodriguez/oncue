/**
 * The session's spending limit as both apps show it (record 06, "Spending
 * limit"): a quiet notice once model spend passes the warning, and a card when
 * the limit pauses the run. The object decides every amount; these only read
 * what it committed.
 */

import type { RunId, RunView, SpendView } from "@oncue/protocol";

/** What one "Continue" allows. The object holds the real amount; this is for the button's words. */
export const SPEND_RAISE_CENTS = 100;

/** Plain dollars, to the cent. */
export function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export const SPENDING_WORDS = {
  title: "Spending limit reached",
  continue: `Continue with ${dollars(SPEND_RAISE_CENTS)} more`,
  stop: "Stop",
  modalNote: "Counts model spend only. Modal's compute is billed to your Modal account.",
} as const;

export interface SpendingPause {
  readonly runId: RunId;
  /** The object's own sentence: what was spent against which limit. */
  readonly detail: string;
}

/** The pause the card is for: the current run stopped at the limit, or null. */
export function spendingPause(
  run: Pick<RunView, "runId" | "state" | "pause"> | null,
): SpendingPause | null {
  if (run === null || run.state !== "paused" || run.pause?.reason !== "spending_limit") {
    return null;
  }
  return { runId: run.runId, detail: run.pause.detail };
}

/**
 * The notice past the warning and under the limit, or null. It reads only the
 * latest statement, so a pause or a raise replaces it.
 */
export function spendWarning(spend: SpendView | null): string | null {
  if (spend === null || spend.state !== "warned") {
    return null;
  }
  return `Model spend passed ${dollars(spend.warnCents)} this session. The run pauses at ${dollars(spend.limitCents)}.`;
}
