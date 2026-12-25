// How a card waits (records 04 and 09), as pure decisions. A card has no
// deadline: while the sandbox is up the harness's call stays held, and once
// the idle stop parks the run the card stays open, so an answer given later
// resumes the run on a new sandbox. `object/approval-gate.ts` reads the rows
// and performs these.

import {
  isTerminal,
  LIMITS,
  type PermissionCategory,
  type RunState,
  SUBAGENT_NAMES,
} from "@oncue/protocol";
import type { ExpiryEffect } from "../policy/tiers";
import { clip, quoted, RESUME_CONTEXT_LIMITS } from "./resume-context";

/**
 * Why the object is sweeping: the bridge paused the run (its turn was
 * aborted, and the harness's held call with it); the planned replacement
 * interrupted the run to restart it on a new sandbox, where the call that
 * asked no longer exists; or a stop is revoking the generation's
 * credentials, so a run still waiting in it is not parked but ending.
 */
export type ApprovalSweepCause = "bridge_paused" | "sandbox_replaced" | "generation_ended";

/** One open card as the sweep sees it. */
export interface OpenCardFact {
  readonly runState: RunState | null;
  /** The card was asked in the session's current generation. */
  readonly currentGeneration: boolean;
}

/**
 * How an open card ends because of its run, or null while it waits. It ends
 * with `run_paused`, which resumes nothing, when its run ended, when the
 * bridge paused the run (the held call went with the turn), when the
 * replacement restarts the run elsewhere, when its run moved on without an
 * answer, or when a run still waiting names an earlier sandbox or is in one
 * being stopped. A run the idle stop paused, or whose sandbox was lost, keeps
 * its card: an answer resumes it.
 */
export function approvalEnding(
  card: OpenCardFact,
  cause: ApprovalSweepCause | null,
): ExpiryEffect | null {
  const { runState } = card;
  if (runState === null || isTerminal("run", runState)) {
    return "run_paused";
  }
  switch (runState) {
    case "paused":
      return cause === "bridge_paused" ? "run_paused" : null;
    case "interrupted":
      return cause === "sandbox_replaced" ? "run_paused" : null;
    case "waiting_for_approval":
      return card.currentGeneration && cause !== "generation_ended" ? null : "run_paused";
    default:
      return "run_paused";
  }
}

/**
 * Whether the bridge's withdrawal of a card is taken: the harness ended the
 * held call itself, so the card would otherwise block every later one. Only
 * an open card asked in this generation, whose run still waits on it, is
 * withdrawn; the run then goes on, as after a denial.
 */
export function withdrawalTaken(input: {
  readonly cardOpen: boolean;
  readonly currentGeneration: boolean;
  readonly runState: RunState | null;
}): boolean {
  return input.cardOpen && input.currentGeneration && input.runState === "waiting_for_approval";
}

/**
 * What a reconnecting bridge is told again about its generation's newest
 * card, or null for nothing. An open card has no answer yet, and an approved
 * secret is not said in words: its grant is owed to the generation and sent
 * again with the rest.
 */
export function resentOutcome(card: {
  readonly state: "requested" | "approved" | "rejected" | "expired";
  readonly secret: boolean;
}): "allowed" | "denied" | "expired" | null {
  switch (card.state) {
    case "requested":
      return null;
    case "approved":
      return card.secret ? null : "allowed";
    case "rejected":
      return "denied";
    case "expired":
      return "expired";
  }
}

/** What an allowed card leaves for its run's redo on a new sandbox. */
export interface AllowanceKey {
  readonly category: PermissionCategory;
  /** The bridge's digest of the whole resource, or a subagent's name. */
  readonly key: string;
  /** The kind of tool that asked; empty where any kind matches. */
  readonly toolKind: string;
}

const SUBAGENT_NAME = new RegExp(`^(${SUBAGENT_NAMES.join("|")}) subagent(?:: |$)`);

/**
 * The key an ask is matched by, or null when it has none. A subagent start
 * is matched by its subagent's name, so the next start of that name passes.
 * A repeated action needs no key: the new conversation has no repeats, so
 * the resume message alone lets the agent try again. Anything else needs the
 * bridge's digest of the whole resource; without one (an older bridge) the
 * redo asks again.
 */
export function allowanceKeyOf(ask: {
  readonly category: PermissionCategory;
  readonly resource: string;
  readonly toolKind: string | null;
  readonly digest: string | null;
}): AllowanceKey | null {
  switch (ask.category) {
    case "repeated_action":
      return null;
    case "start_subagent": {
      const name = SUBAGENT_NAME.exec(ask.resource)?.[1];
      return name === undefined ? null : { category: ask.category, key: name, toolKind: "" };
    }
    default:
      return ask.digest === null
        ? null
        : { category: ask.category, key: ask.digest, toolKind: ask.toolKind ?? "" };
  }
}

/** The answer given to a card after its sandbox stopped, as the resumed run's message needs it. */
export interface ParkedAnswer {
  /** A secret's card, or one of the harness's own asks. */
  readonly kind: "secret" | "permission";
  readonly category: PermissionCategory | null;
  /** The object's own words for the request. */
  readonly title: string;
  /** For a secret, its name; for an ask, what it named. Quoted, never trusted. */
  readonly resource: string;
  readonly decision: "approved" | "rejected";
  readonly scope: "once" | "session" | "always";
}

const ALLOWED_FOR: Readonly<Record<ParkedAnswer["scope"], string>> = {
  once: "allowed it once",
  session: "allowed it for the rest of this session",
  always: "allowed it in every session",
};

/** Cuts text to `limit` characters in all, saying so. */
function capped(text: string, limit: number): string {
  const note = " [cut]";
  return text.length <= limit ? text : `${text.slice(0, limit - note.length)}${note}`;
}

/**
 * The message a resumed run starts with when the person answered a card after
 * the sandbox stopped: OnCue's words around the request, quoted and clipped as
 * the resume context quotes the agent's own text. An allowed call is made
 * again and passes without another card; a denied one is not tried another way.
 */
export function parkedAnswerMessage(answer: ParkedAnswer): string {
  const asked = [
    "The sandbox stopped while you waited for the person's answer to this request, quoted:",
    quoted(clip(answer.title, RESUME_CONTEXT_LIMITS.questionChars)),
  ];
  if (answer.decision === "rejected") {
    return capped(
      [
        ...asked,
        "They denied it. Do not try to reach it another way. Continue without it, or ask them.",
      ].join("\n"),
      LIMITS.bodyTextChars,
    );
  }
  const next =
    answer.kind === "secret"
      ? `They approved it. ${answer.resource} is in place in this sandbox: call secret_request for it again to learn where to read it.`
      : answer.category === "start_subagent"
        ? `They ${ALLOWED_FOR[answer.scope]}. Start that subagent again; this start will not ask.`
        : answer.category === "repeated_action"
          ? `They ${ALLOWED_FOR[answer.scope]}. Make the call again if you still need it.`
          : `They ${ALLOWED_FOR[answer.scope]}. The call was not made, so make it again in the same words; it will not ask again.`;
  return capped([...asked, next].join("\n"), LIMITS.bodyTextChars);
}
