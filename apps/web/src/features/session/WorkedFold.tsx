/**
 * The one line that stands for everything done for a message: "Working for
 * 12s · npm test" while the run is at work, "Worked for 48s" once it is over.
 * Closed, it still names the step in hand; open, it lists each step in order.
 * See `timeline-turns.ts` for what a turn's fold holds.
 */

import type { WorkUnit } from "@oncue/client";
import {
  currentSandboxAction,
  formatWholeElapsed,
  sandboxInTransition,
  toolLine,
} from "@oncue/client";
import type { RunView, SessionView, ToolView } from "@oncue/protocol";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { Collapsible, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useNow } from "@/features/session/use-now";
import { cn } from "@/lib/utils";
import { toolsOf } from "./ActivityGroup";

/** What a run that is not computing is waiting on, in the fold's words. */
const WAITING_WORDS: Partial<Record<RunView["state"], string>> = {
  waiting_for_approval: "Waiting for your approval",
  paused: "Paused",
  interrupted: "Interrupted",
};

/** A call that has neither finished nor failed. */
function unfinished(tool: ToolView): boolean {
  return tool.result === null && tool.failure === null;
}

/**
 * The step in hand, for the line of a turn still at work: the call running
 * now, else the sandbox on its way up, else what the run waits on, else that
 * the agent is writing or thinking.
 */
export function currentStep(view: SessionView, unit: WorkUnit): string {
  const tools = unit.entries.flatMap((entry) =>
    entry.kind === "activity" ? toolsOf(view, entry.items) : [],
  );
  const running = tools.findLast(unfinished);
  if (running !== undefined) {
    return toolLine(running);
  }
  const sandbox = currentSandboxAction(view);
  if (sandboxInTransition(sandbox) && sandbox !== undefined) {
    return sandbox.label;
  }
  const run = unit.runId === null ? undefined : view.runs.get(unit.runId);
  const waiting = run === undefined ? undefined : WAITING_WORDS[run.state];
  if (waiting !== undefined) {
    return waiting;
  }
  return unit.answering ? "Writing" : "Thinking";
}

/** How long the turn took, or has taken so far; `null` when nothing says when it began. */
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

export function WorkedFold({
  view,
  unit,
  aside,
  children,
}: {
  readonly view: SessionView;
  readonly unit: WorkUnit;
  /** Stands on the fold's line, right after it. */
  readonly aside?: ReactNode | undefined;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // The rows are a plain element rather than the collapsible's panel, so the
  // trigger names them itself: the panel's own id would point at nothing.
  const rowsId = useId();
  const now = useNow(unit.live);
  const elapsed = workedMs(view, unit, now);
  const verb = unit.live ? "Working" : "Worked";
  const label = elapsed === null ? verb : `${verb} for ${formatWholeElapsed(elapsed)}`;
  const current = unit.live ? currentStep(view, unit) : null;
  // The rows stay mounted either way, so a row inside is still found by its key.
  const rows = (
    <div
      id={rowsId}
      hidden={!open || unit.empty}
      className="mt-0.5 mb-2 ml-2 border-border-soft border-l pl-3"
      data-testid="worked-rows"
    >
      {children}
    </div>
  );
  if (unit.empty) {
    // A turn that only answers has nothing to open. It gets a plain line while
    // the reader waits for the first words, and none once they arrive or the run ends.
    const waiting = unit.live && !unit.answering;
    const shown = waiting || (aside !== undefined && aside !== null);
    return (
      <div data-testid="row-worked" data-open="false" data-live={unit.live ? "true" : "false"}>
        {shown ? (
          <div className="flex items-center gap-2" data-testid="worked-line">
            <span
              role="status"
              className="shimmer min-w-0 truncate py-1.5 pr-2 pl-1 text-[13px] text-text"
            >
              <span data-testid="worked-label">{label}</span>
              {current === null ? null : <span data-testid="worked-current"> · {current}</span>}
            </span>
            {aside}
          </div>
        ) : null}
        {rows}
      </div>
    );
  }
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="w-full"
      data-testid="row-worked"
      data-open={open ? "true" : "false"}
      data-live={unit.live ? "true" : "false"}
    >
      <div className="flex items-center gap-2" data-testid="worked-line">
        <CollapsibleTrigger
          data-testid="worked-trigger"
          aria-controls={rowsId}
          aria-label={current === null ? label : `${label}, ${current}`}
          className="group flex min-w-0 items-center gap-1.5 rounded-md py-1.5 pr-2 pl-1 text-left text-[13px] text-muted-foreground hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
        >
          {/* One span, so the shimmer sweeps across the time and the step together. */}
          <span className={cn("min-w-0 truncate", unit.live ? "shimmer text-text" : "")}>
            <span data-testid="worked-label">{label}</span>
            {current === null ? null : <span data-testid="worked-current"> · {current}</span>}
          </span>
          <ChevronDown
            className="size-3 shrink-0 text-faint transition-transform group-data-[panel-open]:rotate-180"
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        {aside}
      </div>
      {rows}
    </Collapsible>
  );
}
