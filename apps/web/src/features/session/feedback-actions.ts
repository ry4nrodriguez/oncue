/**
 * What Fix CI and Address feedback may do now (records 14 and 16), read from
 * the view the way the session object will judge them. The object decides
 * again and says why when it does not start a round; this only spares a
 * click that could not work, says why a button is off, and says where the
 * round's push will come from.
 */

import { sandboxIsLive } from "@oncue/client";
import type { ReviewItemView, SessionView } from "@oncue/protocol";

export const FIX_OFF = {
  running: "Available when this run ends.",
  noFailure: "GitHub reports no failed check for this commit.",
} as const;

/** Whether a run is queued, working, waiting, or paused: anything that has not ended. */
function runOpen(view: SessionView): boolean {
  return view.run !== null && view.run.outcome === null;
}

/** The session's own "Agent may push", which pushes a round's fix without the checkbox. */
export function sessionAllowsPush(view: SessionView): boolean {
  return view.policy.current?.push === "auto";
}

/** The sentence under a fix button: where the round's push will come from, or that it ends at Push. */
export function pushSentence(view: SessionView, allowPush: boolean): string {
  if (view.policy.current?.push === "never") {
    return "Pushing is off for this session, so the fix stays here until you turn it on and press Push.";
  }
  return allowPush || sessionAllowsPush(view)
    ? "When the agent finishes, OnCue pushes the fix and GitHub runs CI again."
    : "When the agent finishes, press Push to send the fix to CI.";
}

/** A line saying the click starts the sandbox again, or null while it runs. */
export function restartSentence(view: SessionView): string | null {
  return sandboxIsLive(view.sandbox.state) ? null : "Starts the sandbox again, as a message does.";
}

export interface FixCiState {
  /** Fix CI is offered at all: GitHub reported a failed check for the newest head. */
  readonly offered: boolean;
  /** Null when Fix CI may be pressed; otherwise why not. */
  readonly off: string | null;
  /** CI is still running for the head, so the fix may be early. */
  readonly stillRunning: boolean;
}

export function fixCiState(view: SessionView): FixCiState {
  const head = view.ci.head;
  if (head === null || head.counts.failed === 0) {
    return { offered: false, off: FIX_OFF.noFailure, stillRunning: false };
  }
  return {
    offered: true,
    off: runOpen(view) ? FIX_OFF.running : null,
    stillRunning: head.counts.completed < head.counts.total,
  };
}

/** A pull request's items worth showing: every one but a dismissed item, oldest first. */
export function shownReviewItems(view: SessionView): readonly ReviewItemView[] {
  return [...view.reviews.items.values()]
    .filter((item) => item.actionState !== "dismissed")
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** Whether an item may be taken up by Address feedback or dismissed. */
export function isAddressable(item: ReviewItemView): boolean {
  return item.actionState === "unreviewed" || item.actionState === "needs_clarification";
}

export const REVIEW_STATE_WORDS: Record<ReviewItemView["actionState"], string> = {
  unreviewed: "New",
  selected: "Being addressed",
  in_progress: "Being addressed",
  addressed: "Addressed in a run",
  dismissed: "Dismissed",
  needs_clarification: "Needs attention",
  outdated: "Outdated",
};

/** What an item is, in OnCue's words: never GitHub's text. */
export function reviewItemKind(item: ReviewItemView): string {
  if (item.sourceType === "review") {
    return item.githubState === "changes_requested"
      ? "Review: changes requested"
      : item.githubState === "approved"
        ? "Review: approved"
        : "Review";
  }
  if (item.sourceType === "issue_comment") {
    return "Comment";
  }
  return item.location === null
    ? "Comment on the diff"
    : `Comment on ${item.location.path}${item.location.line === null ? "" : ` line ${item.location.line}`}`;
}

/** The line about comments GitHub holds that OnCue did not import, or null when there are none. */
export function notImportedSentence(view: SessionView): string | null {
  const sync = view.reviewSync;
  if (sync === null) {
    return null;
  }
  const parts: string[] = [];
  const { noWriteAccess, bot, overLimit } = sync.notImported;
  if (noWriteAccess > 0) {
    parts.push(
      `${noWriteAccess} ${noWriteAccess === 1 ? "comment" : "comments"} from people without write access to the repository`,
    );
  }
  if (bot > 0) {
    parts.push(`${bot} from ${bot === 1 ? "a bot" : "bots"}`);
  }
  if (overLimit > 0) {
    parts.push(`${overLimit} past the 200 this session keeps`);
  }
  return parts.length === 0
    ? null
    : `${parts.join(", ")} ${noWriteAccess + bot + overLimit === 1 ? "was" : "were"} not imported. Read them on GitHub.`;
}

/** The card above the composer, or null when nothing new waits on GitHub. */
export function feedbackCardText(view: SessionView): string | null {
  const head = view.ci.head;
  const fixed =
    head !== null &&
    [...view.messages.values()].some(
      (message) => message.feedback?.kind === "ci" && message.feedback.headSha === head.sha,
    );
  const ciLine =
    head !== null && head.counts.failed > 0 && !fixed
      ? `CI failed${head.pullRequestNumber === null ? "" : ` on #${head.pullRequestNumber}`}: ${head.counts.failed} of ${head.counts.total} checks failed at ${head.sha.slice(0, 7)}.`
      : null;
  const fresh = shownReviewItems(view).filter((item) => item.actionState === "unreviewed").length;
  const reviewLine =
    fresh === 0 ? null : `${fresh} new review ${fresh === 1 ? "comment" : "comments"} on GitHub.`;
  const lines = [ciLine, reviewLine].filter((line): line is string => line !== null);
  return lines.length === 0 ? null : lines.join(" ");
}
