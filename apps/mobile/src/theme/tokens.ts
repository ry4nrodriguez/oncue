/**
 * The phone's design tokens as typed values: colours in light and dark, the
 * type scale, spacing, radii, and shadows. Screens and components read them through `useTheme()`
 * (`theme.tsx`), never as raw values.
 */
import { Platform, type TextStyle } from "react-native";

export type Colors = {
  /** Every screen and sheet. */
  readonly bg: string;
  /** Things that float above the screen: the composer, cards, menus. */
  readonly elev: string;
  /** Code, chips, rows in grouped lists. */
  readonly surface: string;
  /** The selected pill, the segmented track, the switch's off track. */
  readonly surface2: string;
  readonly grouped: string;
  /** The person's own messages, a warm tint of the brand. */
  readonly bubble: string;
  /** The round buttons in the top bar. */
  readonly glass: string;
  readonly scrim: string;
  readonly line: string;
  readonly lineStrong: string;
  readonly text: string;
  readonly muted: string;
  /** Placeholders, times, and icons only. */
  readonly faint: string;
  /** The OnCue mark, never a control. */
  readonly accent: string;
  readonly accentText: string;
  readonly accentSoft: string;
  /** Send, Stop, and the main action on a card: black, white in dark mode. */
  readonly button: string;
  readonly buttonText: string;
  readonly attention: string;
  readonly attentionText: string;
  readonly attentionSoft: string;
  /** A result not opened yet. */
  readonly finished: string;
  readonly positive: string;
  readonly positiveStrong: string;
  readonly danger: string;
  readonly addBg: string;
  readonly delBg: string;
  readonly link: string;
  /** Code highlighting: keyword, string, function. */
  readonly syntaxKeyword: string;
  readonly syntaxString: string;
  readonly syntaxFunction: string;
};

export const LIGHT: Colors = {
  bg: "#ffffff",
  elev: "#ffffff",
  surface: "#f5f4f2",
  surface2: "#ecebe8",
  grouped: "#f4f3f1",
  bubble: "#f6efe9",
  glass: "rgba(255, 255, 255, 0.88)",
  scrim: "rgba(23, 22, 20, 0.28)",
  line: "#e7e5e1",
  lineStrong: "#d3d0cb",
  text: "#171615",
  muted: "#6b6965",
  faint: "#9a9792",
  accent: "#f5520c",
  accentText: "#c2410c",
  accentSoft: "rgba(245, 82, 12, 0.09)",
  button: "#1c1b1a",
  buttonText: "#ffffff",
  attention: "#f2b705",
  attentionText: "#8a6200",
  attentionSoft: "rgba(242, 183, 5, 0.18)",
  finished: "#2f6fed",
  positive: "#2e7d32",
  positiveStrong: "#34a853",
  danger: "#c4362b",
  addBg: "#e7f4e8",
  delBg: "#fcebe9",
  link: "#2f6fed",
  syntaxKeyword: "#a626a4",
  syntaxString: "#2e7d32",
  syntaxFunction: "#2f6fed",
};

export const DARK: Colors = {
  bg: "#121211",
  elev: "#1d1d1b",
  surface: "#1c1c1a",
  surface2: "#2a2a27",
  grouped: "#191918",
  bubble: "#2b2420",
  glass: "rgba(38, 38, 35, 0.86)",
  scrim: "rgba(0, 0, 0, 0.5)",
  line: "#2c2c29",
  lineStrong: "#44443f",
  text: "#edece9",
  muted: "#a09d97",
  faint: "#7a7873",
  accent: "#f5520c",
  accentText: "#ff8a52",
  accentSoft: "rgba(245, 82, 12, 0.16)",
  button: "#edece9",
  buttonText: "#151514",
  attention: "#f2c230",
  attentionText: "#f2c230",
  attentionSoft: "rgba(242, 194, 48, 0.18)",
  finished: "#6aa2ff",
  positive: "#6cc470",
  positiveStrong: "#34c759",
  danger: "#ef7568",
  addBg: "rgba(108, 196, 112, 0.14)",
  delBg: "rgba(239, 117, 104, 0.14)",
  link: "#6aa2ff",
  syntaxKeyword: "#d38cff",
  syntaxString: "#8fd694",
  syntaxFunction: "#7fb0ff",
};

/** The terminal is dark in both themes. */
export const TERMINAL = {
  bg: "#0f0f0e",
  text: "#e7e6e2",
  prompt: "#8fd694",
  dim: "#8b8983",
  warn: "#f2c230",
  keyRow: "#1b1b19",
  key: "#2c2c29",
} as const;

export type Shadows = { readonly bar: string; readonly card: string; readonly menu: string };

/** Only what floats casts a shadow: the bar's buttons, cards above the composer, menus and sheets. */
export const LIGHT_SHADOWS: Shadows = {
  bar: "0px 1px 2px rgba(23, 22, 20, 0.06), 0px 2px 8px rgba(23, 22, 20, 0.05)",
  card: "0px 2px 6px rgba(23, 22, 20, 0.06), 0px 10px 30px rgba(23, 22, 20, 0.09)",
  menu: "0px 12px 44px rgba(23, 22, 20, 0.18)",
};

export const DARK_SHADOWS: Shadows = {
  bar: "0px 1px 2px rgba(0, 0, 0, 0.4)",
  card: "0px 8px 30px rgba(0, 0, 0, 0.45)",
  menu: "0px 16px 50px rgba(0, 0, 0, 0.6)",
};

/** A fixed-width face every iPhone has; the design draws code in a monospace. */
export const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

/**
 * Seven sizes and two weights that matter, in the system font (SF Pro on the
 * phone). Letter spacing is the design's em values in points.
 */
export const TYPE = {
  /** Screen title. */
  title: { fontSize: 28, lineHeight: 34, fontWeight: "700", letterSpacing: -0.56 },
  /** Bar title. */
  nav: { fontSize: 17, lineHeight: 22, fontWeight: "600", letterSpacing: -0.17 },
  /** A row's title. */
  row: { fontSize: 17, lineHeight: 22, fontWeight: "400", letterSpacing: -0.17 },
  body: { fontSize: 16, lineHeight: 25, fontWeight: "400" },
  callout: { fontSize: 15, lineHeight: 20, fontWeight: "400" },
  /** A second line. */
  sub: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: "500" },
  mono: { fontFamily: MONO, fontSize: 13, lineHeight: 19, fontWeight: "400" },
  /** Code in a code box or a diff. */
  code: { fontFamily: MONO, fontSize: 12.5, lineHeight: 18, fontWeight: "400" },
} as const satisfies Record<string, TextStyle>;

export type TypeVariant = keyof typeof TYPE;

/** A 4-point grid; screens keep a 20-point side margin, cards and sheets 16. */
export const SPACE = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  /** The screen margin. */
  xl: 20,
  xxl: 32,
} as const;

/** Round where a thumb lands, softer where text sits. */
export const RADIUS = {
  code: 5,
  control: 14,
  card: 16,
  bubble: 20,
  dock: 24,
  composer: 26,
  sheet: 28,
  pill: 999,
} as const;

/** The top bar's height under the status bar, and the round buttons in it. */
export const BAR_HEIGHT = 50;
export const ROUND_SIZE = 44;
