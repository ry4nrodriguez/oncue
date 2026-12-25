/**
 * Every command the phone's session screen sends, as an action: a key and a
 * builder. The key names everything the command's payload depends on, so a
 * retry under the same key is the same command, and two different answers
 * (allow and deny, say) never share an id. Builders return null when the
 * view says the command cannot apply, and nothing is then sent. Each mirrors
 * what the web's session screen sends for the same button (record 13).
 */
import {
  type AgentLevel,
  addressFeedbackCommand,
  agentLevelOf,
  approvalCommand,
  approvalModeCommand,
  appStartCommand,
  appStopCommand,
  asProposalId,
  cancelRunCommand,
  cardScopes,
  checksSetCommand,
  cleanupCommand,
  dismissReviewCommand,
  feedbackRefreshCommand,
  fixCiCommand,
  isPermissionCategory as isPermissionKind,
  type OutgoingCommand,
  openPermissionApproval,
  openPullRequestCommand,
  type PolicyPayload,
  permissionAnswerCommand,
  policyCommand,
  policyForLevel,
  pushCommand,
  type SessionPolicy,
  spendRaiseCommand,
  updateFromBaseCommand,
} from "@oncue/client";
import type {
  AgentId,
  ApprovalMode,
  ApprovalScope,
  ApprovalView,
  AskedQuestion,
  CommandId,
  PermissionCategory,
  QuestionId,
  QuestionView,
  RunView,
  SessionView,
} from "@oncue/protocol";
import { checksCommand, type MessageInput, messageCommand } from "./compose";

export type SessionAction = {
  readonly key: string;
  readonly build: (commandId: string) => OutgoingCommand | null;
};

/** The composer's message. One at a time: its key holds until the object answers. */
export function messageAction(input: MessageInput): SessionAction {
  return { key: "message", build: (commandId) => messageCommand(input, commandId) };
}

/** The spending card's Continue: the object adds its fixed amount and resumes the run. */
export function spendRaiseAction(runId: RunView["runId"]): SessionAction {
  return { key: `spend:${runId}`, build: (commandId) => spendRaiseCommand(runId, commandId) };
}

/** Stops the run as cancelled and keeps the sandbox (record 10). */
export function cancelAction(run: Pick<RunView, "runId" | "state">): SessionAction {
  return { key: `cancel:${run.runId}`, build: (commandId) => cancelRunCommand(run, commandId) };
}

/** The shared rule's test, under the name the phone's screens use. */
export function isPermissionCategory(value: string): value is PermissionCategory {
  return isPermissionKind(value);
}

/** The allows a permission card offers (record 09), from the shared rule. */
export function scopesFor(category: PermissionCategory): readonly ApprovalScope[] {
  return cardScopes(category);
}

/**
 * The answer to the agent's own permission ask: allow with a scope, or deny.
 * It covers the card's own category only, and never changes the mode; the
 * rule and the command are the web's (`permissionAnswerCommand`).
 */
export function permissionAction(
  run: Pick<RunView, "runId">,
  approval: Pick<ApprovalView, "approvalId" | "category">,
  decision: "approved" | "rejected",
  scope?: ApprovalScope,
): SessionAction {
  const key = `permission:${approval.approvalId}:${decision}:${scope ?? ""}`;
  return {
    key,
    build: (commandId) => permissionAnswerCommand(run, approval, decision, scope, commandId),
  };
}

/** Any other approval card (a push the policy holds, a secret the launch needs): yes or no. */
export function approvalAction(
  runId: RunView["runId"],
  approvalId: string,
  decision: "approved" | "rejected",
): SessionAction {
  return {
    key: `approval:${approvalId}:${decision}`,
    build: (commandId) => approvalCommand(runId, commandId, { approvalId, decision }),
  };
}

/** The session's half of the approvals picker; the workspace's half is `setApprovalDefault`. */
export function approvalModeAction(mode: ApprovalMode): SessionAction {
  return {
    key: `approval-mode:${mode}`,
    build: (commandId) => approvalModeCommand(mode, commandId),
  };
}

/** What the person did with one of the agent's questions: chosen labels, and any typed answer. */
export type QuestionPick = {
  readonly chosen: readonly string[];
  readonly typed?: string;
};

