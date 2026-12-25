/**
 * The one line a turn's work folds behind ("Worked for 3m 12s · 14 steps"),
 * with a chevron that points down while it is open.
 */
import { Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/theme";
import { Icon } from "./Icon";
import { Shimmer } from "./Shimmer";
import { Text } from "./Text";

/** `live` sweeps the shimmer through the line, for a turn still at work. */
export function Fold(props: {
  readonly label: string;
  readonly open: boolean;
  readonly onPress: () => void;
  readonly live?: boolean;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.open }}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [styles.fold, { opacity: pressed ? 0.6 : 1 }]}
    >
      {props.live === true ? (
        <Shimmer variant="callout" tone="text">
          {props.label}
        </Shimmer>
      ) : (
        <Text variant="callout" tone="muted" numberOfLines={1}>
          {props.label}
        </Text>
      )}
      <Icon name={props.open ? "chevronDown" : "chevronRight"} size="xs" color={colors.muted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fold: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
});
