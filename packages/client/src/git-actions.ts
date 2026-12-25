/**
 * What the Push and Create PR buttons may do now (record 07), read from the
 * view the way the session object will judge them. The object decides again
 * and says why when it does not push, so this only spares a click that could
 * not work and says why the button is off.
 */

import type { SessionView } from "@oncue/protocol";
import { DEFAULT_POLICY } from "./policy-words";
import { sandboxIsLive } from "./sandbox-live";

export interface GitButtonStates {
  /** Null when Push may be pressed; otherwise the sentence beside the disabled button. */
  readonly pushOff: string | null;
  /** Null when Create PR may be pressed; otherwise why not. */
  readonly pullRequestOff: string | null;
  /** The session already has a pull request, which every push updates; Create PR is not offered. */
  readonly hasPullRequest: boolean;
  /** The object's newest refusal, when it was the user's own push and Push anyway would answer it. */
  readonly offersPushAnyway: boolean;
  /** The object's newest refusal sentence, or null. */
  readonly refusal: string | null;
  /** Null when Update from base may be pressed; otherwise why not (record 07). */
  readonly updateOff: string | null;
  /** The newest update from base in words, or null before one. */
  readonly baseUpdateLine: string | null;
  /** The files the newest update left with conflict markers; empty otherwise. */
  readonly conflictFiles: readonly string[];
  /** The pull request is merged or closed, on a branch the session made, not yet deleted. */
  readonly offersCleanup: boolean;
  /** The cleanup's record, or null before one. */
  readonly branchDeletedLine: string | null;
}

export const UPDATE_OFF = {
  running: "Available when this run ends.",
  stopped: "The sandbox has stopped. Send a message to start it, then update.",
} as const;

/** One line for the newest update from base. */
function baseUpdateWords(update: NonNullable<SessionView["git"]["baseUpdate"]>): string {
  const base = update.baseBranch;
  switch (update.outcome) {
    case "merged":
      return `Merged ${base} into the branch. Push to send it to GitHub.`;
    case "fast_forwarded":
      return `Brought the branch up to ${base}. Push to send it to GitHub.`;
    case "up_to_date":
      return `Already up to date with ${base}.`;
    case "conflicts":
      return `Merged ${base} with conflicts in ${update.files.length} ${update.files.length === 1 ? "file" : "files"}. Resolve them, or ask the agent to, then push.`;
    case "failed":
      return `Could not update from ${base}. Nothing changed; try again.`;
  }
}

export const PUSH_OFF = {
  pushingOff: "Pushing is off for this session.",
  noRun: "Nothing to push yet.",
  running: "Available when this run ends.",
  stopped: "The sandbox has stopped. Send a message to start it, then push.",
  pushing: "Pushing…",
} as const;

export const PULL_REQUEST_OFF = {
  pullRequestsOff: "Pull requests are off for this session.",
  finished: "This session's pull request was closed or merged on GitHub.",
  notPushed: "Push the branch first.",
} as const;

export function gitButtonStates(
  view: SessionView,
  context: { readonly existingBranch: boolean },
): GitButtonStates {
  const policy = view.policy.current ?? DEFAULT_POLICY;
  const run = view.run;
  const pushes = [...view.git.pushes.values()];
  const pushing = pushes.some((push) => push.state === "requested");
  const pushed = pushes.some((push) => push.state === "completed");
  // A stopped sandbox's saved work at the hidden ref can be pushed by the
  // control plane, until a push lands after it (record 07).
  const checkpoint = view.git.checkpoint;
  const savedOffBranch =
    checkpoint?.kind === "checkpoint_ref" &&
    !pushes.some((push) => push.state === "completed" && push.at >= checkpoint.at);
  const pushOff =
    policy.push === "never"
      ? PUSH_OFF.pushingOff
      : run === null
        ? PUSH_OFF.noRun
        : run.outcome === null
          ? PUSH_OFF.running
          : !sandboxIsLive(view.sandbox.state) && !savedOffBranch
            ? PUSH_OFF.stopped
            : pushing
              ? PUSH_OFF.pushing
              : null;
  const pullRequest = view.git.pullRequest;
  const finished = pullRequest?.state === "closed" || pullRequest?.state === "merged";
  const pullRequestOff =
    policy.pullRequest === "never"
      ? PULL_REQUEST_OFF.pullRequestsOff
      : finished
        ? PULL_REQUEST_OFF.finished
        : !pushed && !context.existingBranch
          ? PULL_REQUEST_OFF.notPushed
          : null;
  const refusal = view.git.refusal;
  // The pane offers its actions only on a session with a repository.
  const updateOff =
    run !== null && run.outcome === null
      ? UPDATE_OFF.running
      : !sandboxIsLive(view.sandbox.state)
        ? UPDATE_OFF.stopped
        : null;
  const update = view.git.baseUpdate;
  const deleted = view.git.branchDeleted;
  return {
    updateOff,
    baseUpdateLine: update === null ? null : baseUpdateWords(update),
    conflictFiles: update?.outcome === "conflicts" ? update.files : [],
    offersCleanup: finished && !context.existingBranch && deleted === null,
    branchDeletedLine:
      deleted === null
        ? null
        : `Branch ${deleted.branch} deleted on GitHub, with its saved checkpoint.`,
    pushOff,
    pullRequestOff,
    hasPullRequest: pullRequest !== null,
    offersPushAnyway:
      refusal !== null &&
      refusal.action === "push" &&
      refusal.source === "user" &&
      (refusal.reason === "checks_failed" || refusal.reason === "checks_held"),
    refusal: refusal?.message ?? null,
  };
}
