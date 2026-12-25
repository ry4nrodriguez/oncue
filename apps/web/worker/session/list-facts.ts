/**
 * The three facts a session-list row shows beside its status (records 03 and
 * 25): why the session needs the person, what a working run is doing, and the
 * session's change totals. Pure: the object reads what it holds and asks this
 * module for the words, which come from the client package so the browser and
 * the phone say the same thing.
 */

import {
  agentLevelOf,
  allowSentence,
  MODEL_FAILURE_WORDS,
  PROVIDER_LABEL,
  STATUS_LABELS,
  toolLine,
} from "@oncue/client";
import type {
  CommittedEvent,
  ModelFailureCategory,
  ProtocolEventOf,
  RunState,
  ToolView,
} from "@oncue/protocol";
import type { SessionPolicy } from "../policy/git-policy";

/**
 * Longest text a list row carries. A row is one line on a phone, and a cap
 * keeps a long command or path from turning the list into a log.
 */
export const LIST_TEXT_MAX_CHARS = 80;

/** One line, at most `LIST_TEXT_MAX_CHARS`, with a mark where it was cut; `null` for nothing left. */
export function boundListText(text: string | null): string | null {
  if (text === null) {
    return null;
  }
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length === 0) {
    return null;
  }
  return line.length > LIST_TEXT_MAX_CHARS ? `${line.slice(0, LIST_TEXT_MAX_CHARS - 1)}…` : line;
}

export interface ListChanges {
  readonly files: number;
  readonly added: number;
  readonly removed: number;
}

/** The step the primary agent is on: the call it asked for, in the words its timeline row uses. */
export interface ListStep {
  readonly runId: string;
  readonly toolCallId: string;
  readonly text: string;
}

/**
 * The primary agent's next step, from a `tool.requested` whose input is
 * complete. A subagent's call, or arguments still streaming, is no step: the
 * row speaks for the session's own agent, and only once its call is known.
 */
export function stepOf(event: CommittedEvent): ListStep | null {
  if (event.type !== "tool.requested" || event.runId === null) {
    return null;
  }
  const payload = (event as ProtocolEventOf<"tool.requested">).payload;
  if (!payload.inputComplete || payload.agentId !== undefined) {
    return null;
  }
  // A call under way, as the timeline holds it before it settles, so the
  // summary takes its "-ing" verb.
  const tool: ToolView = {
    toolCallId: payload.toolCallId,
    runId: event.runId,
    state: "input-available",
    category: payload.category,
    title: payload.title,
    runtimeName: payload.runtimeName,
    input: payload.input,
    inputComplete: true,
    approval: null,
    requestedAt: event.occurredAt,
    startedAt: null,
    durationMs: null,
    exitCode: null,
    result: null,
    failure: null,
    output: [],
    outputDropped: false,
  };
  const text = boundListText(toolLine(tool));
  return text === null ? null : { runId: event.runId, toolCallId: payload.toolCallId, text };
}

/** The call a `tool.completed` or `tool.failed` settled, which ends the step it began. */
export function settledCallOf(event: CommittedEvent): string | null {
  if (event.type !== "tool.completed" && event.type !== "tool.failed") {
    return null;
  }
  return (event as ProtocolEventOf<"tool.completed" | "tool.failed">).payload.toolCallId;
}

/**
 * The session's change totals from a session-wide `diff.updated`, or
 * `undefined` for any other event. A diff that changes nothing clears them.
 * `files` counts the files the event lists, which the protocol holds to 500.
 */
export function changesOf(event: CommittedEvent): ListChanges | null | undefined {
  if (event.type !== "diff.updated") {
    return undefined;
  }
  const payload = (event as ProtocolEventOf<"diff.updated">).payload;
  if (payload.scope !== "session") {
    return undefined;
  }
  return payload.files.length === 0
    ? null
    : { files: payload.files.length, added: payload.additions, removed: payload.deletions };
}

/**
 * Plain words for a run paused on a model failure, naming the provider where
 * the run's model says which: "Anthropic rejected the model key".
 */
export function modelFailureReason(category: ModelFailureCategory, provider: string): string {
  const name = (PROVIDER_LABEL as Readonly<Record<string, string>>)[provider];
  const words = MODEL_FAILURE_WORDS[category];
  const named = name === undefined ? words : words.replace("the provider", name);
  return `${named.charAt(0).toUpperCase()}${named.slice(1)}`;
}

