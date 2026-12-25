/**
 * An on and off switch. The platform's own switch is the design's shape on
 * an iPhone (51 by 31), so it is used with the design's colours rather than
 * redrawn.
 */
import { Switch } from "react-native";
import { useTheme } from "../theme/theme";

export function Toggle(props: {
  readonly value: boolean;
  readonly onChange: (value: boolean) => void;
  /** What the switch turns on, since it has no words of its own. */
  readonly label: string;
  readonly disabled?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <Switch
      accessibilityLabel={props.label}
      value={props.value}
      onValueChange={props.onChange}
      disabled={props.disabled}
      trackColor={{ false: colors.surface2, true: colors.positiveStrong }}
      ios_backgroundColor={colors.surface2}
      thumbColor="#ffffff"
    />
  );
}
