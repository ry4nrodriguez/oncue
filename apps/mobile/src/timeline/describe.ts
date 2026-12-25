/**
 * One line of plain words for each timeline row the phone draws as text. A
 * row that waits on the person is one quiet line here; its card, with the
 * answers, waits above the composer.
 */
import { MODEL_FAILURE_WORDS, STATUS_LABELS, toolLine, unansweredWords } from "@oncue/client";
import type { ApprovalScope, SessionView, TimelineItem } from "@oncue/protocol";
import { isPermissionCategory } from "../actions/session-commands";

type ItemOf<K extends TimelineItem["kind"]> = Extract<TimelineItem, { readonly kind: K }>;

export function runLine(item: ItemOf<"run">): string {
  switch (item.transition) {
    case "started":
      return "Run started";
    case "paused":
      if (item.pause?.reason === "spending_limit") {
        return "Paused at the spending limit";
      }
      if (item.pause?.reason === "model_failure" && item.pause.modelFailure !== undefined) {
        return `Paused: ${MODEL_FAILURE_WORDS[item.pause.modelFailure.category]}`;
      }
      return item.pause === undefined
        ? "Paused"
        : `Paused: ${item.pause.reason.replace(/_/g, " ")}`;
    case "interrupted":
      return "Interrupted: the sandbox was lost";
    default:
      return STATUS_LABELS[item.transition];
  }
}

export type WaitingRow = {
  /** Whether the session waits on the person for this row now. */
  readonly open: boolean;
  readonly title: string;
  readonly detail: string;
};

const ALLOWED: Readonly<Record<ApprovalScope, string>> = {
  once: "Allowed once",
  session: "Allowed for this session",
  always: "Always allowed",
};

function lowerFirst(text: string): string {
  return text.length === 0 ? text : `${text[0]?.toLowerCase() ?? ""}${text.slice(1)}`;
}

export function approvalRow(view: SessionView, item: ItemOf<"approval">): WaitingRow | null {
  const approval = view.approvals.get(item.approvalId);
  if (approval === undefined) {
    return null;
  }
  const detail = approval.intendedAction.length > 0 ? approval.intendedAction : approval.resource;
  if (approval.state === "requested") {
    return { open: true, title: "Waiting for you to approve", detail: approval.title };
  }
  // A settled ask of the agent's has one line, on the row of its answer; the row of its asking draws nothing.
  if (item.change === "requested" && isPermissionCategory(approval.category)) {
    return null;
  }
  if (!isPermissionCategory(approval.category)) {
    const settled =
      approval.state === "approved"
        ? "Approved"
        : approval.state === "rejected"
          ? "Declined"
          : unansweredWords(approval);
    return { open: false, title: `${settled}: ${approval.title}`, detail };
  }
  // The agent's own ask says how far the answer reached, as the web's line does.
  const settled =
    approval.state === "approved"
      ? ALLOWED[approval.resolution?.scope ?? "once"]
      : approval.state === "rejected"
        ? "Denied"
        : unansweredWords(approval);
  return { open: false, title: `${settled}: ${lowerFirst(approval.title)}`, detail };
}

export function questionRow(view: SessionView, item: ItemOf<"question">): WaitingRow | null {
  const question = view.questions.get(item.questionId);
  if (question === undefined) {
    return null;
  }
  const asked = question.questions.map((q) => q.text).join("\n");
  if (question.state === "open") {
    return { open: true, title: "Waiting for your answer", detail: asked };
  }
  return {
    open: false,
    title: question.state === "answered" ? "Question answered" : "Question dismissed",
    detail: asked,
  };
}

/** A short line for the rows that need no layout of their own. */
export function itemLine(view: SessionView, item: TimelineItem): string | null {
  switch (item.kind) {
    case "run":
      return runLine(item);
    case "tool": {
      const tool = view.tools.get(item.toolCallId);
      return tool === undefined ? null : toolLine(tool);
    }
    case "progress":
      return view.progress.get(item.stepId)?.label ?? null;
    case "plan": {
      const plan = view.plans.get(item.planId);
      return plan === undefined ? null : `Plan ${item.change}: ${plan.title}`;
    }
    case "artifact":
      return "Saved a file";
    case "check": {
      const check = view.verification.checks.get(item.checkId);
      return check === undefined ? null : `Check ${check.name}: ${check.status.replace(/_/g, " ")}`;
    }
    case "verification":
      return "Checks finished";
    case "changes":
      return "Changed files";
    case "commit":
      return `Committed ${item.sha.slice(0, 7)}`;
    case "push":
      return item.change === "completed"
        ? "Pushed the branch"
        : item.change === "failed"
          ? "Push failed"
          : item.change === "nothing_to_push"
            ? "Nothing to push"
            : "Push asked for";
    case "branch_renamed":
      return `Branch renamed to ${item.to}`;
    case "pull_request":
      return item.change === "created"
        ? `Opened pull request #${item.number}`
        : `Pull request #${item.number} ${item.change === "updated" ? "updated" : "changed state"}`;
    case "policy":
      return "Session settings changed";
    case "review":
      return item.change === "imported" ? "Review comments arrived" : "Review comments addressed";
    case "secrets":
      return "The repository asked for secrets";
    case "secrets_supplied":
      return item.delivered ? "Secrets supplied" : "Secrets not supplied";
    case "sandbox":
      return null;
    case "message":
    case "approval":
    case "question":
      return null;
  }
}
