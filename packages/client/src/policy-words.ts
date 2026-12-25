/**
 * The session's Git policy in a person's words. The confirmation card names
 * "the exact change" (records 07 and 09), so every field that moves is one
 * line saying what it was and what it becomes, and nothing is summarised.
 */

import type { SessionView } from "@oncue/protocol";

export type SessionPolicy = NonNullable<SessionView["policy"]["current"]>;

/** What a session does before anyone has changed anything: `git-policy.ts`'s default, as the view has no policy event to read it from yet. */
export const DEFAULT_POLICY: SessionPolicy = {
  version: 1,
  commit: "auto",
  push: "manual",
  pullRequest: "manual",
  planApproval: "proceed",
  fileEdits: "allowed",
};

const FIELD_LABELS = {
  commit: "Commit",
  push: "Agent pushes by itself",
  pullRequest: "Agent opens a draft pull request by itself",
  agentPush: "Agent offers to push",
} as const;

type GitField = keyof typeof FIELD_LABELS;
const GIT_FIELDS: readonly GitField[] = ["commit", "push", "pullRequest", "agentPush"];

const VALUE_WORDS: Readonly<Record<GitField, Readonly<Record<string, string>>>> = {
  commit: { auto: "on", manual: "only when asked" },
  push: { auto: "on", manual: "off", never: "never, checkpoints included" },
  pullRequest: { auto_after_verification: "on", manual: "off", never: "never" },
  agentPush: { ask: "on", off: "off" },
};

/** A field's stored value; a policy from before `agentPush` existed reads "ask". */
function fieldValue(policy: SessionPolicy, field: GitField): string {
  return field === "agentPush" ? (policy.agentPush ?? "ask") : policy[field];
}

export interface PolicyChangeLine {
  readonly field: GitField;
  readonly label: string;
  readonly from: string;
  readonly to: string;
}

/** One line per Git field that differs, in a fixed order. */
export function changeLines(from: SessionPolicy, to: SessionPolicy): readonly PolicyChangeLine[] {
  return GIT_FIELDS.filter((field) => fieldValue(from, field) !== fieldValue(to, field)).map(
    (field) => ({
      field,
      label: FIELD_LABELS[field],
      from: VALUE_WORDS[field][fieldValue(from, field)] as string,
      to: VALUE_WORDS[field][fieldValue(to, field)] as string,
    }),
  );
}

/** How a widening reads as something the session is allowed to do, per field. */
const ALLOW_PHRASE: Readonly<Record<GitField, (to: string) => string>> = {
  commit: (to) => `commits ${to}`,
  push: (to) => (to === "on" ? "the agent to push by itself" : `pushes ${to}`),
  pullRequest: (to) =>
    to === "on" ? "the agent to open a draft PR by itself" : `a draft PR ${to}`,
  agentPush: (to) => (to === "on" ? "the agent to offer a push" : "no offers to push"),
};

/**
 * The banner's one line, e.g. "Allow the agent to push and the agent to open
 * a draft PR on acme/widgets?", naming every field that moves so it is still
 * the exact change (record 09).
 */
export function allowSentence(
  from: SessionPolicy,
  to: SessionPolicy,
  repository: string | null,
): string {
  const parts = changeLines(from, to).map((line) => ALLOW_PHRASE[line.field](line.to));
  const what =
    parts.length <= 1
      ? (parts[0] ?? "change what it may do")
      : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Allow ${what}${repository === null ? "" : ` on ${repository}`}?`;
}

const CONFIRMED_BY: Readonly<Record<string, string>> = {
  user_confirmation: "You confirmed a Git behavior change",
  immediate_narrowing: "Git behavior was restricted, as you asked",
  product_control: "You changed the Git behavior",
  system: "OnCue turned pushing off after a push outside this session's branch",
};

export function updateTitle(confirmedBy: string): string {
  return CONFIRMED_BY[confirmedBy] as string;
}

/**
 * How far the agent may go with its work by itself, the rail's one choice
 * (record 07): ask the person first, do it itself, or leave it to the person.
 */
export type AgentLevel = "ask" | "itself" | "only_me";

export const AGENT_LEVELS: readonly AgentLevel[] = ["ask", "itself", "only_me"];

export const AGENT_LEVEL_LABELS: Readonly<Record<AgentLevel, string>> = {
  ask: "Ask first",
  itself: "Do it itself",
  only_me: "Only me",
};

/** One line under the choice saying what the level in force means. */
export const AGENT_LEVEL_HINTS: Readonly<Record<AgentLevel, string>> = {
  ask: "It asks you before it pushes, unless your message already said to.",
  itself: "It pushes and opens a draft pull request when the work is ready.",
  only_me: "It never pushes. Push and Create PR are yours.",
};

/** The level a stored policy stands for. */
export function agentLevelOf(policy: SessionPolicy): AgentLevel {
  if (policy.push === "auto") {
    return "itself";
  }
  return policy.agentPush === "off" ? "only_me" : "ask";
}

/**
 * The policy a level writes, keeping what the level does not speak for. A
 * pull request the person turned off altogether stays off.
 */
export function policyForLevel(
  level: AgentLevel,
  policy: SessionPolicy,
): Pick<SessionPolicy, "commit" | "push" | "pullRequest"> & { agentPush: "ask" | "off" } {
  const keepsNever = policy.pullRequest === "never";
  switch (level) {
    case "itself":
      return {
        commit: policy.commit,
        push: "auto",
        pullRequest: keepsNever ? "never" : "auto_after_verification",
        agentPush: "ask",
      };
    case "ask":
      return {
        commit: policy.commit,
        push: "manual",
        pullRequest: keepsNever ? "never" : "manual",
        agentPush: "ask",
      };
    case "only_me":
      return {
        commit: policy.commit,
        push: "manual",
        pullRequest: keepsNever ? "never" : "manual",
        agentPush: "off",
      };
  }
}
