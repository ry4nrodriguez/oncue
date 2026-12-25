import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react-native";
import * as ReactNative from "react-native";
import { Text } from "react-native";
import { DARK_THEME, LIGHT_THEME, ThemeProvider, useTheme } from "./theme";
import { DARK, LIGHT } from "./tokens";

function SchemeName() {
  const theme = useTheme();
  return <Text>{`${theme.scheme} ${theme.colors.bg}`}</Text>;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the theme", () => {
  it("follows the system's appearance", async () => {
    jest.spyOn(ReactNative, "useColorScheme").mockReturnValue("dark");
    await render(<SchemeName />);
    expect(screen.getByText(`dark ${DARK.bg}`)).toBeTruthy();
  });

  it("reads light when the system says nothing", async () => {
    jest.spyOn(ReactNative, "useColorScheme").mockReturnValue(null);
    await render(<SchemeName />);
    expect(screen.getByText(`light ${LIGHT.bg}`)).toBeTruthy();
  });

  it("lets a subtree pin one, and follows the system again with null", async () => {
    jest.spyOn(ReactNative, "useColorScheme").mockReturnValue("light");
    await render(
      <ThemeProvider scheme="dark">
        <SchemeName />
        <ThemeProvider scheme={null}>
          <SchemeName />
        </ThemeProvider>
      </ThemeProvider>,
    );
    expect(screen.getByText(`dark ${DARK.bg}`)).toBeTruthy();
    expect(screen.getByText(`light ${LIGHT.bg}`)).toBeTruthy();
  });

  it("keeps controls black in light and white in dark, and orange off them", () => {
    expect(LIGHT_THEME.colors.button).toBe("#1c1b1a");
    expect(DARK_THEME.colors.button).toBe("#edece9");
    for (const theme of [LIGHT_THEME, DARK_THEME]) {
      expect(theme.colors.button).not.toBe(theme.colors.accent);
      expect(Object.keys(theme.colors).sort()).toEqual(Object.keys(LIGHT).sort());
    }
  });
});