/**
 * One question's answer as the web's card makes it: the chosen labels in the
 * question's own order, then the typed text where the question allows one. A
 * typed answer to a single choice replaces the choice. A label the question
 * does not offer is dropped. An empty pick skips the question. Pure.
 */
export function answerOf(question: AskedQuestion, pick: QuestionPick): string[] {
  const chosen = question.options
    .map((option) => option.label)
    .filter((label) => pick.chosen.includes(label));
  const typed = question.allowOther ? (pick.typed ?? "").trim() : "";
  if (!question.multiple && typed !== "") {
    return [typed];
  }
  const kept = question.multiple ? chosen : chosen.slice(0, 1);
  return typed === "" ? kept : [...kept, typed];
}

/** The run state the object checks an answer against: the question's own run, as it stands. */
function questionRun(view: SessionView, question: QuestionView) {
  return view.runs.get(question.runId) ?? null;
}

/** Answers every question of an open card; one pick per question, in order (empty skips one). */
export function questionAnswerAction(
  view: SessionView,
  question: QuestionView,
  picks: readonly QuestionPick[],
): SessionAction {
  const answers = question.questions.map((asked, at) =>
    answerOf(asked, picks[at] ?? { chosen: [] }),
  );
  return {
    key: `question:${question.questionId}:${JSON.stringify(answers)}`,
    build: (commandId) => {
      const run = questionRun(view, question);
      if (run === null || question.state !== "open") {
        return null;
      }
      return {
        type: "question.resolve",
        commandId: commandId as CommandId,
        runId: question.runId,
        expected: { scope: "run", state: run.state },
        payload: {
          action: "answer",
          questionId: question.questionId as QuestionId,
          answers,
        },
      } as OutgoingCommand<"question.resolve">;
    },
  };
}

/** Closes the card without answering; the agent goes on without one. */
export function questionDismissAction(view: SessionView, question: QuestionView): SessionAction {
  return {
    key: `question:${question.questionId}:dismiss`,
    build: (commandId) => {
      const run = questionRun(view, question);
      if (run === null || question.state !== "open") {
        return null;
      }
      return {
        type: "question.resolve",
        commandId: commandId as CommandId,
        runId: question.runId,
        expected: { scope: "run", state: run.state },
        payload: { action: "dismiss", questionId: question.questionId as QuestionId },
      } as OutgoingCommand<"question.resolve">;
    },
  };
}

/**
 * Record 07: the person's Push. `pushAnyway` after the object said the checks
 * failed; `openPullRequest` for a Yes to the agent's offer of both.
 */
export function pushAction(
  options: { readonly pushAnyway?: boolean; readonly openPullRequest?: boolean } = {},
): SessionAction {
  const anyway = options.pushAnyway === true;
  const withPullRequest = options.openPullRequest === true;
  return {
    key: `git:push:${anyway ? "anyway" : "plain"}${withPullRequest ? ":pr" : ""}`,
    build: (commandId) => pushCommand(commandId, anyway, withPullRequest),
  };
}

/** Record 07: Create PR, a draft pull request for the pushed branch. */
export function openPullRequestAction(): SessionAction {
  return { key: "git:pull_request", build: (commandId) => openPullRequestCommand(commandId) };
}

export function updateFromBaseAction(): SessionAction {
  return { key: "git:update", build: (commandId) => updateFromBaseCommand(commandId) };
}

/** Deletes the branch once its pull request is merged or closed. */
export function cleanupAction(): SessionAction {
  return { key: "git:cleanup", build: (commandId) => cleanupCommand(commandId) };
}

/**
 * Record 07: how far the agent may go with its work by itself (ask first, do
 * it itself, or only me), written as the session's Git policy at the version
 * the screen showed, so a stale choice changes nothing.
 */
export function agentLevelAction(policy: SessionPolicy, level: AgentLevel): SessionAction {
  const change = policyForLevel(level, policy);
  const payload: PolicyPayload = {
    action: "set",
    policyVersion: policy.version,
    commit: change.commit,
    push: change.push,
    pullRequest: change.pullRequest,
    agentPush: change.agentPush,
  };
  return {
    key: `policy:set:${JSON.stringify(payload)}`,
    // Choosing the level already in force sends nothing.
    build: (commandId) =>
      policy.push !== "never" && agentLevelOf(policy) === level
        ? null
        : policyCommand(commandId, payload),
  };
}

