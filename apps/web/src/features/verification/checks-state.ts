/**
 * Record 14: how OnCue's own checks stand on the newest code, in words. Only
 * OnCue's runner counts here; what the agent ran in its own shell is its tool
 * calls, in the conversation.
 */
import type { RunView, SessionView } from "@oncue/protocol";

/** How OnCue's checks stand on the newest code, read the way the publish cover reads it. */
export type ChecksState =
  | { readonly kind: "none" }
  | { readonly kind: "current"; readonly outcome: "verified" | "completed_with_warnings" }
  | { readonly kind: "failed" }
  | { readonly kind: "stale" }
  | { readonly kind: "running" };

/** Runs newest first. A Done run that changed nothing says nothing about the code. */
export function checksStateOf(view: SessionView): ChecksState {
  const runs: RunView[] = [...view.runs.values()].reverse();
  let changedSince = false;
  for (const run of runs) {
    const checksRun = run.trigger === "checks_requested";
    if (run.outcome === null) {
      if (checksRun) {
        return { kind: "running" };
      }
      continue;
    }
    if (run.outcome === "completed") {
      if (!checksRun && run.ending?.outcome === "completed" && run.ending.changes !== undefined) {
        changedSince = true;
      }
      continue;
    }
    if (run.outcome === "verified" || run.outcome === "completed_with_warnings") {
      return changedSince ? { kind: "stale" } : { kind: "current", outcome: run.outcome };
    }
    if (run.outcome === "failed" && checksRun) {
      return changedSince ? { kind: "stale" } : { kind: "failed" };
    }
  }
  return { kind: "none" };
}

export const CHECKS_STATE_WORDS: Record<ChecksState["kind"], string> = {
  none: "Not run yet in this session",
  current: "Passed on the latest change",
  failed: "Failed on the latest change",
  stale: "Out of date: the code changed since they ran",
  running: "Running now",
};

/** The state as one line: a pass with warnings says so. */
export function checksStateText(state: ChecksState): string {
  return state.kind === "current" && state.outcome === "completed_with_warnings"
    ? "Passed with warnings on the latest change"
    : CHECKS_STATE_WORDS[state.kind];
}
