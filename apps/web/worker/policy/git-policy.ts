// The session's Git policy (records 07 and 09). A change that removes
// authority applies at once; one that adds authority waits for the user's
// click; a model tool call never grants authority by itself. Proposals come
// from the untrusted sandbox, so the direction is computed from the stored
// policy, never read from the proposal.

import type { PayloadOf } from "@oncue/protocol";

export type SessionPolicy = PayloadOf<"policy.updated">["to"];
export type PolicyDirection = PayloadOf<"policy.proposed">["direction"];

/**
 * Commit on; the agent neither pushes nor opens a pull request itself
 * (`manual`): the user's Push and Create PR buttons do (record 07). The idle
 * and ceiling checkpoint push is stopped only by `push: "never"`.
 */
export const DEFAULT_SESSION_POLICY: SessionPolicy = {
  version: 1,
  commit: "auto",
  push: "manual",
  pullRequest: "manual",
  planApproval: "proceed",
  fileEdits: "allowed",
};

/** The most proposals one run may have admitted. A sixth is refused. */
export const MAX_PROPOSALS_PER_RUN = 5;

/** Each dimension's values, least authority first. */
const AUTHORITY = {
  commit: ["manual", "auto"],
  push: ["never", "manual", "auto"],
  pullRequest: ["never", "manual", "auto_after_verification"],
  agentPush: ["off", "ask"],
} as const;

type GitDimension = keyof typeof AUTHORITY;
const GIT_DIMENSIONS: readonly GitDimension[] = ["commit", "push", "pullRequest", "agentPush"];

function rank(dimension: GitDimension, value: string): number {
  return (AUTHORITY[dimension] as readonly string[]).indexOf(value);
}

/** A dimension's value; a policy stored before `agentPush` existed reads "ask". */
function dimensionValue(policy: SessionPolicy, dimension: GitDimension): string {
  return dimension === "agentPush" ? (policy.agentPush ?? "ask") : policy[dimension];
}

export interface PolicyFieldChange {
  readonly field: GitDimension;
  readonly from: string;
  readonly to: string;
  readonly widens: boolean;
}

/** The Git fields that differ, in a fixed order, each marked as adding or removing authority. */
export function changedFields(
  from: SessionPolicy,
  to: SessionPolicy,
): readonly PolicyFieldChange[] {
  const changes: PolicyFieldChange[] = [];
  for (const field of GIT_DIMENSIONS) {
    const before = dimensionValue(from, field);
    const after = dimensionValue(to, field);
    if (before !== after) {
      changes.push({
        field,
        from: before,
        to: after,
        widens: rank(field, after) > rank(field, before),
      });
    }
  }
  return changes;
}

/** Null when nothing changed. Computed from the stored policy, never taken from the proposal. */
export function directionOf(from: SessionPolicy, to: SessionPolicy): PolicyDirection | null {
  const changes = changedFields(from, to);
  if (changes.length === 0) {
    return null;
  }
  const widening = changes.some((change) => change.widens);
  const narrowing = changes.some((change) => !change.widens);
  if (widening && narrowing) {
    return "mixed";
  }
  return widening ? "widening" : "narrowing";
}

/**
 * Record 07: the session's own setting letting the agent push itself
 * ("Agent may push"). The Push button needs no setting; only `never` stops it.
 */
export function allowsPush(policy: SessionPolicy): boolean {
  return policy.push === "auto";
}

/** The session's setting letting the agent open the draft pull request itself; it needs the push setting too. */
export function allowsPullRequest(policy: SessionPolicy): boolean {
  return policy.push === "auto" && policy.pullRequest === "auto_after_verification";
}

/**
 * What one run's own message let the agent do: the person's words, as the
 * agent read them when it asked (`userAsked`), or a Fix CI or Address feedback
 * click. Null when the run has neither.
 */
export type RunGitAllowance = { readonly pullRequest: boolean } | null;

/** Whether the agent may ask for a push at all: off when the person kept pushing to themselves. */
export function agentMayAsk(policy: SessionPolicy): boolean {
  return policy.push !== "never" && policy.agentPush !== "off";
}

/**
 * Whether the agent may push, and by which rule: the session's setting first,
 * then the run's own message. On a branch that already existed the session's
 * setting is not enough, since that branch is the person's: only their message
 * or their click pushes there.
 */
export function agentPushRule(
  policy: SessionPolicy,
  allowance: RunGitAllowance,
  existingBranch = false,
): "session_allowance" | "message_allowance" | null {
  if (!agentMayAsk(policy)) {
    return null;
  }
  if (allowsPush(policy) && !existingBranch) {
    return "session_allowance";
  }
  return allowance === null ? null : "message_allowance";
}

