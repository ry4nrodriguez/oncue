/**
 * The commands the session screen sends, each built from typed inputs. The
 * app mints its own ids as plain strings; this is the one place they are
 * given the protocol's id brands, which the session object validates again.
 */
import type {
  ArtifactRef,
  CommandId,
  CommandPayloadOf,
  EffortLevel,
  GitAllowance,
  ModelRecord,
  ReviewItemId,
  RunId,
  RunView,
} from "@oncue/protocol";
import type { OutgoingCommand } from "./commands";

type MessageId = CommandPayloadOf<"run.start">["instruction"]["messageId"];
type ApprovalId = CommandPayloadOf<"approval.resolve">["approvalId"];
export type PolicyPayload = CommandPayloadOf<"policy.set">;
type ProposalId = Extract<PolicyPayload, { readonly action: "decline" }>["proposalId"];

export function asCommandId(id: string): CommandId {
  return id as CommandId;
}

function asMessageId(id: string): MessageId {
  return id as MessageId;
}

export function asProposalId(id: string): ProposalId {
  return id as ProposalId;
}

/** A new run, continuing `continuesRunId`'s conversation. The message id is the command id. */
export function startRunCommand(input: {
  readonly commandId: string;
  readonly text: string;
  readonly model: ModelRecord;
  readonly continuesRunId: RunId | null;
  readonly attachments?: readonly ArtifactRef[];
  readonly skipRequiredChecks?: boolean;
  readonly checksOnly?: boolean;
  /** Record 07: what the composer's toggle lets the agent do itself in this run. */
  readonly gitAllowance?: GitAllowance | null;
}): OutgoingCommand<"run.start"> {
  return {
    type: "run.start",
    commandId: asCommandId(input.commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {
      instruction: {
        messageId: asMessageId(input.commandId),
        text: input.text,
        attachments: [...(input.attachments ?? [])],
      },
      model: input.model,
      continuesRunId: input.continuesRunId,
      // Absent rather than false when not asked for, so the command omits the field.
      ...(input.skipRequiredChecks === true ? { skipRequiredChecks: true } : {}),
      ...(input.checksOnly === true ? { checksOnly: true } : {}),
      ...(input.gitAllowance === undefined || input.gitAllowance === null
        ? {}
        : { gitAllowance: input.gitAllowance }),
    },
  };
}

/** A message into a run that has not ended: a steer, or held for the next run. */
export function followUpCommand(input: {
  readonly commandId: string;
  readonly run: Pick<RunView, "runId" | "state">;
  readonly text: string;
  readonly delivery: "steer_current_run" | "run_next";
  readonly attachments?: readonly ArtifactRef[];
  readonly skipRequiredChecks?: boolean;
  /** Only a held message may change the next run's effort. */
  readonly effort?: EffortLevel | null;
  /** Record 07: only a steer carries the toggle, for the run it steers. */
  readonly gitAllowance?: GitAllowance | null;
}): OutgoingCommand<"run.follow_up"> {
  return {
    type: "run.follow_up",
    commandId: asCommandId(input.commandId),
    runId: input.run.runId,
    expected: { scope: "run", state: input.run.state },
    payload: {
      messageId: asMessageId(input.commandId),
      text: input.text,
      attachments: [...(input.attachments ?? [])],
      delivery: input.delivery,
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.skipRequiredChecks === true ? { skipRequiredChecks: true } : {}),
      ...(input.delivery === "steer_current_run" &&
      input.gitAllowance !== undefined &&
      input.gitAllowance !== null
        ? { gitAllowance: input.gitAllowance }
        : {}),
    },
  };
}

/** Ends the run as cancelled and keeps the sandbox (record 10). */
export function cancelRunCommand(
  run: Pick<RunView, "runId" | "state">,
  commandId: string,
): OutgoingCommand<"run.cancel"> {
  return {
    type: "run.cancel",
    commandId: asCommandId(commandId),
    runId: run.runId,
    expected: { scope: "run", state: run.state },
    payload: { reason: null, checkpointFirst: false },
  };
}

/**
 * The spending card's "Continue": the object adds its own fixed amount to the
 * session's limit and resumes the run, so the command carries no amount.
 */
export function spendRaiseCommand(runId: RunId, commandId: string): OutgoingCommand<"spend.raise"> {
  return {
    type: "spend.raise",
    commandId: asCommandId(commandId),
    runId,
    expected: { scope: "run", state: "paused" },
    payload: {},
  };
}

/** Only the approval id and decision: who decided and when are the control plane's to record. */
export function approvalCommand(
  runId: RunId,
  commandId: string,
  answer: { readonly approvalId: string; readonly decision: "approved" | "rejected" },
): OutgoingCommand<"approval.resolve"> {
  return {
    type: "approval.resolve",
    commandId: asCommandId(commandId),
    runId,
    expected: { scope: "run", state: "waiting_for_approval" },
    payload: { approvalId: answer.approvalId as ApprovalId, decision: answer.decision },
  };
}

