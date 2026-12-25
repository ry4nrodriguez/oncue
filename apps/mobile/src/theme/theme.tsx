/**
 * The theme a component reads: the system's appearance, unless a subtree
 * pins one (the development gallery's light and dark switch does).
 */
import { createContext, type ReactNode, useContext } from "react";
import { useColorScheme } from "react-native";
import { type Colors, DARK, DARK_SHADOWS, LIGHT, LIGHT_SHADOWS, type Shadows } from "./tokens";

export type Scheme = "light" | "dark";

export type Theme = {
  readonly scheme: Scheme;
  readonly colors: Colors;
  readonly shadows: Shadows;
};

export const LIGHT_THEME: Theme = { scheme: "light", colors: LIGHT, shadows: LIGHT_SHADOWS };
export const DARK_THEME: Theme = { scheme: "dark", colors: DARK, shadows: DARK_SHADOWS };

const PinnedScheme = createContext<Scheme | null>(null);

/** `scheme` pins light or dark for everything inside; `null` follows the system again. */
export function ThemeProvider(props: {
  readonly scheme: Scheme | null;
  readonly children: ReactNode;
}) {
  return <PinnedScheme.Provider value={props.scheme}>{props.children}</PinnedScheme.Provider>;
}

export function themeOf(scheme: Scheme): Theme {
  return scheme === "dark" ? DARK_THEME : LIGHT_THEME;
}

export function useTheme(): Theme {
  const pinned = useContext(PinnedScheme);
  const system = useColorScheme();
  return themeOf(pinned ?? (system === "dark" ? "dark" : "light"));
}
