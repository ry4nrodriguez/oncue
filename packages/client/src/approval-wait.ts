/**
 * How a card waits (records 04 and 09), in the words both apps show. A card
 * has no deadline: while the sandbox is up the agent's call is held, and once
 * the sandbox stops the card stays, and answering starts the run again. Pure.
 */

import { type ApprovalView, approvalHasDeadline, type SessionView } from "@oncue/protocol";

/** `waiting`: the sandbox holds the call. `parked`: it stopped, and an answer resumes the run. */
export type ApprovalWait = "waiting" | "parked";

export function approvalWait(view: SessionView, approval: ApprovalView): ApprovalWait {
  const state = view.runs.get(approval.runId)?.state;
  return state === "paused" || state === "interrupted" ? "parked" : "waiting";
}

export const APPROVAL_WAIT_WORDS: Readonly<Record<ApprovalWait, string>> = {
  waiting: "Waiting for you",
  parked: "The sandbox has stopped. Answering starts it again.",
};

/**
 * Said on the card of a session with no repository: nothing of its work is
 * kept when the sandbox stops, and a long wait stops it.
 */
export const NO_REPOSITORY_WAIT_WORDS: Readonly<Record<ApprovalWait, string>> = {
  waiting:
    "This session has no repository, so if the sandbox stops while this waits, its files are lost.",
  parked: "This session has no repository, so the stopped sandbox's files were lost with it.",
};

/**
 * How a card that ended without an answer ended. A card from before cards
 * waited carries a deadline, and `tool_denied` then meant it ran out; now it
 * means the agent's call ended on its own.
 */
export function unansweredWords(approval: ApprovalView): string {
  if (approval.expiredEffect === "tool_denied") {
    return approvalHasDeadline(approval.expiresAt)
      ? "Denied, no answer in time"
      : "Withdrawn, the agent's call ended";
  }
  return "Ended without an answer";
}
