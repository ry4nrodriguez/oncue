/**
 * An archived session is read-only (record 10), as on the web: in place of
 * the composer and any card that answers the agent, this says so and offers
 * Unarchive, after which the session takes messages again.
 */
import { useRequest } from "../../actions/use-request";
import { unarchiveSession } from "../../api/sessions";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { DecisionCard } from "../../ui/DecisionCard";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";

export function ArchivedNotice(props: {
  readonly sessionId: string;
  /** Called once the Worker has made the session active again. */
  readonly onUnarchived: () => void;
}) {
  const { api } = useServices();
  const { colors } = useTheme();
  const restore = useRequest(() => unarchiveSession(api, props.sessionId));
  const sending = restore.status === "sending";
  return (
    <DecisionCard
      title="This session is archived."
      mark={<Icon name="archive" size="sm" color={colors.muted} />}
      actions={[
        {
          label: sending ? "Unarchiving…" : "Unarchive",
          variant: "quiet",
          disabled: sending,
          testID: "unarchive-session",
          onPress: () => {
            void restore.run().then((result) => {
              if (result?.kind === "changed" && result.state === "active") {
                props.onUnarchived();
              }
            });
          },
        },
      ]}
      footer={<CardProblem problem={restore.problem} testID="unarchive-problem" />}
      testID="archived-notice"
    >
      <Text variant="sub" tone="muted">
        It's read-only. Unarchive it to send a message; the work resumes on a new sandbox.
      </Text>
    </DecisionCard>
  );
}
