/**
 * The card that waits above the composer when a session needs the person: a
 * yellow dot and the question, whatever the question shows (the whole
 * command, the choices), and the answers side by side, the main one black.
 * A card about something that broke puts its own mark where the dot is, and
 * anything under the answers (a quieter answer, why one was refused) goes in
 * `footer`.
 */
import type { ReactNode } from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import { useTheme } from "../theme/theme";
import { RADIUS } from "../theme/tokens";
import { Button, type ButtonVariant } from "./Button";
import { StatusMark } from "./StatusMark";
import { Text } from "./Text";

export type DecisionAction = {
  readonly label: string;
  readonly onPress: () => void;
  readonly variant?: ButtonVariant;
  readonly disabled?: boolean;
  readonly testID?: string;
};

export function DecisionCard(props: {
  readonly title: string;
  /** In place of the yellow dot. */
  readonly mark?: ReactNode;
  /** A muted word at the title's end: the kind of step asked about. */
  readonly trailing?: string;
  readonly children?: ReactNode;
  readonly actions?: readonly DecisionAction[];
  readonly footer?: ReactNode;
  readonly style?: ViewStyle;
  readonly testID?: string;
}) {
  const { colors, shadows } = useTheme();
  return (
    <View
      style={[
        styles.dock,
        { backgroundColor: colors.elev, borderColor: colors.line, boxShadow: shadows.card },
        props.style,
      ]}
      testID={props.testID}
    >
      <View style={styles.head}>
        {props.mark ?? <StatusMark kind="needs_you" />}
        <Text variant="body" strong style={styles.title} accessibilityRole="header">
          {props.title}
        </Text>
        {props.trailing === undefined ? null : (
          <Text variant="sub" tone="muted">
            {props.trailing}
          </Text>
        )}
      </View>
      {props.children ?? null}
      {props.actions === undefined || props.actions.length === 0 ? null : (
        <View style={styles.actions}>
          {props.actions.map((action) => (
            <View key={action.label} style={styles.action}>
              <Button
                label={action.label}
                onPress={action.onPress}
                variant={action.variant ?? "primary"}
                disabled={action.disabled === true}
                {...(action.testID === undefined ? {} : { testID: action.testID })}
                full
              />
            </View>
          ))}
        </View>
      )}
      {props.footer ?? null}
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    borderRadius: RADIUS.dock,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 12,
  },
  head: { flexDirection: "row", alignItems: "center", gap: 10 },
  title: { flex: 1, lineHeight: 22 },
  actions: { flexDirection: "row", gap: 8 },
  action: { flex: 1 },
});
