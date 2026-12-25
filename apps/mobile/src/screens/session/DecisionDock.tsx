/**
 * The one card above the composer, chosen by `decisionOf`. Each card is keyed
 * by what it asks, so a new ask never inherits the last one's state, and a
 * card answered elsewhere goes as soon as its event arrives.
 */
import type { SessionView } from "@oncue/protocol";
import type { SessionActions } from "../../actions/use-session-actions";
import { OtherApprovalCard, PermissionCard } from "./ApprovalCards";
import type { Decision } from "./decisions";
import type { RunConnectionState } from "./model-failure";
import { PolicyCard } from "./PolicyCard";
import { PushOfferCard, PushRefusedCard } from "./PushOfferCard";
import { QuestionCard } from "./QuestionCard";
import { SpendingCard } from "./SpendingCard";
import { StoppedCard } from "./StoppedCard";

export function DecisionDock(props: {
  readonly decision: Decision | null;
  readonly view: SessionView;
  readonly actions: SessionActions;
  readonly sandboxLive: boolean;
  readonly connection: RunConnectionState | null;
  readonly offersAnotherModel: boolean;
  readonly repository: string | null;
  readonly existingBranch: boolean;
  readonly onOtherModel: () => void;
  readonly onReplaceKey: () => void;
  readonly onNotNow: (key: string) => void;
}) {
  const { decision, view, actions } = props;
  if (decision === null) {
    return null;
  }
  switch (decision.kind) {
    case "question":
      return (
        <QuestionCard
          key={decision.question.questionId}
          view={view}
          question={decision.question}
          actions={actions}
        />
      );
    case "permission":
      return (
        <PermissionCard
          key={decision.approval.approvalId}
          view={view}
          approval={decision.approval}
          hasRepository={props.repository !== null}
          actions={actions}
        />
      );
    case "approval":
      return (
        <OtherApprovalCard
          key={decision.approval.approvalId}
          view={view}
          approval={decision.approval}
          actions={actions}
        />
      );
    case "policy":
      return (
        <PolicyCard
          key={decision.change.proposalId}
          proposalId={decision.change.proposalId}
          from={decision.from}
          to={decision.change.to}
          policyVersion={decision.policyVersion}
          repository={props.repository}
          actions={actions}
        />
      );
    case "spending":
      return (
        <SpendingCard
          key={decision.run.runId}
          pause={decision.pause}
          run={decision.run}
          actions={actions}
        />
      );
    case "stopped":
      return (
        <StoppedCard
          key={decision.run.runId}
          stop={decision}
          sandboxLive={props.sandboxLive}
          connection={props.connection}
          offersAnotherModel={props.offersAnotherModel}
          onOtherModel={props.onOtherModel}
          onReplaceKey={props.onReplaceKey}
          actions={actions}
        />
      );
    case "push":
      return (
        <PushOfferCard
          key={decision.runId}
          view={view}
          openPullRequest={decision.openPullRequest}
          existingBranch={props.existingBranch}
          onNotNow={() => props.onNotNow(decision.runId)}
          actions={actions}
        />
      );
    case "push_refused":
      return (
        <PushRefusedCard
          key={decision.at}
          message={decision.message}
          onNotNow={() => props.onNotNow(`refusal:${decision.at}`)}
          actions={actions}
        />
      );
  }
}
