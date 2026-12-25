/**
 * The pinned top bar: round buttons high under the status bar, a title
 * between them, and the screen's colour fading out beneath, so content
 * scrolls up under the bar and disappears behind its buttons. It floats over
 * the screen; a scrolling view pads its top by `useTopBarInset()`.
 */
import { type ReactNode, useContext } from "react";
import { StyleSheet, View } from "react-native";
import { type EdgeInsets, SafeAreaInsetsContext } from "react-native-safe-area-context";
import { useTheme } from "../theme/theme";
import { BAR_HEIGHT, ROUND_SIZE, SPACE } from "../theme/tokens";
import { Text } from "./Text";

const NO_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/** The device's safe-area insets, or none where no provider is mounted (a component test). */
export function useInsets(): EdgeInsets {
  return useContext(SafeAreaInsetsContext) ?? NO_INSETS;
}

/** How far a screen's scrolling content starts below the top of the screen. */
export function useTopBarInset(): number {
  return useInsets().top + BAR_HEIGHT;
}

/** How far the fade reaches below the bar, and how much of it is the fade itself. */
const FADE_BELOW = 8;
const FADE_LENGTH = 20;
/** Bands of 2 points each: thin enough to read as one fade. */
const FADE_STEPS = 10;

/** A `#rrggbb` colour with an alpha, so the fade ends in the screen's own colour, not grey. */
export function withAlpha(hex: string, alpha: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

/**
 * The fade under the bar as stacked bands of the screen's colour, from
 * nearly opaque to nearly clear. A CSS gradient on `backgroundImage` draws
 * nothing in Expo Go, which left the timeline showing through the title.
 */
export function fadeSteps(): readonly number[] {
  return Array.from({ length: FADE_STEPS }, (_, index) =>
    Number((1 - (index + 0.5) / FADE_STEPS).toFixed(2)),
  );
}

export function TopBar(props: {
  readonly left?: ReactNode;
  readonly right?: ReactNode;
  readonly title?: string;
  readonly subtitle?: string | null;
  /** Centres the title, as on the sessions list; a session screen keeps it beside the back button. */
  readonly centred?: boolean;
  /** Replaces the title with something of the screen's own, such as the OnCue mark and name. */
  readonly children?: ReactNode;
}) {
  const { colors } = useTheme();
  const insets = useInsets();
  const height = insets.top + BAR_HEIGHT;
  const solidHeight = height + FADE_BELOW - FADE_LENGTH;
  const step = FADE_LENGTH / FADE_STEPS;
  return (
    <View style={[styles.bar, { height, paddingTop: insets.top }]} testID="top-bar">
      <View pointerEvents="none" style={styles.fade} testID="top-bar-fade">
        <View style={{ height: solidHeight, backgroundColor: colors.bg }} />
        {fadeSteps().map((alpha) => (
          <View
            key={alpha}
            style={{ height: step, backgroundColor: withAlpha(colors.bg, alpha) }}
          />
        ))}
      </View>
      <View style={styles.row}>
        {props.left ?? (props.centred ? <View style={styles.spacer} /> : null)}
        <View
          style={[styles.title, props.centred ? styles.centred : null]}
          accessible={props.title !== undefined && props.children === undefined}
          accessibilityRole="header"
        >
          {props.children ??
            (props.title === undefined ? null : (
              <>
                <Text variant="nav" numberOfLines={1}>
                  {props.title}
                </Text>
                {props.subtitle == null ? null : (
                  <Text variant="sub" tone="muted" numberOfLines={1}>
                    {props.subtitle}
                  </Text>
                )}
              </>
            ))}
        </View>
        {props.right ?? (props.centred ? <View style={styles.spacer} /> : null)}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 5 },
  fade: { position: "absolute", top: 0, left: 0, right: 0 },
  row: {
    height: BAR_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: SPACE.lg,
  },
  title: { flex: 1, minWidth: 0 },
  centred: { alignItems: "center" },
  spacer: { width: ROUND_SIZE },
});
