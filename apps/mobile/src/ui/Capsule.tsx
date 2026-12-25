/**
 * The top-right capsule on a session screen: the context ring (how full the
 * model's window is) and the session's more button, side by side in one
 * glass pill. Either half is left out when the screen has nothing for it.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { Circle, Svg } from "react-native-svg";
import { useTheme } from "../theme/theme";
import { ROUND_SIZE } from "../theme/tokens";
import { Icon } from "./Icon";

const RING_RADIUS = 11;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/** How much of the ring's length is drawn for a share between 0 and 100. */
export function ringDash(percent: number): string {
  const share = Math.min(100, Math.max(0, percent)) / 100;
  return `${(share * RING_LENGTH).toFixed(1)} ${RING_LENGTH.toFixed(1)}`;
}

export function ContextRing(props: { readonly percent: number }) {
  const { colors } = useTheme();
  return (
    <Svg width={30} height={30} viewBox="0 0 30 30">
      <Circle
        cx={15}
        cy={15}
        r={RING_RADIUS}
        fill="none"
        stroke={colors.surface2}
        strokeWidth={3}
      />
      <Circle
        cx={15}
        cy={15}
        r={RING_RADIUS}
        fill="none"
        stroke={colors.text}
        strokeWidth={3}
        strokeLinecap="round"
        strokeDasharray={ringDash(props.percent)}
        transform="rotate(-90 15 15)"
      />
    </Svg>
  );
}

export function Capsule(props: {
  /** The share of the context window in use, or `null` while unknown. */
  readonly contextPercent: number | null;
  readonly onContext?: () => void;
  readonly onMore?: () => void;
}) {
  const { colors, shadows } = useTheme();
  const ring = props.contextPercent;
  if (ring === null && props.onMore === undefined) {
    return null;
  }
  const contextLabel = ring === null ? "" : `Context, ${Math.round(ring)}% used`;
  return (
    <View
      style={[
        styles.capsule,
        { backgroundColor: colors.glass, borderColor: colors.line, boxShadow: shadows.bar },
      ]}
      testID="capsule"
    >
      {ring === null ? null : props.onContext === undefined ? (
        <View style={styles.slot} accessible accessibilityLabel={contextLabel}>
          <ContextRing percent={ring} />
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={contextLabel}
          onPress={props.onContext}
          style={styles.slot}
        >
          <ContextRing percent={ring} />
        </Pressable>
      )}
      {props.onMore === undefined ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Session menu"
          onPress={props.onMore}
          style={styles.slot}
        >
          <Icon name="more" />
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  capsule: {
    height: ROUND_SIZE,
    borderRadius: ROUND_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 4,
  },
  slot: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
});
