/**
 * A filter above the session list ("All", "Needs you 2", "Working 3"): grey
 * when chosen, and amber with a yellow dot for the one that asks for the
 * person. A filter is a tab, so a screen reader hears which one is on.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Text } from "./Text";

export function Count(props: { readonly value: number; readonly needsYou?: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.count,
        { backgroundColor: props.needsYou ? colors.attentionSoft : colors.surface2 },
      ]}
    >
      <Text
        variant="caption"
        tone={props.needsYou ? "attentionText" : "muted"}
        style={styles.countText}
      >
        {String(props.value)}
      </Text>
    </View>
  );
}

export function FilterPill(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly count?: number;
  /** The "Needs you" filter, drawn in the attention colour. */
  readonly needsYou?: boolean;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected: props.selected }}
      accessibilityLabel={
        props.count === undefined ? props.label : `${props.label}, ${props.count}`
      }
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [
        styles.pill,
        props.selected ? { backgroundColor: colors.surface2 } : null,
        { opacity: pressed ? 0.7 : 1 },
      ]}
    >
      {props.needsYou ? <View style={[styles.dot, { backgroundColor: colors.attention }]} /> : null}
      <Text
        variant="callout"
        tone={props.selected ? "text" : props.needsYou ? "attentionText" : "muted"}
        strong={props.selected}
      >
        {props.label}
      </Text>
      {props.count === undefined ? null : (
        <Count value={props.count} needsYou={props.needsYou === true} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    height: 36,
    borderRadius: 18,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  count: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  countText: { fontWeight: "600", fontVariant: ["tabular-nums"] },
});