/** Whether the agent may open the draft pull request after its push. */
export function agentMayOpenPullRequest(
  policy: SessionPolicy,
  allowance: RunGitAllowance,
  existingBranch = false,
): boolean {
  if (!agentMayAsk(policy) || policy.pullRequest === "never") {
    return false;
  }
  return (allowsPullRequest(policy) && !existingBranch) || allowance?.pullRequest === true;
}

export type PushRefusal =
  | "no_repository"
  | "pushing_off"
  | "not_allowed"
  | "nothing_to_push"
  | "run_running"
  | "stopping"
  | "no_sandbox"
  | "push_in_progress"
  | "checks_failed"
  | "checks_held";

export interface PushFacts {
  readonly source: "user" | "agent";
  readonly hasRepository: boolean;
  readonly policy: SessionPolicy;
  /** For the agent: its rule from `agentPushRule`; ignored for the user. */
  readonly agentRule: "session_allowance" | "message_allowance" | null;
  /** The newest run, whose work the push carries; null before any run. */
  readonly runId: string | null;
  readonly runOpen: boolean;
  readonly stopping: boolean;
  readonly bridgeAttached: boolean;
  /**
   * The sandbox has stopped and its newest saved work is a checkpoint at the
   * session's hidden ref not yet pushed: the control plane can push it from
   * GitHub's own objects (record 07).
   */
  readonly savedOffBranch: boolean;
  readonly pushOpen: boolean;
  /** A push of this run already landed, or found nothing to push. */
  readonly alreadyPushed: boolean;
  /** Record 14's cover of the code the push would carry. */
  readonly cover: "covered" | "unchecked" | "failed" | "held";
  /** The user's "Run checks before pushing". */
  readonly checksFirst: boolean;
  /** The user saw failed or held checks and chose to push anyway. */
  readonly pushAnyway: boolean;
}

export type PushDecision =
  | { readonly kind: "refuse"; readonly reason: PushRefusal }
  | { readonly kind: "checks_first" }
  | {
      readonly kind: "push";
      readonly rule: "user_instruction" | "session_allowance" | "message_allowance";
      /** `control_plane` for a stopped sandbox's saved checkpoint; `bridge` otherwise. */
      readonly via: "bridge" | "control_plane";
    };

/**
 * Record 07: whether the object pushes now. The order is the order a person
 * would fix things in: nothing to push to, pushing off, not the agent's to
 * do, then the sandbox's state (gone before stopping, since a stopped
 * sandbox's stop stays on record), then what OnCue's checks say (record 14).
 * Only the user's own click pushes failed or held code, and only when they
 * chose Push anyway.
 */
export function decidePush(facts: PushFacts): PushDecision {
  const refuse = (reason: PushRefusal): PushDecision => ({ kind: "refuse", reason });
  if (!facts.hasRepository) {
    return refuse("no_repository");
  }
  if (facts.policy.push === "never") {
    return refuse("pushing_off");
  }
  if (facts.source === "agent" && facts.agentRule === null) {
    return refuse("not_allowed");
  }
  if (facts.runId === null) {
    return refuse("nothing_to_push");
  }
  if (facts.runOpen) {
    return refuse("run_running");
  }
  // A stopped sandbox's work is pushed by the control plane only for the
  // user's own click, and only from a checkpoint already on GitHub.
  const fromCheckpoint = !facts.bridgeAttached && facts.source === "user" && facts.savedOffBranch;
  if (!facts.bridgeAttached && !fromCheckpoint) {
    return refuse("no_sandbox");
  }
  if (facts.bridgeAttached && facts.stopping) {
    return refuse("stopping");
  }
  if (facts.pushOpen) {
    return refuse("push_in_progress");
  }
  if (facts.alreadyPushed) {
    return refuse("nothing_to_push");
  }
  const anyway = facts.source === "user" && facts.pushAnyway;
  if (facts.cover === "failed" && !anyway) {
    return refuse("checks_failed");
  }
  if (facts.cover === "held" && !anyway) {
    return refuse("checks_held");
  }
  if (facts.cover === "unchecked" && facts.checksFirst) {
    // Checks need a sandbox: with none, the user sends a message first.
    return fromCheckpoint ? refuse("no_sandbox") : { kind: "checks_first" };
  }
  return {
    kind: "push",
    rule:
      facts.source === "user"
        ? "user_instruction"
        : (facts.agentRule as "session_allowance" | "message_allowance"),
    via: fromCheckpoint ? "control_plane" : "bridge",
  };
}

/** A checkpoint is the object's own push: only `never` withholds its grant. */
export function allowsCheckpointPush(policy: SessionPolicy): boolean {
  return policy.push !== "never";
}

export type ProposalRefusal =
  | "run_not_running"
  | "unknown_message"
  | "stale_version"
  | "outside_this_step"
  | "no_change"
  | "too_many_proposals";

