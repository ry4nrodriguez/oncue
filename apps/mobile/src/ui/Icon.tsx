/**
 * The design's line icons: 1.8-point strokes on a 24-point grid, drawn with
 * react-native-svg so the phone draws the same shapes on
 * iOS and Android alike. Each icon means one thing everywhere.
 */
import { Circle, Path, Rect, Svg } from "react-native-svg";
import { useTheme } from "../theme/theme";

type Shape =
  | { readonly path: string; readonly fill?: true }
  | { readonly circle: readonly [cx: number, cy: number, r: number]; readonly fill?: true }
  | {
      readonly rect: readonly [x: number, y: number, width: number, height: number, rx: number];
      readonly fill?: true;
    };

const p = (path: string): Shape => ({ path });
const c = (cx: number, cy: number, r: number): Shape => ({ circle: [cx, cy, r] });
const r = (x: number, y: number, width: number, height: number, rx: number): Shape => ({
  rect: [x, y, width, height, rx],
});

const ICONS = {
  back: [p("M15 5l-7 7 7 7")],
  close: [p("M6 6l12 12M18 6L6 18")],
  chevronRight: [p("M9 6l6 6-6 6")],
  chevronDown: [p("M6 9l6 6 6-6")],
  chevronUp: [p("M6 15l6-6 6 6")],
  /** A row that opens a choice. */
  upDown: [p("M8 9l4-4 4 4M8 15l4 4 4-4")],
  plus: [p("M12 5v14M5 12h14")],
  send: [p("M12 19V5M6 11l6-6 6 6")],
  stop: [{ rect: [6, 6, 12, 12, 2], fill: true }],
  mic: [r(9, 3, 6, 11, 3), p("M5 11a7 7 0 0 0 14 0M12 18v3")],
  /** The microphone is off for the app. */
  micOff: [r(9, 3, 6, 11, 3), p("M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16")],
  more: [
    { circle: [5, 12, 1.7], fill: true },
    { circle: [12, 12, 1.7], fill: true },
    { circle: [19, 12, 1.7], fill: true },
  ],
  menu: [p("M4 9h16M4 15h10")],
  check: [p("M5 12.5l4.5 4.5L19 7.5")],
  folder: [p("M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z")],
  camera: [p("M4 8h3l2-3h6l2 3h3v11H4z"), c(12, 13, 3.5)],
  photo: [r(3, 4, 18, 16, 3), c(9, 10, 2), p("M21 16l-5-5-9 9")],
  attach: [p("M20 11l-8 8a5 5 0 0 1-7-7l8-8a3.5 3.5 0 0 1 5 5l-8 8a2 2 0 0 1-3-3l7-7")],
  file: [p("M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"), p("M14 3v5h5")],
  terminal: [r(3, 4, 18, 16, 3), p("M7 9l3 3-3 3M13 15h4")],
  read: [p("M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2z"), p("M8 7h6")],
  edit: [p("M12 20h8"), p("M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z")],
  search: [c(11, 11, 6.5), p("M20 20l-4.2-4.2")],
  globe: [c(12, 12, 9), p("M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18")],
  branch: [c(6, 5, 2), c(6, 19, 2), c(18, 7, 2), p("M6 7v10M18 9a6 6 0 0 1-6 6H8")],
  pullRequest: [
    c(6, 6, 2),
    c(6, 18, 2),
    c(18, 18, 2),
    p("M6 8v8M18 16V9a3 3 0 0 0-3-3h-4M13 4l-2 2 2 2"),
  ],
  sandbox: [p("M12 3l8 4.5v9L12 21l-8-4.5v-9z"), p("M4 7.5l8 4.5 8-4.5M12 12v9")],
  agents: [c(9, 8, 3), p("M3 20a6 6 0 0 1 12 0"), c(17, 9, 2.5), p("M15.5 14.2A5 5 0 0 1 21 19")],
  preview: [r(3, 4, 18, 16, 3), p("M3 9h18")],
  shield: [p("M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z")],
  key: [c(8, 15, 4), p("M11 12l9-9M17 6l3 3")],
  copy: [r(8, 8, 12, 12, 2), p("M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2")],
  refresh: [p("M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7")],
  external: [p("M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4")],
  lock: [r(5, 11, 14, 9, 2), p("M8 11V8a4 4 0 0 1 8 0v3")],
  offline: [
    p("M3 3l18 18"),
    p("M7 18h10a4 4 0 0 0 1.5-7.7A6 6 0 0 0 8.4 7.6M5.3 10.3A4 4 0 0 0 7 18"),
  ],
  archive: [r(3, 4, 18, 5, 1.5), p("M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4")],
  settings: [
    c(12, 12, 3),
    p(
      "M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1",
    ),
  ],
  pin: [p("M9 4h6l-1 6 3 3H7l3-3z"), p("M12 13v7")],
  trash: [p("M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13")],
  user: [c(12, 9, 3.5), p("M5 20a7 7 0 0 1 14 0")],
  signOut: [p("M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4"), p("M14 8l4 4-4 4M18 12H9")],
  bell: [p("M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"), p("M10 20a2 2 0 0 0 4 0")],
  appearance: [c(12, 12, 8), { path: "M12 4a8 8 0 0 0 0 16z", fill: true }],
  harness: [
    p("M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"),
  ],
  list: [p("M4 6h16M4 12h16M4 18h10")],
  usage: [p("M4 20h16M7 16v-5M12 16V6M17 16v-8")],
  chat: [p("M4 5h16v11H10l-4 4v-4H4z"), p("M8 9h8M8 12h5")],
  later: [c(12, 12, 8.5), p("M12 7.5V12l3 2")],
} as const satisfies Record<string, readonly Shape[]>;

export type IconName = keyof typeof ICONS;

export const ICON_NAMES = Object.keys(ICONS) as readonly IconName[];

/** The design's four sizes: 22 by default, 18 small, 15 extra small, 26 large. */
const SIZES = { md: 22, sm: 18, xs: 15, lg: 26 } as const;

export type IconSize = keyof typeof SIZES;

export function Icon(props: {
  readonly name: IconName;
  readonly size?: IconSize;
  readonly color?: string;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  const size = props.size ?? "md";
  const colour = props.color ?? colors.text;
  // The smallest size draws a slightly heavier line so it holds its weight.
  const strokeWidth = size === "xs" ? 2 : 1.8;
  return (
    <Svg
      width={SIZES[size]}
      height={SIZES[size]}
      viewBox="0 0 24 24"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={props.testID ?? `icon-${props.name}`}
    >
      {(ICONS[props.name] as readonly Shape[]).map((shape, index) => {
        const paint =
          shape.fill === true
            ? { fill: colour, stroke: "none" }
            : {
                fill: "none",
                stroke: colour,
                strokeWidth,
                strokeLinecap: "round" as const,
                strokeLinejoin: "round" as const,
              };
        if ("path" in shape) {
          // biome-ignore lint/suspicious/noArrayIndexKey: an icon's shapes never move.
          return <Path key={index} d={shape.path} {...paint} />;
        }
        if ("circle" in shape) {
          const [cx, cy, radius] = shape.circle;
          // biome-ignore lint/suspicious/noArrayIndexKey: an icon's shapes never move.
          return <Circle key={index} cx={cx} cy={cy} r={radius} {...paint} />;
        }
        const [x, y, width, height, rx] = shape.rect;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: an icon's shapes never move.
          <Rect key={index} x={x} y={y} width={width} height={height} rx={rx} {...paint} />
        );
      })}
    </Svg>
  );
}