/** Record 14: the user's "Run checks before pushing", a session setting. */
export function checksSetCommand(
  commandId: string,
  beforePublish: boolean,
): OutgoingCommand<"checks.set"> {
  return {
    type: "checks.set",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: { beforePublish },
  };
}

export function policyCommand(
  commandId: string,
  payload: PolicyPayload,
): OutgoingCommand<"policy.set"> {
  return {
    type: "policy.set",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload,
  };
}

/**
 * Record 07: the Push button; `pushAnyway` after the object said the checks
 * failed or are held, `openPullRequest` for a Yes to the agent's offer of both.
 */
export function pushCommand(
  commandId: string,
  pushAnyway = false,
  openPullRequest = false,
): OutgoingCommand<"git.push"> {
  return {
    type: "git.push",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {
      ...(pushAnyway ? { pushAnyway: true } : {}),
      ...(openPullRequest ? { openPullRequest: true } : {}),
    },
  };
}

/** Record 07: the Update from base button. */
export function updateFromBaseCommand(commandId: string): OutgoingCommand<"git.update_from_base"> {
  return {
    type: "git.update_from_base",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

/** Records 07 and 14: the Refresh beside GitHub's CI; the object bounds how often it reads. */
export function feedbackRefreshCommand(commandId: string): OutgoingCommand<"feedback.refresh"> {
  return {
    type: "feedback.refresh",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

/** Record 14: Fix CI for the failed checks GitHub reported at `headSha`. */
export function fixCiCommand(
  commandId: string,
  headSha: string,
  allowPush: boolean,
): OutgoingCommand<"ci.fix"> {
  return {
    type: "ci.fix",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: { headSha, ...(allowPush ? { allowPush: true } : {}) },
  };
}

/** Record 16: Address feedback for the chosen review items. */
export function addressFeedbackCommand(
  commandId: string,
  reviewItemIds: readonly string[],
  allowPush: boolean,
): OutgoingCommand<"review.address"> {
  return {
    type: "review.address",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {
      reviewItemIds: reviewItemIds as ReviewItemId[],
      ...(allowPush ? { allowPush: true } : {}),
    },
  };
}

/** Record 16: Dismiss on one review item. */
export function dismissReviewCommand(
  commandId: string,
  reviewItemId: string,
): OutgoingCommand<"review.dismiss"> {
  return {
    type: "review.dismiss",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: { reviewItemId: reviewItemId as ReviewItemId },
  };
}

/** Record 07: the Delete branch button after the pull request is merged or closed. */
export function cleanupCommand(commandId: string): OutgoingCommand<"git.cleanup"> {
  return {
    type: "git.cleanup",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

/**
 * The message the "Have the agent fix it" button sends after OnCue's checks
 * failed (record 14). The results themselves reach the agent from the bridge,
 * with the prompt this message becomes.
 */
export const FIX_CHECKS_MESSAGE =
  "OnCue's checks failed. Fix what they found, then run the checks again.";

/** Record 07: the message "Ask the agent to resolve" sends after an update left conflicts. */
export function resolveConflictsMessage(files: readonly string[]): string {
  return `Resolve the merge conflicts the update from base left in ${files.join(", ")}: keep what each side meant, remove the conflict markers, and commit the result.`;
}

/** Record 07: the Create PR button. */
export function openPullRequestCommand(commandId: string): OutgoingCommand<"pull_request.open"> {
  return {
    type: "pull_request.open",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

/** Records 02 and 13: a shell in the running sandbox, at the panel's size. */
export function terminalOpenCommand(
  commandId: string,
  size: { readonly rows: number; readonly cols: number },
): OutgoingCommand<"terminal.open"> {
  return {
    type: "terminal.open",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: { rows: size.rows, cols: size.cols },
  };
}

/** Ends the terminal; an archived session may still close one it left open. */
export function terminalCloseCommand(
  commandId: string,
  terminalId: string,
  archived: boolean,
): OutgoingCommand<"terminal.close"> {
  return {
    type: "terminal.close",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: archived ? "archived" : "active" },
    payload: { terminalId: terminalId as CommandPayloadOf<"terminal.close">["terminalId"] },
  };
}

/** Record 08: start the repository's app in the current sandbox; the Preview tab sends it. */
export function appStartCommand(commandId: string): OutgoingCommand<"app.start"> {
  return {
    type: "app.start",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

/** Record 08: stop the repository's app. */
export function appStopCommand(commandId: string): OutgoingCommand<"app.stop"> {
  return {
    type: "app.stop",
    commandId: asCommandId(commandId),
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}