/** What a pause at the spending limit says on the list. */
export const SPENDING_PAUSE_REASON = "Paused at the spending limit";

/** What a pause says on the list: a model failure's or the spending limit's words, or nothing for any other pause. */
export function pauseReasonOf(
  event: CommittedEvent,
  provider: () => string,
): { readonly runId: string; readonly text: string | null } | null {
  if (event.type !== "run.paused" || event.runId === null) {
    return null;
  }
  const payload = (event as ProtocolEventOf<"run.paused">).payload;
  const text =
    payload.reason === "model_failure" && payload.modelFailure !== undefined
      ? modelFailureReason(payload.modelFailure.category, provider())
      : payload.reason === "spending_limit"
        ? SPENDING_PAUSE_REASON
        : null;
  return { runId: event.runId, text };
}

/** A card waiting on the person, as the object holds it, in the order a row names them. */
export interface OpenCards {
  /** The open approval's own title, the words its card shows. */
  readonly approvalTitle: string | null;
  /** How many questions the open ask holds. */
  readonly questionCount: number | null;
  /** The open Git behavior proposal: the policy in force and the one proposed. */
  readonly proposal: { readonly from: SessionPolicy; readonly to: SessionPolicy } | null;
}

export const NO_OPEN_CARDS: OpenCards = {
  approvalTitle: null,
  questionCount: null,
  proposal: null,
};

/** The agent's `git_push` ask, kept until a push or a refusal answers it. */
export interface PushAsk {
  readonly runId: string;
  readonly openPullRequest: boolean;
}

/** What a push ask needs to know when it is the reason: whether it still stands, and what it offers. */
export interface PushAskContext {
  readonly policy: SessionPolicy;
  readonly hasPullRequest: boolean;
}

const OUTCOMES: ReadonlySet<RunState> = new Set([
  "verified",
  "completed_with_warnings",
  "completed",
  "blocked",
  "failed",
  "cancelled",
]);

/** Run states the session shows as starting its environment (record 13). */
const STARTING: ReadonlySet<RunState> = new Set(["created", "queued", "provisioning"]);

function asQuestion(text: string): string {
  return text.endsWith("?") ? text : `${text}?`;
}

/**
 * Why the session needs the person, or null. A card speaks first, in the
 * order the session screen raises them; then a paused model failure; then
 * the agent's push ask once its run has ended, as the web's offer under the
 * reply stands. `pushAskContext` is read only when the ask could be the reason.
 */
export function waitingReasonOf(input: {
  readonly cards: OpenCards;
  readonly currentRun: { readonly runId: string; readonly state: RunState } | null;
  readonly pause: { readonly runId: string; readonly text: string | null } | null;
  readonly pushAsk: PushAsk | null;
  readonly pushAskContext: () => PushAskContext;
}): string | null {
  const { cards, currentRun, pause, pushAsk } = input;
  if (cards.approvalTitle !== null) {
    return boundListText(asQuestion(cards.approvalTitle));
  }
  if (cards.questionCount !== null) {
    const count = Math.max(cards.questionCount, 1);
    return `Answer ${count} ${count === 1 ? "question" : "questions"}`;
  }
  if (cards.proposal !== null) {
    return boundListText(allowSentence(cards.proposal.from, cards.proposal.to, null));
  }
  if (currentRun === null) {
    return null;
  }
  if (currentRun.state === "paused" && pause?.runId === currentRun.runId) {
    return pause.text;
  }
  if (!OUTCOMES.has(currentRun.state) || pushAsk?.runId !== currentRun.runId) {
    return null;
  }
  const { policy, hasPullRequest } = input.pushAskContext();
  if (policy.push === "never" || agentLevelOf(policy) === "only_me") {
    return null;
  }
  return pushAsk.openPullRequest && policy.pullRequest !== "never" && !hasPullRequest
    ? "Push and open a draft PR?"
    : "Push the branch?";
}

/**
 * What a working run is doing, or null when it is doing nothing a row can
 * name. Only a running run's own current step is named, so a step left over
 * from a run that ended mid-call never shows.
 */
export function activityOf(
  currentRun: { readonly runId: string; readonly state: RunState } | null,
  step: ListStep | null,
): string | null {
  if (currentRun === null) {
    return null;
  }
  if (STARTING.has(currentRun.state)) {
    return STATUS_LABELS.starting_environment;
  }
  return currentRun.state === "running" && step?.runId === currentRun.runId ? step.text : null;
}