export interface ProposalContext {
  readonly stored: SessionPolicy;
  /** Whether a run is running on the generation the proposal came from. */
  readonly runRunning: boolean;
  /** Whether `triggeringMessageId` names a message the session's user sent in that run. */
  readonly messageIsUsers: boolean;
  /** Proposals already admitted for that run. */
  readonly admittedThisRun: number;
}

export type ProposalDecision =
  | { readonly kind: "refuse"; readonly reason: ProposalRefusal }
  | { readonly kind: "apply_now"; readonly to: SessionPolicy }
  | { readonly kind: "hold"; readonly to: SessionPolicy; readonly direction: "widening" | "mixed" };

/** `to` as the object will store it: the proposal's Git fields on the stored policy, one version on. */
function nextPolicy(stored: SessionPolicy, to: SessionPolicy): SessionPolicy {
  const next: SessionPolicy = {
    ...stored,
    commit: to.commit,
    push: to.push,
    pullRequest: to.pullRequest,
    version: stored.version + 1,
  };
  // Written only once someone chose it, so an older policy keeps its stored shape.
  return to.agentPush === undefined ? next : { ...next, agentPush: to.agentPush };
}

export function decideProposal(
  context: ProposalContext,
  proposal: Pick<PayloadOf<"policy.proposed">, "from" | "to">,
): ProposalDecision {
  if (!context.runRunning) {
    return { kind: "refuse", reason: "run_not_running" };
  }
  if (!context.messageIsUsers) {
    return { kind: "refuse", reason: "unknown_message" };
  }
  if (context.admittedThisRun >= MAX_PROPOSALS_PER_RUN) {
    return { kind: "refuse", reason: "too_many_proposals" };
  }
  if (proposal.from.version !== context.stored.version) {
    return { kind: "refuse", reason: "stale_version" };
  }
  if (
    proposal.to.planApproval !== context.stored.planApproval ||
    proposal.to.fileEdits !== context.stored.fileEdits
  ) {
    return { kind: "refuse", reason: "outside_this_step" };
  }
  const direction = directionOf(context.stored, proposal.to);
  if (direction === null) {
    return { kind: "refuse", reason: "no_change" };
  }
  const to = nextPolicy(context.stored, proposal.to);
  if (direction === "narrowing") {
    return { kind: "apply_now", to };
  }
  return { kind: "hold", to, direction };
}

export interface OpenProposal {
  readonly proposalId: string;
  /** The stored policy's version when the proposal was held. */
  readonly baseVersion: number;
  readonly to: SessionPolicy;
}

export type ConfirmationRefusal = "no_open_proposal" | "superseded" | "stale_version";

export type ConfirmationDecision =
  | { readonly kind: "refuse"; readonly reason: ConfirmationRefusal }
  | { readonly kind: "apply"; readonly to: SessionPolicy }
  | { readonly kind: "decline" };

/**
 * The user's click. It names the proposal and the version the card showed;
 * a card that was superseded, or whose policy moved underneath it, changes
 * nothing.
 */
export function decideConfirmation(
  stored: SessionPolicy,
  open: OpenProposal | null,
  click: {
    readonly proposalId: string;
    readonly policyVersion: number;
    readonly accept: boolean;
  },
): ConfirmationDecision {
  if (open === null) {
    return { kind: "refuse", reason: "no_open_proposal" };
  }
  if (open.proposalId !== click.proposalId) {
    return { kind: "refuse", reason: "superseded" };
  }
  if (!click.accept) {
    return { kind: "decline" };
  }
  if (click.policyVersion !== stored.version || open.baseVersion !== stored.version) {
    return { kind: "refuse", reason: "stale_version" };
  }
  return { kind: "apply", to: open.to };
}

/** A product control writes the policy directly; the control is its own confirmation. */
export function decideControl(
  stored: SessionPolicy,
  change: Pick<SessionPolicy, "commit" | "push" | "pullRequest"> & {
    readonly agentPush?: "ask" | "off" | undefined;
  },
  policyVersion: number,
):
  | { readonly kind: "refuse"; readonly reason: "stale_version" | "no_change" }
  | {
      readonly kind: "apply";
      readonly to: SessionPolicy;
    } {
  if (policyVersion !== stored.version) {
    return { kind: "refuse", reason: "stale_version" };
  }
  const to = nextPolicy(stored, {
    ...stored,
    commit: change.commit,
    push: change.push,
    pullRequest: change.pullRequest,
    ...(change.agentPush === undefined ? {} : { agentPush: change.agentPush }),
  });
  if (directionOf(stored, to) === null) {
    return { kind: "refuse", reason: "no_change" };
  }
  return { kind: "apply", to };
}

/** The incident rule's policy: every remote action off, written as `system`. */
export function lockedDown(stored: SessionPolicy): SessionPolicy | null {
  if (stored.push === "never" && stored.pullRequest === "never") {
    return null;
  }
  return { ...stored, push: "never", pullRequest: "never", version: stored.version + 1 };
}
