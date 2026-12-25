/**
 * The rail's two words on OnCue's own checks (record 14): how they stand on
 * the newest code, and the user's "Require passing checks before a push", a
 * session setting off until turned on. The agent cannot change it; only the
 * switch sends `checks.set`.
 */

import type { CommandOutcome } from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import type { SessionView } from "@oncue/protocol";
import { TONE_DOT_CLASS } from "@/features/status-tone";
import { cn } from "@/lib/utils";
import { type ChecksState, checksStateOf, checksStateText } from "./checks-state";

const STATE_DOT: Record<ChecksState["kind"], string> = {
  none: "bg-faint",
  current: TONE_DOT_CLASS.positive,
  failed: TONE_DOT_CLASS.danger,
  stale: TONE_DOT_CLASS.caution,
  running: `${TONE_DOT_CLASS.caution} motion-safe:animate-pulse`,
};

/** How the checks stand, as one line; a button when the screen can open the Tests view. */
export function RailChecksState({
  view,
  onOpenTests,
}: {
  view: SessionView;
  onOpenTests?: (() => void) | undefined;
}) {
  const state = checksStateOf(view);
  const body = (
    <>
      <span
        className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[state.kind])}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate">{checksStateText(state)}</span>
    </>
  );
  const className =
    "flex min-h-8 w-full min-w-0 items-center gap-2.5 text-left text-[13px] text-text";
  return onOpenTests === undefined ? (
    <p data-testid="rail-checks-state" data-state={state.kind} className={className}>
      {body}
    </p>
  ) : (
    <button
      type="button"
      data-testid="rail-checks-state"
      data-state={state.kind}
      onClick={onOpenTests}
      className={cn(className, "underline-offset-2 hover:underline")}
    >
      {body}
    </button>
  );
}

/** A switch drawn from a checkbox, so it keeps the browser's own keyboard and form behaviour. */
export const SWITCH_CLASS =
  "relative h-[18px] w-8 shrink-0 cursor-pointer appearance-none rounded-full bg-track transition-colors before:absolute before:top-0.5 before:left-0.5 before:size-3.5 before:rounded-full before:bg-muted-foreground before:shadow-sm before:transition-transform checked:bg-text checked:before:translate-x-3.5 checked:before:bg-canvas focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:cursor-default disabled:opacity-60";

/** The session's "Require passing checks before a push" switch. */
export function ChecksBeforePushSwitch({
  view,
  onSetChecksBeforePublish,
}: {
  view: SessionView;
  /** Sends `checks.set`; absent where no command can be sent, so the switch is read-only. */
  onSetChecksBeforePublish?: ((beforePublish: boolean) => Promise<CommandOutcome>) | undefined;
}) {
  const on = view.checksBeforePublish;
  const action = useCommandAction(on ? "on" : "off");
  return (
    <div>
      <label className="flex min-h-8 items-center justify-between gap-3 text-[13px] text-text">
        Require passing checks before a push
        <input
          type="checkbox"
          role="switch"
          data-testid="rail-checks-before-publish"
          checked={on}
          aria-checked={on}
          disabled={onSetChecksBeforePublish === undefined || action.busy}
          onChange={() => {
            if (onSetChecksBeforePublish !== undefined) {
              void action.run(() => onSetChecksBeforePublish(!on));
            }
          }}
          className={SWITCH_CLASS}
        />
      </label>
      {action.problem === null ? null : (
        <p role="status" data-testid="rail-checks-problem" className="text-[12px] text-danger">
          {action.problem}
        </p>
      )}
    </div>
  );
}
