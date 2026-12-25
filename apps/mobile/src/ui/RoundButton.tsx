/**
 * The round glass buttons that float in the top bar and close sheets: 44
 * points, a translucent fill, a hairline, and the bar's soft shadow.
 */
import { Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/theme";
import { ROUND_SIZE } from "../theme/tokens";
import { Icon, type IconName } from "./Icon";

export function RoundButton(props: {
  readonly icon: IconName;
  /** Required: the button has no words of its own. */
  readonly label: string;
  readonly onPress: () => void;
  readonly testID?: string;
}) {
  const { colors, shadows } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [
        styles.round,
        {
          backgroundColor: colors.glass,
          borderColor: colors.line,
          boxShadow: shadows.bar,
          opacity: pressed ? 0.7 : 1,
        },
      ]}
    >
      <Icon name={props.icon} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  round: {
    width: ROUND_SIZE,
    height: ROUND_SIZE,
    borderRadius: ROUND_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
});
