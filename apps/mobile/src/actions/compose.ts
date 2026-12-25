/**
 * What a message from the phone's composer becomes, decided exactly as the
 * web's composer decides it (`apps/web/src/features/session/composer-state.ts`
 * and `outgoingMessage` in its `SessionScreen.tsx`, record 13): a steer while
 * the run works, a message held for the next run while it is busy otherwise,
 * a Continue for a paused or interrupted run whose sandbox has stopped, a new
 * run on the same model once the run ended, and nothing while a paused run's
 * sandbox still runs. The object decides again on arrival.
 *
 * A copy of the web's rules, because those live in the web app; both should
 * move to the client package together.
 */
import {
  canSwitchModel,
  followUpCommand,
  type OutgoingCommand,
  offersAfterThis,
  startRunCommand,
} from "@oncue/client";
import type { ArtifactRef, EffortLevel, GitAllowance, ModelRecord, RunView } from "@oncue/protocol";

export type SubmitIntent = "steer" | "run_next" | "start_next" | "resume" | "wait";

export type RunForIntent = Pick<RunView, "state" | "ending" | "pause" | "interruption">;

/** A paused or interrupted run whose sandbox is gone, on a key that still works; not one OnCue is moving itself. */
export function canContinue(
  run: RunForIntent | null,
  sandboxLive: boolean,
  runModelUsable = true,
): boolean {
  if (run === null || run.ending !== null || sandboxLive || !runModelUsable) {
    return false;
  }
  if (run.state === "interrupted") {
    return run.interruption?.reason !== "sandbox_replaced";
  }
  return run.state === "paused";
}

export function intentFor(
  run: RunForIntent | null,
  sandboxLive: boolean,
  runModelUsable = true,
): SubmitIntent {
  if (run === null || run.ending !== null) {
    return "start_next";
  }
  if (canContinue(run, sandboxLive, runModelUsable)) {
    return "resume";
  }
  if (run.state === "running" || run.state === "waiting_for_approval") {
    return "steer";
  }
  if (run.state === "paused" || run.state === "interrupted") {
    return "wait";
  }
  return "run_next";
}

/** Why nothing can be sent now, for a paused or interrupted run; null when a message can go. */
export function waitReason(
  run: RunForIntent | null,
  sandboxLive: boolean,
  runModelUsable = true,
): "sandbox_running" | "replacing" | null {
  if (intentFor(run, sandboxLive, runModelUsable) !== "wait") {
    return null;
  }
  return run?.state === "interrupted" && run.interruption?.reason === "sandbox_replaced"
    ? "replacing"
    : "sandbox_running";
}

export const INTENT_LABEL: Readonly<Record<SubmitIntent, string>> = {
  steer: "Steers this run",
  run_next: "Runs next",
  start_next: "Starts the next run",
  resume: "Continue",
  wait: "Can't send to this run yet",
};

export function canSubmit(text: string): boolean {
  return text.trim().length > 0;
}

export type MessageInput = {
  readonly run: RunView | null;
  readonly text: string;
  readonly sandboxLive: boolean;
  readonly runModelUsable?: boolean;
  /** The next run's effort; absent keeps the run's own. A steer never carries one. */
  readonly effort?: EffortLevel | null;
  readonly attachments?: readonly ArtifactRef[];
  /** A model the person chose for the next run (record 15); sent only where a change is allowed. */
  readonly nextModel?: ModelRecord | null;
  /** Record 07: the composer's toggle; a message held for the next run carries none. */
  readonly gitAllowance?: GitAllowance | null;
  /** The person chose "After this": a message that would steer waits for the next run. */
  readonly holdForNext?: boolean;
};

/** The command a message becomes, or null when nothing may be sent now. Pure. */
export function messageCommand(input: MessageInput, commandId: string): OutgoingCommand | null {
  const { run, text, sandboxLive } = input;
  if (!canSubmit(text)) {
    return null;
  }
  const runModelUsable = input.runModelUsable ?? true;
  const attachments = input.attachments ?? [];
  const gitAllowance = input.gitAllowance ?? null;
  const nextModel = input.nextModel ?? null;
  if (nextModel !== null && run !== null && canSwitchModel(run)) {
    return startRunCommand({
      commandId,
      text,
      model: nextModel,
      continuesRunId: run.runId,
      attachments,
      gitAllowance,
    });
  }
  const steerOrHold = intentFor(run, sandboxLive, runModelUsable);
  const intent =
    input.holdForNext === true && steerOrHold === "steer" && offersAfterThis(run)
      ? "run_next"
      : steerOrHold;
  if (intent === "wait") {
    return null;
  }
  if (intent === "start_next") {
    // With no run yet there is no model to continue on, so nothing is sent.
    if (run === null || run.model === null) {
      return null;
    }
    return startRunCommand({
      commandId,
      text,
      model: input.effort === undefined ? run.model : { ...run.model, effort: input.effort },
      continuesRunId: run.runId,
      attachments,
      gitAllowance,
    });
  }
  const live = run as RunView;
  return followUpCommand({
    commandId,
    run: live,
    text,
    attachments,
    delivery: intent === "run_next" ? "run_next" : "steer_current_run",
    ...(intent === "run_next" && input.effort !== undefined ? { effort: input.effort } : {}),
    gitAllowance,
  });
}

/** What the "Run checks" button sends (record 14): a checks-only run continuing the last one. */
export const RUN_CHECKS_MESSAGE = "Run the repository's checks.";

/** What Continue sends, as an ordinary follow-up the timeline shows. */
export const CONTINUE_MESSAGE = "Continue from the last checkpoint.";

/** A checks-only `run.start`, offered once the latest run has ended on a model still usable. Pure. */
export function checksCommand(
  run: RunView | null,
  commandId: string,
  runModelUsable = true,
): OutgoingCommand<"run.start"> | null {
  if (run === null || run.model === null || run.outcome === null || !runModelUsable) {
    return null;
  }
  return startRunCommand({
    commandId,
    text: RUN_CHECKS_MESSAGE,
    model: run.model,
    continuesRunId: run.runId,
    checksOnly: true,
  });
}
