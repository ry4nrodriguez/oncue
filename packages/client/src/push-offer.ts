/**
 * The offer to push under the agent's reply (record 07). A run that asked with
 * `git_push`, or that ended having changed files without asking, leaves its
 * work waiting on the person where nothing let the agent push by itself. Read
 * from the view, so the box appears and goes with the events themselves.
 */

import type { SessionView } from "@oncue/protocol";
import { agentLevelOf, DEFAULT_POLICY } from "./policy-words";
import type { KeyValueStorage } from "./ports";

export interface PushOffer {
  readonly runId: string;
  /** The draft pull request is offered with the push. */
  readonly openPullRequest: boolean;
}

/**
 * The offer waiting on the newest run, or null. An ask the object honoured is
 * followed by its push, and one it could not act on by a refusal; either ends
 * the offer, as does the person's own push.
 *
 * A model does not reliably ask, so a run that only changed files is offered
 * too, with the pull request the session has not opened yet. On a branch that
 * existed before the session that unasked offer is of the push alone.
 */
export function pushOfferOf(
  view: SessionView,
  context: { readonly existingBranch: boolean } = { existingBranch: false },
): PushOffer | null {
  const run = view.run;
  if (run === null || run.outcome === null) {
    return null;
  }
  const ask = view.git.pushAsks.get(run.runId);
  const changedFiles = run.ending?.outcome === "completed" && run.ending.changes !== undefined;
  if (ask === undefined && !changedFiles) {
    return null;
  }
  const policy = view.policy.current ?? DEFAULT_POLICY;
  if (policy.push === "never" || agentLevelOf(policy) === "only_me") {
    return null;
  }
  // The run's own start stands in for the ask's time when the agent never asked.
  const since = ask?.at ?? run.startedAt ?? run.queuedAt;
  const answered =
    [...view.git.pushes.values()].some((push) => push.at >= since) ||
    (view.git.refusal !== null && view.git.refusal.at >= since);
  if (answered) {
    return null;
  }
  const wantsPullRequest = ask === undefined ? !context.existingBranch : ask.openPullRequest;
  return {
    runId: run.runId,
    openPullRequest:
      wantsPullRequest && policy.pullRequest !== "never" && view.git.pullRequest === null,
  };
}

const DISMISSED_PREFIX = "oncue:push-offer-dismissed:";

/** Whether this device's reader said "Not now" to a run's offer. Reads nothing when storage is unavailable. */
export function offerDismissed(storage: KeyValueStorage, runId: string): boolean {
  try {
    return storage.getItem(DISMISSED_PREFIX + runId) === "1";
  } catch {
    return false;
  }
}

export function dismissOffer(storage: KeyValueStorage, runId: string): void {
  try {
    storage.setItem(DISMISSED_PREFIX + runId, "1");
  } catch {
    // The box still closes for this page; it only comes back on a reload.
  }
}
