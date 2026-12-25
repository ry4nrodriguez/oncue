/**
 * The words for a turn at work, as the web's fold line has them (record 13):
 * how long it has worked, and the step in hand (the call running now, else
 * the sandbox on its way up, else the newest setup step before the agent
 * begins, else what the run waits on, else that the agent is writing or
 * thinking). A copy of `WorkedFold.tsx`'s rules, which live in
 * the web app. Pure.
 */
import {
  currentSandboxAction,
  sandboxInTransition,
  type TurnUnit,
  toolLine,
  type WorkUnit,
} from "@oncue/client";
import type { RunView, SessionView, ToolView } from "@oncue/protocol";

const WAITING_WORDS: Partial<Record<RunView["state"], string>> = {
  waiting_for_approval: "Waiting for your approval",
  paused: "Paused",
  interrupted: "Interrupted",
};

/** A run that has not started its agent yet. */
const PRE_RUN: ReadonlySet<RunView["state"]> = new Set([
  "created",
  "queued",
  "provisioning",
  "ready",
]);

/** The turn's newest sandbox step the fold shows, in its own words. */
function latestSetupStep(unit: WorkUnit): string | null {
  for (let at = unit.sandbox.length - 1; at >= 0; at -= 1) {
    const steps = (unit.sandbox[at]?.steps ?? []).filter((step) => step.housekeeping !== true);
    const last = steps.at(-1);
    if (last !== undefined) {
      return last.label;
    }
  }
  return null;
}

function toolsOfUnit(view: SessionView, unit: WorkUnit): readonly ToolView[] {
  const tools: ToolView[] = [];
  for (const entry of unit.entries) {
    const items = entry.kind === "activity" ? entry.items : [entry.item];
    for (const item of items) {
      if (item.kind === "tool") {
        const tool = view.tools.get(item.toolCallId);
        if (tool !== undefined) {
          tools.push(tool);
        }
      }
    }
  }
  return tools;
}

/** Whether a call in the turn ran and broke, which opens the fold once (`rows.tsx`). */
export function turnBroke(
  view: SessionView,
  unit: WorkUnit,
  breaks: (tool: ToolView) => boolean,
): boolean {
  return toolsOfUnit(view, unit).some(breaks);
}

export function currentStep(view: SessionView, unit: WorkUnit): string {
  const running = toolsOfUnit(view, unit).findLast(
    (tool) => tool.result === null && tool.failure === null,
  );
  if (running !== undefined) {
    return toolLine(running);
  }
  const sandbox = currentSandboxAction(view);
  if (sandbox !== undefined && sandboxInTransition(sandbox)) {
    return sandbox.label;
  }
  const run = unit.runId === null ? undefined : view.runs.get(unit.runId);
  // Before the agent has begun, the newest setup step says what is happening, not "Thinking".
  if (run === undefined || PRE_RUN.has(run.state)) {
    const setup = latestSetupStep(unit);
    if (setup !== null) {
      return setup;
    }
  }
  const waiting = run === undefined ? undefined : WAITING_WORDS[run.state];
  if (waiting !== undefined) {
    return waiting;
  }
  return unit.answering ? "Writing" : "Thinking";
}

/** How long the turn took, or has taken so far; null when nothing says when it began. */
export function workedMs(view: SessionView, unit: WorkUnit, now: number): number | null {
  const run = unit.runId === null ? undefined : view.runs.get(unit.runId);
  const start = Date.parse(unit.since ?? run?.queuedAt ?? "");
  if (Number.isNaN(start)) {
    return null;
  }
  // A later message ends the turn even while its run goes on.
  const ends = [run?.endedAt, unit.until]
    .map((at) => (at == null ? Number.NaN : Date.parse(at)))
    .filter((at) => !Number.isNaN(at));
  const end = ends.length > 0 ? Math.min(...ends) : unit.live ? now : null;
  return end === null ? null : Math.max(0, end - start);
}

/** The newest turn still at work, whose step the end of the timeline names. */
export function liveTurn(units: readonly TurnUnit[]): WorkUnit | null {
  for (let at = units.length - 1; at >= 0; at -= 1) {
    const unit = units[at];
    if (unit?.kind === "work") {
      return unit.live ? unit : null;
    }
  }
  return null;
}

/**
 * When each turn's answer was settled, for the stamp under it: the end of
 * the run of the work fold before it. Keyed by the copy unit's key.
 */
export function stampsOf(
  view: SessionView,
  units: readonly TurnUnit[],
): ReadonlyMap<string, string> {
  const stamps = new Map<string, string>();
  let lastRun: string | null = null;
  for (const unit of units) {
    if (unit.kind === "work") {
      lastRun = unit.runId;
    } else if (unit.kind === "copy" && lastRun !== null) {
      const ended = view.runs.get(lastRun as never)?.endedAt ?? null;
      if (ended !== null) {
        stamps.set(unit.key, ended);
      }
    }
  }
  return stamps;
}
