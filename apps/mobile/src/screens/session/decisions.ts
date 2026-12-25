/**
 * Which card waits above the composer, read from the view alone, so a card
 * answered in the browser goes the moment its event arrives. One card at a
 * time, in the web's order (record 13): the agent's question first, since the
 * run is paused on it; then its permission ask; then any other approval (a
 * secret, a push the policy holds); then the agent's proposal to change the
 * Git policy; then a run stopped at the spending limit; then a run stopped on
 * its model or its key; then the offer to push. Pure.
 */
import {
  DEFAULT_POLICY,
  gitButtonStates,
  pushOfferOf,
  type SessionPolicy,
  type SpendingPause,
  spendingPause,
} from "@oncue/client";
import type { ApprovalView, QuestionView, RunView, SessionView } from "@oncue/protocol";
import { canContinue, waitReason } from "../../actions/compose";
import { isPermissionCategory, openQuestion } from "../../actions/session-commands";
import {
  continueNeedsNewKey,
  type ModelFailure,
  pausedModelFailureOf,
  type RunConnectionState,
} from "./model-failure";

type PolicyChange = Extract<
  SessionView["policy"]["changes"][number],
  { readonly kind: "proposed" }
>;

export type Decision =
  | { readonly kind: "question"; readonly question: QuestionView }
  | { readonly kind: "permission"; readonly approval: ApprovalView }
  | { readonly kind: "approval"; readonly approval: ApprovalView }
  | {
      readonly kind: "policy";
      readonly change: PolicyChange;
      readonly from: SessionPolicy;
      readonly policyVersion: number;
    }
  /** The run the spending limit paused: Continue with more, or Stop. */
  | { readonly kind: "spending"; readonly pause: SpendingPause; readonly run: RunView }
  | {
      readonly kind: "stopped";
      readonly run: RunView;
      /** The model failure the run is paused on, or null for any other stop. */
      readonly failure: ModelFailure | null;
      /** Continue can be sent now. */
      readonly canContinue: boolean;
      /** Why nothing can be sent yet, or null. */
      readonly wait: "sandbox_running" | "replacing" | null;
      /** The run's key no longer works, so its next message needs a new one. */
      readonly needsNewKey: boolean;
    }
  | { readonly kind: "push"; readonly runId: string; readonly openPullRequest: boolean }
  /** The person's push was held for failed or unfinished checks; Push anyway answers it. */
  | { readonly kind: "push_refused"; readonly at: string; readonly message: string };

export type DecisionContext = {
  readonly sandboxLive: boolean;
  readonly runConnection: RunConnectionState;
  /** The session works on a repository; with none there is nothing to push. */
  readonly hasRepository: boolean;
  readonly existingBranch: boolean;
  /** The person said "Not now" to this run's offer on this phone. */
  readonly offerDismissed: (runId: string) => boolean;
  /** A model chosen for the next run: the stop is then answered by the next message. */
  readonly switching: boolean;
};

function openOtherApproval(view: SessionView): ApprovalView | null {
  for (const id of view.openApprovalIds) {
    const approval = view.approvals.get(id);
    if (
      approval !== undefined &&
      approval.state === "requested" &&
      !isPermissionCategory(approval.category)
    ) {
      return approval;
    }
  }
  return null;
}

function openPermissionAsk(view: SessionView): ApprovalView | null {
  for (const id of view.openApprovalIds) {
    const approval = view.approvals.get(id);
    if (
      approval !== undefined &&
      approval.state === "requested" &&
      isPermissionCategory(approval.category)
    ) {
      return approval;
    }
  }
  return null;
}

function pendingPolicy(view: SessionView): PolicyChange | null {
  const proposalId = view.policy.pendingProposal?.proposalId;
  if (proposalId === undefined) {
    return null;
  }
  for (const change of view.policy.changes) {
    if (change.kind === "proposed" && change.proposalId === proposalId) {
      return change;
    }
  }
  return null;
}

export function decisionOf(view: SessionView, context: DecisionContext): Decision | null {
  const question = openQuestion(view);
  if (question !== null && question.state === "open") {
    return { kind: "question", question };
  }
  const permission = openPermissionAsk(view);
  if (permission !== null) {
    return { kind: "permission", approval: permission };
  }
  const approval = openOtherApproval(view);
  if (approval !== null) {
    return { kind: "approval", approval };
  }
  const change = pendingPolicy(view);
  if (change !== null) {
    return {
      kind: "policy",
      change,
      from: change.from,
      policyVersion: (view.policy.current ?? DEFAULT_POLICY).version,
    };
  }
  const run = view.run;
  const spending = spendingPause(run);
  if (spending !== null && run !== null && run.ending === null) {
    return { kind: "spending", pause: spending, run };
  }
  const usable = context.runConnection === "active";
  if (run !== null && !context.switching) {
    const failure = pausedModelFailureOf(run);
    const stopped = run.state === "paused" || run.state === "interrupted";
    const needsNewKey = continueNeedsNewKey(run, context.sandboxLive, usable);
    if ((stopped && run.ending === null) || needsNewKey) {
      return {
        kind: "stopped",
        run,
        failure,
        canContinue: canContinue(run, context.sandboxLive, usable),
        wait: needsNewKey ? null : waitReason(run, context.sandboxLive, usable),
        needsNewKey,
      };
    }
  }
  if (context.hasRepository) {
    const refusal = view.git.refusal;
    if (
      refusal !== null &&
      gitButtonStates(view, { existingBranch: context.existingBranch }).offersPushAnyway &&
      ![...view.git.pushes.values()].some((push) => push.at >= refusal.at) &&
      !context.offerDismissed(`refusal:${refusal.at}`)
    ) {
      return { kind: "push_refused", at: refusal.at, message: refusal.message };
    }
    const offer = pushOfferOf(view, { existingBranch: context.existingBranch });
    if (offer !== null && !context.offerDismissed(offer.runId)) {
      return { kind: "push", runId: offer.runId, openPullRequest: offer.openPullRequest };
    }
  }
  return null;
}

/** The runs whose offer the person put off with "Not now" on this phone, for as long as the app runs. */
const dismissedOffers = new Set<string>();

export function dismissPushOffer(runId: string): void {
  dismissedOffers.add(runId);
}

export function pushOfferDismissed(runId: string): boolean {
  return dismissedOffers.has(runId);
}
