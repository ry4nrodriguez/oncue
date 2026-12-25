/**
 * Words for something under way ("Working for 2m · Running npm test"), with
 * a soft band sweeping through the letters left to right every two seconds,
 * as the web's `.shimmer` does. The band is the surface's own colour laid
 * over the text at falling strengths, so it needs no masked gradient: pass
 * `surface` when the text sits on something other than the page. It stands
 * still under reduced motion.
 */
import { useEffect, useRef, useState } from "react";
import { Animated, Easing, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme/theme";
import { type Colors, TYPE, type TypeVariant } from "../theme/tokens";
import { useReducedMotion } from "./motion";

/** One sweep, as the web's two-second period. */
export const SWEEP_MS = 2000;

/** The band's strips from edge to centre and back: a soft edge without a gradient. */
const STRIPS = [0.12, 0.28, 0.42, 0.28, 0.12] as const;

export function Shimmer(props: {
  readonly children: string;
  readonly variant?: TypeVariant;
  readonly numberOfLines?: number;
  readonly tone?: "muted" | "text";
  readonly surface?: keyof Colors;
}) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  const sweep = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    sweep.setValue(0);
    if (reduced || width === 0) {
      return;
    }
    const loop = Animated.loop(
      Animated.timing(sweep, {
        toValue: 1,
        duration: SWEEP_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [sweep, reduced, width]);
  const band = Math.max(28, width * 0.35);
  const translateX = sweep.interpolate({ inputRange: [0, 1], outputRange: [-band, width] });
  const fill = colors[props.surface ?? "bg"];
  return (
    <View
      style={styles.clip}
      onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
    >
      <Text
        numberOfLines={props.numberOfLines ?? 1}
        style={[TYPE[props.variant ?? "callout"], { color: colors[props.tone ?? "muted"] }]}
      >
        {props.children}
      </Text>
      {reduced || width === 0 ? null : (
        <Animated.View
          pointerEvents="none"
          style={[styles.band, { width: band, transform: [{ translateX }] }]}
          testID="shimmer-band"
        >
          {STRIPS.map((strength, index) => (
            <View
              // biome-ignore lint/suspicious/noArrayIndexKey: the strips never change order.
              key={index}
              style={[styles.strip, { backgroundColor: fill, opacity: strength }]}
            />
          ))}
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: "hidden", alignSelf: "flex-start", maxWidth: "100%" },
  band: { position: "absolute", top: 0, bottom: 0, left: 0, flexDirection: "row" },
  strip: { flex: 1 },
});
