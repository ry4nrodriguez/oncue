/**
 * A 40-point round button holding one icon: plain in the composer, black
 * (white in dark mode) for Send and Stop, grey for Send with nothing typed,
 * filled for a control that is on, and red ink for one that is refused.
 */
import { type ReactNode, useEffect, useRef } from "react";
import { Animated, Pressable, StyleSheet } from "react-native";
import { useTheme } from "../theme/theme";
import { Icon, type IconName } from "./Icon";
import { useReducedMotion } from "./motion";

export type IconButtonKind = "plain" | "send" | "stop" | "off" | "active" | "refused";

const DEFAULT_ICON: Record<IconButtonKind, IconName> = {
  plain: "plus",
  send: "send",
  stop: "stop",
  off: "send",
  active: "mic",
  refused: "micOff",
};

/** A slow fade there and back; under reduced motion it stands still. */
function Pulse(props: { readonly children: ReactNode }) {
  const reduced = useReducedMotion();
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    opacity.setValue(1);
    if (reduced) {
      return;
    }
    const fade = (toValue: number) =>
      Animated.timing(opacity, { toValue, duration: 700, useNativeDriver: true });
    const loop = Animated.loop(Animated.sequence([fade(0.35), fade(1)]));
    loop.start();
    return () => loop.stop();
  }, [opacity, reduced]);
  return <Animated.View style={{ opacity }}>{props.children}</Animated.View>;
}

export function IconButton(props: {
  readonly label: string;
  readonly kind?: IconButtonKind;
  readonly icon?: IconName;
  readonly onPress?: () => void;
  /** A smaller target for the copy button inside a code box. */
  readonly compact?: boolean;
  /** Said by a screen reader of a control that can be on. */
  readonly selected?: boolean;
  /** The icon fades in and out while what it turned on goes on. */
  readonly pulse?: boolean;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  const kind = props.kind ?? "plain";
  const icon = props.icon ?? DEFAULT_ICON[kind];
  const fill =
    kind === "send" || kind === "stop"
      ? colors.button
      : kind === "off" || kind === "active"
        ? colors.surface2
        : null;
  const ink =
    kind === "send" || kind === "stop"
      ? colors.buttonText
      : kind === "off"
        ? colors.faint
        : kind === "refused"
          ? colors.danger
          : colors.text;
  const disabled = kind === "off" || props.onPress === undefined;
  // The microphone keeps its size in every state; Send and Stop are smaller on their fill.
  const large = kind === "plain" || icon === "mic" || icon === "micOff";
  const glyph = (
    <Icon
      name={icon}
      size={icon === "stop" ? "xs" : large && !props.compact ? "md" : "sm"}
      color={ink}
    />
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{
        disabled,
        ...(props.selected === undefined ? {} : { selected: props.selected }),
      }}
      disabled={disabled}
      onPress={props.onPress}
      hitSlop={props.compact ? 7 : 2}
      testID={props.testID}
      style={({ pressed }) => [
        props.compact ? styles.compact : styles.box,
        fill === null ? null : { backgroundColor: fill },
        { opacity: pressed ? 0.7 : 1 },
      ]}
    >
      {props.pulse ? <Pulse>{glyph}</Pulse> : glyph}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  box: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  compact: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
});
