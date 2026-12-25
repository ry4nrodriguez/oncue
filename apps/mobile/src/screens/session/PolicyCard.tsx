/**
 * The agent's proposal to let itself do more with Git (record 09): one line
 * naming every field that moves, each change from and to, and Decline or
 * Allow. Allow carries the policy version the card was drawn from, so a
 * stale card changes nothing.
 */
import { allowSentence, changeLines, type SessionPolicy } from "@oncue/client";
import { StyleSheet, View } from "react-native";
import { policyProposalAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import { useTheme } from "../../theme/theme";
import { DecisionCard } from "../../ui/DecisionCard";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";
import { useCardActions } from "./use-card-actions";

export function PolicyCard(props: {
  readonly proposalId: string;
  readonly from: SessionPolicy;
  readonly to: SessionPolicy;
  readonly policyVersion: number;
  readonly repository: string | null;
  readonly actions: SessionActions;
}) {
  const { colors } = useTheme();
  const card = useCardActions(props.actions);
  return (
    <DecisionCard
      title={allowSentence(props.from, props.to, props.repository)}
      mark={<Icon name="shield" size="sm" color={colors.muted} />}
      testID="policy-card"
      actions={[
        {
          label: "Decline",
          variant: "quiet",
          disabled: card.busy,
          onPress: () =>
            card.send(policyProposalAction({ action: "decline", proposalId: props.proposalId })),
          testID: "policy-decline",
        },
        {
          label: "Allow",
          disabled: card.busy,
          onPress: () =>
            card.send(
              policyProposalAction({
                action: "confirm",
                proposalId: props.proposalId,
                policyVersion: props.policyVersion,
              }),
            ),
          testID: "policy-allow",
        },
      ]}
      footer={<CardProblem problem={card.problem} onRetry={card.retry} testID="policy-problem" />}
    >
      <View style={styles.lines}>
        {changeLines(props.from, props.to).map((line) => (
          <Text key={line.field} variant="sub" tone="muted">
            {`${line.label}: ${line.from} → ${line.to}`}
          </Text>
        ))}
      </View>
    </DecisionCard>
  );
}

const styles = StyleSheet.create({ lines: { gap: 2 } });
