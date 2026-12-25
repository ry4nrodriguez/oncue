/**
 * The mark beside a provider, harness or service by id, drawn from OnCue's own
 * neutral shapes in `@oncue/client` (never a third party's logo), and OnCue's
 * own mark.
 */
import { WORDMARK, WORDMARK_COLS, WORDMARK_ROWS } from "@oncue/client";
import { StyleSheet, View } from "react-native";
import { Path, Rect, Svg } from "react-native-svg";
import { useTheme } from "../theme/theme";
import { BRAND_MARKS, type BrandMarkId } from "./brand-marks";

export type { BrandMarkId };

/** The tile the design puts a mark on, at its three sizes. */
const TILE = {
  sm: { box: 22, radius: 6 },
  md: { box: 28, radius: 8 },
  lg: { box: 36, radius: 10 },
};

export function BrandMark(props: {
  readonly id: BrandMarkId;
  /** The mark's height and width bound, in points. */
  readonly size?: number;
  /** Draws the mark on the design's tile. */
  readonly tile?: keyof typeof TILE;
  readonly label?: string;
  /** The colour the mark takes instead of the text colour, such as a button's ink. */
  readonly color?: string;
}) {
  const { colors } = useTheme();
  const data = BRAND_MARKS[props.id];
  const tile = props.tile === undefined ? null : TILE[props.tile];
  const size = props.size ?? (tile === null ? 22 : Math.round(tile.box * 0.6));
  const mark = (
    <Svg
      width={size}
      height={size}
      viewBox={data.viewBox}
      preserveAspectRatio="xMidYMid meet"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {data.paths.map((path) => (
        <Path key={path.d} d={path.d} fill={props.color ?? colors.text} />
      ))}
    </Svg>
  );
  return (
    <View
      accessible={props.label !== undefined}
      accessibilityRole={props.label === undefined ? undefined : "image"}
      accessibilityLabel={props.label}
      testID={`brand-${props.id}`}
      style={
        tile === null
          ? null
          : [
              styles.tile,
              {
                width: tile.box,
                height: tile.box,
                borderRadius: tile.radius,
                backgroundColor: colors.surface2,
                borderColor: colors.line,
              },
            ]
      }
    >
      {mark}
    </View>
  );
}

/** OnCue's own mark: the orange square with the black ring. Orange appears nowhere else. */
export function OnCueMark(props: { readonly size?: number; readonly label?: string }) {
  const size = props.size ?? 28;
  return (
    <View
      accessible={props.label !== undefined}
      accessibilityRole={props.label === undefined ? undefined : "image"}
      accessibilityLabel={props.label}
      testID="oncue-mark"
    >
      <Svg width={size} height={size} viewBox="0 0 32 32">
        <Rect width={32} height={32} rx={8} fill="#F5520C" />
        <Path fill="#171717" d="M10 6h12v4H10zM6 10h4v12H6zm16 0h4v12h-4zM10 22h12v4H10z" />
      </Svg>
    </View>
  );
}

/**
 * The word "OnCue" in the web's own pixel letterforms (the client package's
 * bitmap), so the name reads the same on both. `cell` is one pixel's side,
 * a whole number of points so the cells meet without seams.
 */
export function Wordmark(props: { readonly cell?: number; readonly color: string }) {
  const cell = props.cell ?? 3;
  return (
    <View accessible accessibilityRole="image" accessibilityLabel="OnCue" testID="oncue-wordmark">
      <Svg
        width={WORDMARK_COLS * cell}
        height={WORDMARK_ROWS * cell}
        viewBox={`0 0 ${WORDMARK_COLS} ${WORDMARK_ROWS}`}
      >
        {WORDMARK.flatMap((cells, row) =>
          cells.map((inked, col) =>
            inked ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed bitmap, so the position is the identity.
              <Rect key={`${row}-${col}`} x={col} y={row} width={1} height={1} fill={props.color} />
            ) : null,
          ),
        )}
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
});
