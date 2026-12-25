/**
 * The design's buttons. Primary is black, white in dark mode, for the one
 * main action; quiet is grey for the other choice; outline and danger sit on
 * the screen without a fill. Orange is never a control.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import type { Colors } from "../theme/tokens";
import { BrandMark, type BrandMarkId } from "./BrandMark";
import { Icon, type IconName } from "./Icon";
import { Text, type Tone } from "./Text";

export type ButtonVariant = "primary" | "quiet" | "outline" | "danger" | "link";

function paintOf(variant: ButtonVariant, colors: Colors) {
  switch (variant) {
    case "primary":
      return {
        fill: colors.button,
        border: null,
        tone: "buttonText" as Tone,
        ink: colors.buttonText,
      };
    case "quiet":
      return { fill: colors.surface2, border: null, tone: "text" as Tone, ink: colors.text };
    case "outline":
      return { fill: null, border: colors.lineStrong, tone: "text" as Tone, ink: colors.text };
    case "danger":
      return { fill: null, border: colors.lineStrong, tone: "danger" as Tone, ink: colors.danger };
    case "link":
      return { fill: null, border: null, tone: "link" as Tone, ink: colors.link };
  }
}

export function Button(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly variant?: ButtonVariant;
  readonly size?: "md" | "sm";
  /** Fills the width it is given. */
  readonly full?: boolean;
  readonly icon?: IconName;
  /** A mark before the label, in the button's ink, as on a sign-in button. */
  readonly brand?: BrandMarkId;
  readonly disabled?: boolean;
  readonly accessibilityHint?: string;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  const variant = props.variant ?? "primary";
  const small = props.size === "sm";
  const paint = paintOf(variant, colors);
  const link = variant === "link";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [
        link ? styles.link : small ? styles.small : styles.medium,
        props.full ? styles.full : null,
        paint.fill === null ? null : { backgroundColor: paint.fill },
        paint.border === null ? null : { borderWidth: 1, borderColor: paint.border },
        { opacity: props.disabled ? 0.4 : pressed ? 0.7 : 1 },
      ]}
    >
      <View style={styles.inner}>
        {props.icon === undefined ? null : (
          <Icon name={props.icon} size={small ? "xs" : "sm"} color={paint.ink} />
        )}
        {props.brand === undefined ? null : (
          <BrandMark id={props.brand} size={small ? 14 : 18} color={paint.ink} />
        )}
        <Text
          variant={small ? "callout" : "body"}
          tone={paint.tone}
          style={link ? styles.linkLabel : styles.label}
          numberOfLines={1}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  medium: {
    height: 48,
    borderRadius: 24,
    paddingHorizontal: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  small: {
    height: 38,
    borderRadius: 19,
    paddingHorizontal: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  link: { alignItems: "center", justifyContent: "center" },
  full: { alignSelf: "stretch" },
  inner: { flexDirection: "row", alignItems: "center", gap: 8 },
  label: { fontWeight: "600" },
  linkLabel: { fontWeight: "500" },
});
