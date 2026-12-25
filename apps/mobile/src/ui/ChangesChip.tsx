/**
 * What a session changed, in numbers: "4 files +72 −3". It floats over the
 * timeline while a run works, and sits in the timeline as a card once it
 * ends. Opens the changes when the screen has somewhere to open them.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Icon } from "./Icon";
import { Text } from "./Text";

export function filesLabel(files: number): string {
  return `${files} ${files === 1 ? "file" : "files"}`;
}

export function ChangesChip(props: {
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  readonly variant?: "float" | "card";
  readonly onPress?: () => void;
}) {
  const { colors, shadows } = useTheme();
  const card = props.variant === "card";
  const label = `${filesLabel(props.files)}, ${props.additions} added, ${props.deletions} removed`;
  const body = (
    <>
      {card ? <Icon name="file" size="sm" color={colors.muted} /> : null}
      <Text variant="callout" style={card ? styles.grow : styles.small}>
        {filesLabel(props.files)}
      </Text>
      <Text variant="callout" tone="positive" style={[styles.number, card ? null : styles.small]}>
        {`+${props.additions}`}
      </Text>
      <Text variant="callout" tone="danger" style={[styles.number, card ? null : styles.small]}>
        {`−${props.deletions}`}
      </Text>
      {card && props.onPress !== undefined ? (
        <Icon name="chevronRight" size="xs" color={colors.muted} />
      ) : null}
    </>
  );
  const frame = card
    ? [styles.card, { borderColor: colors.line }]
    : [
        styles.float,
        { backgroundColor: colors.elev, borderColor: colors.line, boxShadow: shadows.bar },
      ];
  return props.onPress === undefined ? (
    <View style={frame} accessible accessibilityLabel={label} testID="changes-chip">
      {body}
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={props.onPress}
      style={({ pressed }) => [frame, { opacity: pressed ? 0.7 : 1 }]}
      testID="changes-chip"
    >
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  float: {
    height: 36,
    borderRadius: 18,
    paddingHorizontal: 14,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    alignSelf: "center",
  },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    paddingVertical: 12,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  grow: { flex: 1 },
  small: { fontSize: 14 },
  number: { fontVariant: ["tabular-nums"] },
});
