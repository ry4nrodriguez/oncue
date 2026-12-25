/**
 * Text in one of the design's seven sizes and a theme colour, so a screen
 * never spells a font size or a hex value.
 */
import type { ReactNode } from "react";
import { Text as NativeText, type TextProps as NativeTextProps } from "react-native";
import { useTheme } from "../theme/theme";
import { type Colors, TYPE, type TypeVariant } from "../theme/tokens";

export type Tone = keyof Pick<
  Colors,
  | "text"
  | "muted"
  | "faint"
  | "danger"
  | "positive"
  | "attentionText"
  | "accentText"
  | "link"
  | "finished"
  | "buttonText"
>;

export type TextProps = NativeTextProps & {
  readonly variant?: TypeVariant;
  readonly tone?: Tone;
  /** Semibold, the second weight that matters. */
  readonly strong?: boolean;
  readonly children?: ReactNode;
};

export function Text({ variant = "body", tone = "text", strong, style, ...rest }: TextProps) {
  const { colors } = useTheme();
  return (
    <NativeText
      {...rest}
      style={[TYPE[variant], { color: colors[tone] }, strong ? { fontWeight: "600" } : null, style]}
    />
  );
}
