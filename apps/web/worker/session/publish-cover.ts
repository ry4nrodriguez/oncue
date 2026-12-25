// Which run's checks cover the code a publish would push (record 14). The
// walk goes back from the publishing run, newest first, and the first run that
// says something about the code decides:
//
// - A Done run that changed nothing (no `changes`) says nothing; look further back.
// - A Done run that changed files, or could not be measured, is newer code
//   than any checks: `unchecked`.
// - A Done claim on a checks-only run is not believed (a checks run always
//   verifies): `held`, so a sandbox cannot loop the object through checks runs.
// - `verified` and `completed_with_warnings` cover the code with that run's records.
// - A checks-only run that failed found a new failure: `failed`.
// - A cancelled change is `unchecked`; cancelled checks are `held`, so stopped
//   checks are not started again.
// - Anything else (another failure, blocked, still open) is `held`.
//
// Only `MAX_COVER_RUNS` runs are read; a longer walk with no answer is `unchecked`.

export interface RunForCover {
  readonly id: string;
  readonly outcome: string | null;
  readonly trigger: string;
  /** `run_result_fact.changes`: "files" or "unmeasured" when a Done run changed code; null otherwise. */
  readonly changes?: string | null;
}

export type CoverDecision =
  | {
      readonly kind: "covered";
      readonly runId: string;
      readonly outcome: "verified" | "completed_with_warnings";
    }
  | { readonly kind: "failed"; readonly runId: string }
  | { readonly kind: "unchecked" }
  | { readonly kind: "held" };

/** How far back the walk reads (`readRunsForCover`). Past it, the code counts as unchecked. */
export const MAX_COVER_RUNS = 50;

/** `runs` newest first, starting with the run that asked for the publish. */
export function coverFor(runs: readonly RunForCover[]): CoverDecision {
  for (const run of runs) {
    const checksRun = run.trigger === "checks_requested";
    switch (run.outcome) {
      case "completed":
        if (checksRun) {
          return { kind: "held" };
        }
        if (run.changes !== undefined && run.changes !== null) {
          return { kind: "unchecked" };
        }
        continue;
      case "verified":
      case "completed_with_warnings":
        return { kind: "covered", runId: run.id, outcome: run.outcome };
      case "failed":
        return checksRun ? { kind: "failed", runId: run.id } : { kind: "held" };
      case "cancelled":
        return checksRun ? { kind: "held" } : { kind: "unchecked" };
      default:
        return { kind: "held" };
    }
  }
  return { kind: "unchecked" };
}

/** The instruction text of a checks-only run started before a publish. */
export const CHECKS_BEFORE_PUBLISH_TEXT = "Check the code before pushing it.";