/** The agent's proposal to change the policy: confirm at the version shown, or decline. */
export function policyProposalAction(
  answer:
    | { readonly action: "confirm"; readonly proposalId: string; readonly policyVersion: number }
    | { readonly action: "decline"; readonly proposalId: string },
): SessionAction {
  if (answer.action === "decline") {
    return {
      key: `policy:decline:${answer.proposalId}`,
      build: (commandId) =>
        policyCommand(commandId, {
          action: "decline",
          proposalId: asProposalId(answer.proposalId),
        }),
    };
  }
  return {
    key: `policy:confirm:${answer.proposalId}:${answer.policyVersion}`,
    build: (commandId) =>
      policyCommand(commandId, {
        action: "confirm",
        proposalId: asProposalId(answer.proposalId),
        policyVersion: answer.policyVersion,
      }),
  };
}

/** Record 14: "Run checks before pushing", a session setting. */
export function checksBeforePublishAction(beforePublish: boolean): SessionAction {
  return {
    key: `checks:set:${beforePublish}`,
    build: (commandId) => checksSetCommand(commandId, beforePublish),
  };
}

/** Record 14: run the repository's checks without prompting the agent, once the run has ended. */
export function runChecksAction(run: RunView | null, runModelUsable = true): SessionAction {
  return {
    key: `checks:${run?.runId ?? ""}`,
    build: (commandId) => checksCommand(run, commandId, runModelUsable),
  };
}

/** Record 12: stops one subagent; the run and its other subagents go on. */
export function agentStopAction(view: SessionView, agentId: string): SessionAction {
  return {
    key: `agent-stop:${agentId}`,
    build: (commandId) => {
      const agent = view.agents.get(agentId as AgentId);
      const run = agent === undefined ? undefined : view.runs.get(agent.runId);
      if (agent === undefined || run === undefined) {
        return null;
      }
      return {
        type: "agent.stop",
        commandId: commandId as CommandId,
        runId: agent.runId,
        expected: { scope: "run", state: run.state },
        payload: { agentId: agentId as AgentId },
      } as OutgoingCommand<"agent.stop">;
    },
  };
}

/** Records 07 and 14: read GitHub's CI and review comments now. */
export function refreshFeedbackAction(): SessionAction {
  return { key: "feedback:refresh", build: (commandId) => feedbackRefreshCommand(commandId) };
}

/** Record 14: Fix CI for the failed checks GitHub reported at `headSha`. */
export function fixCiAction(headSha: string, allowPush: boolean): SessionAction {
  return {
    key: `feedback:fix:${headSha}:${allowPush}`,
    build: (commandId) => fixCiCommand(commandId, headSha, allowPush),
  };
}

/** Record 16: Address feedback for the chosen review items. */
export function addressFeedbackAction(
  reviewItemIds: readonly string[],
  allowPush: boolean,
): SessionAction {
  return {
    key: `feedback:address:${reviewItemIds.join(",")}:${allowPush}`,
    build: (commandId) =>
      reviewItemIds.length === 0
        ? null
        : addressFeedbackCommand(commandId, reviewItemIds, allowPush),
  };
}

export function dismissReviewAction(reviewItemId: string): SessionAction {
  return {
    key: `feedback:dismiss:${reviewItemId}`,
    build: (commandId) => dismissReviewCommand(commandId, reviewItemId),
  };
}

/** Record 08: start or stop the repository's app in the current sandbox. */
export function appAction(start: boolean): SessionAction {
  return start
    ? { key: "app-start", build: (commandId) => appStartCommand(commandId) }
    : { key: "app-stop", build: (commandId) => appStopCommand(commandId) };
}

/** The open permission card, if one is waiting; other approvals keep their own cards. */
export function openPermission(view: SessionView): ApprovalView | null {
  return openPermissionApproval(view);
}

/** The question card waiting on the person, if any. */
export function openQuestion(view: SessionView): QuestionView | null {
  return view.openQuestionId === null ? null : (view.questions.get(view.openQuestionId) ?? null);
}
