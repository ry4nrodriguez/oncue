/**
 * A session's status as a small mark, never a word in the row: the 3×3 dot
 * matrix with a trail running round it while a run works, a plain yellow dot
 * when it needs the person, a blue dot for a result not opened yet, a red dot
 * for a failure not opened yet, and nothing once seen and settled. The words
 * are its accessibility label.
 */
import { useEffect, useMemo, useRef } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { useReducedMotion } from "./motion";

export type MarkKind = "working" | "needs_you" | "new" | "failed" | "none";

/** One lap of the trail, as in the design's 1.2-second animation. */
export const TRAIL_MS = 1200;

/** The ring's order round the matrix, by cell (row by row, 0 to 8); the centre never lights. */
export const TRAIL_ORDER = [0, 1, 2, 5, 8, 7, 6, 3] as const;

const DIM = 0.22;

/** The design's keyframes for one dot: lit, then fading, then dim for the rest of the lap. */
function trailOpacity(x: number): number {
  if (x < 0.3) {
    return 1 - (x / 0.3) * 0.45;
  }
  if (x < 0.6) {
    return 0.55 - ((x - 0.3) / 0.3) * (0.55 - DIM);
  }
  return DIM;
}

/**
 * A dot's opacity across a lap that starts `delay` (a fraction of the lap)
 * after the first dot's, as interpolation points for one shared clock.
 */
export function trailInterpolation(delay: number): {
  inputRange: number[];
  outputRange: number[];
} {
  const at = (phase: number) => trailOpacity((((phase - delay) % 1) + 1) % 1);
  const points = new Set([0, 1, delay, (delay + 0.3) % 1, (delay + 0.6) % 1]);
  // The lap restarts at full brightness: a step from dim to lit just before `delay`.
  if (delay > 0) {
    points.add(delay - 0.0001);
  }
  const inputRange = [...points].sort((a, b) => a - b);
  return {
    inputRange,
    outputRange: inputRange.map((phase) =>
      phase === delay - 0.0001 ? DIM : phase === 1 ? at(1 - 1e-9) : at(phase),
    ),
  };
}

function WorkingMatrix(props: { readonly colour: string; readonly big: boolean }) {
  const reduced = useReducedMotion();
  const clock = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduced) {
      clock.stopAnimation();
      return;
    }
    const lap = Animated.loop(
      Animated.timing(clock, {
        toValue: 1,
        duration: TRAIL_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    lap.start();
    return () => lap.stop();
  }, [clock, reduced]);
  const opacities = useMemo(
    () =>
      Array.from({ length: 9 }, (_, cell) => {
        const step = (TRAIL_ORDER as readonly number[]).indexOf(cell);
        if (step === -1) {
          return DIM;
        }
        // Standing still, only the first dot is lit, as the design's reduced-motion rule draws it.
        if (reduced) {
          return step === 0 ? 1 : DIM;
        }
        return clock.interpolate(trailInterpolation((step * 150) / TRAIL_MS));
      }),
    [clock, reduced],
  );
  return (
    <View style={[styles.matrix, props.big ? styles.big : null]} testID="mark-working-matrix">
      {opacities.map((opacity, cell) => (
        <Animated.View
          // biome-ignore lint/suspicious/noArrayIndexKey: the nine cells never move.
          key={cell}
          style={[styles.cell, { backgroundColor: props.colour, opacity }]}
        />
      ))}
    </View>
  );
}

export function StatusMark(props: {
  readonly kind: MarkKind;
  /** What a screen reader hears; the mark itself has no words. */
  readonly label?: string;
  /** The larger matrix used beside the line that says what a run is doing. */
  readonly big?: boolean;
}) {
  const { colors } = useTheme();
  const { kind } = props;
  const dot =
    kind === "needs_you"
      ? { size: 9, colour: colors.attention }
      : kind === "new"
        ? { size: 8, colour: colors.finished }
        : kind === "failed"
          ? { size: 8, colour: colors.danger }
          : null;
  return (
    <View
      style={styles.box}
      accessible={props.label !== undefined}
      accessibilityLabel={props.label}
      testID={`mark-${kind}`}
    >
      {kind === "working" ? <WorkingMatrix colour={colors.muted} big={props.big === true} /> : null}
      {dot === null ? null : (
        <View
          style={{
            width: dot.size,
            height: dot.size,
            borderRadius: dot.size / 2,
            backgroundColor: dot.colour,
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { width: 18, height: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  matrix: { width: 16, height: 16, flexDirection: "row", flexWrap: "wrap", gap: 2 },
  big: { transform: [{ scale: 1.35 }] },
  cell: { width: 4, height: 4, borderRadius: 1.2 },
});
