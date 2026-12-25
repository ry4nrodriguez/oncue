/**
 * A small grey chip for a choice already made: a repository, a model and its
 * effort. Pressable when it opens a picker.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export function Chip(props: {
  readonly label: string;
  /** A second, quieter word: "Opus 5.5 High". */
  readonly detail?: string;
  readonly icon?: IconName;
  readonly onPress?: () => void;
}) {
  const { colors } = useTheme();
  const body = (
    <>
      {props.icon === undefined ? null : <Icon name={props.icon} size="xs" color={colors.text} />}
      <Text variant="callout" style={styles.label} numberOfLines={1}>
        {props.label}
        {props.detail === undefined ? null : (
          <Text variant="callout" tone="muted" style={styles.label}>
            {` ${props.detail}`}
          </Text>
        )}
      </Text>
    </>
  );
  const label = props.detail === undefined ? props.label : `${props.label}, ${props.detail}`;
  return props.onPress === undefined ? (
    <View
      style={[styles.chip, { backgroundColor: colors.surface }]}
      accessible
      accessibilityLabel={label}
    >
      {body}
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.chip,
        { backgroundColor: colors.surface, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: {
    height: 34,
    borderRadius: 17,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    alignSelf: "flex-start",
  },
  label: { fontSize: 14 },
});
