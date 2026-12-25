import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { RADIUS, SPACE } from "../theme/tokens";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";

/** Empty and stopped panes: a title and one sentence, centred and quiet. */
export function EmptyState(props: { readonly title: string; readonly sentence: string }) {
  return (
    <View style={styles.empty} accessible accessibilityLabel={`${props.title}. ${props.sentence}`}>
      <Text variant="nav" style={styles.centre}>
        {props.title}
      </Text>
      <Text variant="callout" tone="muted" style={[styles.centre, styles.sentence]}>
        {props.sentence}
      </Text>
    </View>
  );
}

/** A note above a list: what is wrong or missing, and what to do about it. */
export function Banner(props: {
  readonly title: string;
  readonly sentence: string;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly tone?: "neutral" | "caution";
}) {
  const { colors } = useTheme();
  const caution = props.tone === "caution";
  return (
    <View
      style={[styles.notice, { backgroundColor: caution ? colors.attentionSoft : colors.surface }]}
      accessibilityRole="summary"
    >
      <Text variant="callout" strong>
        {props.title}
      </Text>
      <Text variant="callout" tone="muted">
        {props.sentence}
      </Text>
      {props.action === undefined ? null : (
        <View style={styles.action}>
          <Button
            label={props.action.label}
            onPress={props.action.onPress}
            variant="quiet"
            size="sm"
          />
        </View>
      )}
    </View>
  );
}

export function Screen(props: { readonly children: ReactNode }) {
  const { colors } = useTheme();
  return <View style={[styles.screen, { backgroundColor: colors.bg }]}>{props.children}</View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  empty: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: SPACE.xxl,
    gap: SPACE.xs,
  },
  centre: { textAlign: "center" },
  sentence: { maxWidth: 320 },
  notice: {
    marginHorizontal: SPACE.lg,
    marginTop: SPACE.sm,
    padding: 14,
    borderRadius: RADIUS.card,
    gap: SPACE.xxs,
  },
  action: { flexDirection: "row", marginTop: SPACE.sm },
});
