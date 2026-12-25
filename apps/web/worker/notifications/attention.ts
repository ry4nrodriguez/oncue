// Whether a session needs its user, has finished, or neither (record 17).
// Decided from the two facts every outbox snapshot already reads, so the
// session object pays no extra read to classify a commit.

import type { RunState } from "@oncue/protocol";

/** Why a session needs its user. `waiting` is an open card, named at delivery. */
export type NeedsYouReason =
  | "waiting"
  | "approval"
  | "paused"
  | "interrupted"
  | "blocked"
  | "failed";

/** The outcomes a "finished" notification names. `cancelled` is never notified. */
export type FinishedState = "verified" | "completed_with_warnings" | "completed";

export type Attention =
  | { readonly kind: "none" }
  | { readonly kind: "needs_you"; readonly reason: NeedsYouReason; readonly runId: string | null }
  | { readonly kind: "finished"; readonly state: FinishedState; readonly runId: string };

/** What the session object keeps from the last classification it committed. */
export interface AttentionMark {
  readonly kind: Attention["kind"];
  readonly runId: string | null;
}

type RunClass =
  | { readonly kind: "none" }
  | { readonly kind: "needs_you"; readonly reason: NeedsYouReason }
  | { readonly kind: "finished"; readonly state: FinishedState };

/**
 * Every run state, so a new one is a compile error here. `failed` and
 * `interrupted` need the user because nothing moves until they act;
 * `cancelled` was the user's own act, or an archive's.
 */
const RUN_CLASS: Record<RunState, RunClass> = {
  created: { kind: "none" },
  queued: { kind: "none" },
  provisioning: { kind: "none" },
  ready: { kind: "none" },
  running: { kind: "none" },
  waiting_for_approval: { kind: "needs_you", reason: "approval" },
  paused: { kind: "needs_you", reason: "paused" },
  interrupted: { kind: "needs_you", reason: "interrupted" },
  blocked: { kind: "needs_you", reason: "blocked" },
  failed: { kind: "needs_you", reason: "failed" },
  verified: { kind: "finished", state: "verified" },
  completed_with_warnings: { kind: "finished", state: "completed_with_warnings" },
  completed: { kind: "finished", state: "completed" },
  cancelled: { kind: "none" },
};

export function attentionOf(
  waitingForUser: boolean,
  currentRun: { readonly runId: string; readonly state: RunState } | null,
): Attention {
  if (waitingForUser) {
    return { kind: "needs_you", reason: "waiting", runId: currentRun?.runId ?? null };
  }
  if (currentRun === null) {
    return { kind: "none" };
  }
  const run = RUN_CLASS[currentRun.state];
  if (run.kind === "needs_you") {
    return { kind: "needs_you", reason: run.reason, runId: currentRun.runId };
  }
  if (run.kind === "finished") {
    return { kind: "finished", state: run.state, runId: currentRun.runId };
  }
  return { kind: "none" };
}

export function markOf(attention: Attention): AttentionMark {
  return {
    kind: attention.kind,
    runId: attention.kind === "none" ? null : attention.runId,
  };
}

export function sameMark(a: AttentionMark, b: AttentionMark): boolean {
  return a.kind === b.kind && a.runId === b.runId;
}

/**
 * Whether moving from `previous` to `next` is worth telling the user. Moving
 * between two reasons to need the user is not, so a question followed by an
 * idle pause is one notification; a run finishes once. `previous` null is a
 * session with no mark yet, which records its state without notifying.
 */
export function shouldNotify(previous: AttentionMark | null, next: Attention): boolean {
  if (previous === null) {
    return false;
  }
  if (next.kind === "needs_you") {
    return previous.kind !== "needs_you";
  }
  if (next.kind === "finished") {
    return previous.kind !== "finished" || previous.runId !== next.runId;
  }
  return false;
}
