import { deliveryAllowed, type RunView } from "@oncue/protocol";

/**
 * Whether a message may be held for the next run instead of steering this one,
 * read from the protocol's table so the clients and the object agree. A run
 * that has ended takes no held message: the next message starts a run.
 */
export function canHoldForNextRun(run: Pick<RunView, "state" | "ending"> | null): boolean {
  return run !== null && run.ending === null && deliveryAllowed(run.state, "run_next");
}

/**
 * Whether the composer offers both a steer and a hold, so the person chooses.
 * While the run starts a message can only be held, and after it ends only start one.
 */
export function offersAfterThis(run: Pick<RunView, "state" | "ending"> | null): boolean {
  return (
    run !== null &&
    run.ending === null &&
    deliveryAllowed(run.state, "steer_current_run") &&
    deliveryAllowed(run.state, "run_next")
  );
}

/** The label of the composer's choice to hold the message. */
export const AFTER_THIS_LABEL = "Send after this run";

/** What the held-message list says under its heading. */
export function heldSummary(count: number): string {
  return count === 1
    ? "1 message waits for the next run"
    : `${count} messages wait for the next run`;
}

/** Send now's note when the run is asking a question: the steer dismisses it. */
export const SEND_NOW_DISMISSES_QUESTION =
  "Sending now answers the open question with this message instead.";
