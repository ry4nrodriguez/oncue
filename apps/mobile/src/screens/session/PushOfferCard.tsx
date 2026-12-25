/**
 * The agent's offer to push (record 07), above the composer once the run
 * ends with work waiting: "Push and open a draft PR?" (or the push alone),
 * Not now and Push. Push is the person's own push, so it obeys the same
 * rules as the session's Push button and says why when it cannot go yet.
 * When the person's push was held for its checks, the same place offers
 * Push anyway, as the web's rail does.
 */
import { gitButtonStates } from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import { pushAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import { DecisionCard } from "../../ui/DecisionCard";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";
import { useCardActions } from "./use-card-actions";

export function PushOfferCard(props: {
  readonly view: SessionView;
  readonly openPullRequest: boolean;
  readonly existingBranch: boolean;
  readonly onNotNow: () => void;
  readonly actions: SessionActions;
}) {
  const card = useCardActions(props.actions);
  const off = gitButtonStates(props.view, { existingBranch: props.existingBranch }).pushOff;
  return (
    <DecisionCard
      title={props.openPullRequest ? "Push and open a draft PR?" : "Push this work to the branch?"}
      testID="push-offer"
      actions={[
        { label: "Not now", variant: "quiet", onPress: props.onNotNow, testID: "push-offer-no" },
        {
          label: props.openPullRequest ? "Push and open" : "Push",
          disabled: off !== null || card.busy,
          onPress: () => card.send(pushAction({ openPullRequest: props.openPullRequest })),
          testID: "push-offer-yes",
        },
      ]}
      footer={
        <>
          {off === null ? null : (
            <Text variant="sub" tone="muted" testID="push-offer-off">
              {off}
            </Text>
          )}
          <CardProblem problem={card.problem} onRetry={card.retry} testID="push-offer-problem" />
        </>
      }
    />
  );
}

export function PushRefusedCard(props: {
  readonly message: string;
  readonly onNotNow: () => void;
  readonly actions: SessionActions;
}) {
  const card = useCardActions(props.actions);
  return (
    <DecisionCard
      title="The push waits on its checks"
      testID="push-refused"
      actions={[
        { label: "Not now", variant: "quiet", onPress: props.onNotNow, testID: "push-refused-no" },
        {
          label: "Push anyway",
          disabled: card.busy,
          onPress: () => card.send(pushAction({ pushAnyway: true })),
          testID: "push-anyway",
        },
      ]}
      footer={
        <CardProblem problem={card.problem} onRetry={card.retry} testID="push-refused-problem" />
      }
    >
      <Text variant="callout" tone="muted">
        {props.message}
      </Text>
    </DecisionCard>
  );
}
