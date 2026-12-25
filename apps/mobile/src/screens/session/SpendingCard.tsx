/**
 * The run the spending limit paused (record 06, "Spending limit"), as the
 * web's card shows it: the object's sentence, then Continue with a fixed
 * amount more, which resumes the run on a new sandbox, or Stop. Continue
 * starts a sandbox, so it is only ever sent by its own tap.
 */
import { SPENDING_WORDS, type SpendingPause } from "@oncue/client";
import type { RunView } from "@oncue/protocol";
import { cancelAction, spendRaiseAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import { DecisionCard } from "../../ui/DecisionCard";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";
import { useCardActions } from "./use-card-actions";

export function SpendingCard(props: {
  readonly pause: SpendingPause;
  readonly run: RunView;
  readonly actions: SessionActions;
}) {
  const card = useCardActions(props.actions);
  return (
    <DecisionCard
      title={SPENDING_WORDS.title}
      testID="spending-card"
      actions={[
        {
          label: SPENDING_WORDS.stop,
          variant: "quiet",
          onPress: () => card.send(cancelAction(props.run)),
          disabled: card.busy,
          testID: "spending-stop",
        },
        {
          label: SPENDING_WORDS.continue,
          onPress: () => card.send(spendRaiseAction(props.pause.runId)),
          disabled: card.busy,
          testID: "spending-continue",
        },
      ]}
      footer={<CardProblem problem={card.problem} onRetry={card.retry} testID="spending-problem" />}
    >
      <Text variant="callout" tone="muted">
        {props.pause.detail}
      </Text>
    </DecisionCard>
  );
}
