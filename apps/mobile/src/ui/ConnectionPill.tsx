/**
 * The phone's link to OnCue, in a small pill under the top bar. It shows only
 * while the link is down: a live link shows nothing. It is about the phone,
 * never about the agent, which keeps working.
 */
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Icon } from "./Icon";
import { Text } from "./Text";

export type PillState = "live" | "reconnecting" | "offline";

export function ConnectionPill(props: {
  readonly state: PillState;
  /** The words on the pill: "Reconnecting", or "Offline · saved copy". */
  readonly label: string;
  /** What a screen reader hears after the label. */
  readonly hint: string;
  readonly testID?: string;
}) {
  const { colors, shadows } = useTheme();
  if (props.state === "live") {
    return null;
  }
  return (
    <View
      style={[
        styles.pill,
        { backgroundColor: colors.elev, borderColor: colors.line, boxShadow: shadows.bar },
      ]}
      accessible
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      accessibilityLabel={`Connection: ${props.label}. ${props.hint}`}
      testID={props.testID}
    >
      {props.state === "reconnecting" ? (
        <ActivityIndicator size="small" color={colors.muted} style={styles.spinner} />
      ) : (
        <Icon name="offline" size="xs" color={colors.text} />
      )}
      <Text variant="sub" style={styles.label}>
        {props.label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    height: 32,
    borderRadius: 16,
    paddingHorizontal: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    alignSelf: "center",
  },
  spinner: { transform: [{ scale: 0.8 }] },
  label: { fontWeight: "500" },
});
