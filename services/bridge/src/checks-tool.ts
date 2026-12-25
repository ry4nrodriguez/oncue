/**
 * The agent's `run_checks` tool (record 14): one pass over the repository's
 * declared checks, worded for the model. A harness may give a tool call well
 * under a minute, so a call waits a short while and then answers that the pass
 * is still running; the next call waits on the same pass, and a new pass starts
 * only once the last one's results were read.
 */
import type { ToolText } from "./tool-server";
import type { PlannedCheck } from "./verify";

/** How one check ended, as the supervisor's runner reported it. */
export type ChecksToolRun =
  | { readonly kind: "could_not_run" }
  | {
      readonly kind: "exited";
      readonly exitCode: number | null;
      readonly timedOut: boolean;
      readonly durationMs: number;
      /** The end of the check's output, already redacted. */
      readonly tail: string;
    };

export interface ChecksToolDeps {
  /** The repository's declared checks, in run order; empty when it declares none. */
  readonly plan: () => readonly PlannedCheck[];
  readonly runOne: (check: PlannedCheck) => Promise<ChecksToolRun>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly nowMs: () => number;
  /** How long one call waits before it answers "still running". */
  readonly waitMs: number;
  /** The per-check time limit, for the sentence that says a check ran out of it. */
  readonly checkTimeoutMs: number;
}

export const NO_CHECKS_DECLARED =
  "This repository declares no checks: no test, typecheck, lint or build command in .oncue/project.yaml or package.json. Nothing was run.";

interface Pass {
  readonly startedAtMs: number;
  current: string | null;
  result: string | null;
  done: Promise<void>;
}

/** Runs each check in turn and words the results; never rejects. */
async function runPass(
  checks: readonly PlannedCheck[],
  pass: Pass,
  deps: ChecksToolDeps,
): Promise<string> {
  const lines: string[] = ["OnCue ran the repository's checks on the code as it is now."];
  const outputs: string[] = [];
  let failed = 0;
  for (const check of checks) {
    pass.current = check.name;
    const label = `${check.name} (${check.classification})`;
    let ran: ChecksToolRun;
    try {
      ran = await deps.runOne(check);
    } catch {
      ran = { kind: "could_not_run" };
    }
    if (ran.kind === "could_not_run") {
      failed += 1;
      lines.push(`${label}: could not be run`);
      continue;
    }
    const seconds = (ran.durationMs / 1000).toFixed(1);
    if (ran.exitCode === 0 && !ran.timedOut) {
      lines.push(`${label}: passed in ${seconds}s`);
      continue;
    }
    failed += 1;
    lines.push(
      ran.timedOut
        ? `${label}: did not finish within ${Math.round(deps.checkTimeoutMs / 60_000)} minutes`
        : `${label}: failed with exit code ${ran.exitCode ?? "unknown"} in ${seconds}s`,
    );
    if (ran.tail.trim() !== "") {
      outputs.push(`--- ${check.name}: ${check.command} (the end of its output) ---\n${ran.tail}`);
    }
  }
  lines.push(
    failed === 0
      ? "Every check passed."
      : `${failed} of ${checks.length} did not pass. Fix what they found, then run the checks again.`,
  );
  return [...lines, ...outputs].join("\n");
}

export function createChecksTool(deps: ChecksToolDeps): { call(): Promise<ToolText> } {
  let pass: Pass | null = null;
  return {
    async call() {
      if (pass === null) {
        const checks = deps.plan();
        if (checks.length === 0) {
          return { text: NO_CHECKS_DECLARED, isError: false };
        }
        // The pass exists before its work starts, since the work writes to it.
        const started: Pass = {
          startedAtMs: deps.nowMs(),
          current: null,
          result: null,
          done: Promise.resolve(),
        };
        started.done = runPass(checks, started, deps).then((text) => {
          started.result = text;
        });
        pass = started;
      }
      const waited = pass;
      await Promise.race([waited.done, deps.sleep(deps.waitMs)]);
      if (waited.result === null) {
        const seconds = Math.round((deps.nowMs() - waited.startedAtMs) / 1000);
        return {
          text: `Still running${waited.current === null ? "" : ` ${waited.current}`} after ${seconds}s. Call run_checks again to keep waiting for this same run.`,
          isError: false,
        };
      }
      pass = null;
      return { text: waited.result, isError: false };
    },
  };
}
