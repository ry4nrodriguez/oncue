/**
 * The kit's controls: buttons, the top bar and its capsule, filters, chips,
 * the segmented control, the switch, the connection pill, and the changes chip.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react-native";
import { Text as NativeText, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { ThemeProvider } from "../theme/theme";
import { BAR_HEIGHT, DARK, LIGHT } from "../theme/tokens";
import { Button } from "./Button";
import { Capsule, ringDash } from "./Capsule";
import { ChangesChip, filesLabel } from "./ChangesChip";
import { Chip } from "./Chip";
import { ConnectionPill } from "./ConnectionPill";
import { FilterPill } from "./FilterPill";
import { IconButton } from "./IconButton";
import { RoundButton } from "./RoundButton";
import { Segmented } from "./Segmented";
import { Toggle } from "./Toggle";
import { TopBar, useTopBarInset, withAlpha } from "./TopBar";

function styleOf(node: unknown): Record<string, unknown> {
  const style = (node as { props: { style: StyleProp<ViewStyle> } }).props.style;
  return (StyleSheet.flatten(style) ?? {}) as Record<string, unknown>;
}

describe("Button", () => {
  it("is black in light and white in dark for the main action, and presses", async () => {
    const onPress = jest.fn();
    await render(
      <View>
        <Button label="Allow once" onPress={onPress} />
        <ThemeProvider scheme="dark">
          <Button label="Push and open" onPress={onPress} />
        </ThemeProvider>
      </View>,
    );
    expect(styleOf(screen.getByRole("button", { name: "Allow once" })).backgroundColor).toBe(
      LIGHT.button,
    );
    expect(styleOf(screen.getByRole("button", { name: "Push and open" })).backgroundColor).toBe(
      DARK.button,
    );
    await fireEvent.press(screen.getByText("Allow once"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["quiet", { backgroundColor: LIGHT.surface2 }],
    ["outline", { borderColor: LIGHT.lineStrong }],
    ["danger", { borderColor: LIGHT.lineStrong }],
  ] as const)("draws the %s variant", async (variant, expected) => {
    await render(<Button label="Choice" variant={variant} size="sm" onPress={() => undefined} />);
    expect(styleOf(screen.getByRole("button"))).toMatchObject({ height: 38, ...expected });
  });

  it("does nothing while disabled, and says so", async () => {
    const onPress = jest.fn();
    await render(<Button label="Continue" onPress={onPress} disabled />);
    await fireEvent.press(screen.getByRole("button"));
    expect(onPress).not.toHaveBeenCalled();
    expect(screen.getByRole("button").props.accessibilityState).toMatchObject({ disabled: true });
  });
});

describe("IconButton and RoundButton", () => {
  it("draws Send and Stop in the button colour, and Send with nothing typed as disabled", async () => {
    const onPress = jest.fn();
    await render(
      <View>
        <IconButton label="Send" kind="send" onPress={onPress} />
        <IconButton label="Stop the run" kind="stop" onPress={onPress} />
        <IconButton label="Send, nothing typed" kind="off" onPress={onPress} />
      </View>,
    );
    expect(styleOf(screen.getByLabelText("Send")).backgroundColor).toBe(LIGHT.button);
    expect(styleOf(screen.getByLabelText("Stop the run")).backgroundColor).toBe(LIGHT.button);
    await fireEvent.press(screen.getByLabelText("Send, nothing typed"));
    expect(onPress).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText("Stop the run"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("gives a round button a name and a glass fill", async () => {
    const onPress = jest.fn();
    await render(<RoundButton icon="back" label="Back to sessions" onPress={onPress} />);
    const button = screen.getByRole("button", { name: "Back to sessions" });
    expect(styleOf(button)).toMatchObject({ width: 44, height: 44, backgroundColor: LIGHT.glass });
    await fireEvent.press(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe("TopBar", () => {
  function Inset() {
    return <NativeText>{`inset ${useTopBarInset()}`}</NativeText>;
  }

  it("sits under the status bar, holds its title, and tells content where to start", async () => {
    const insets = { top: 62, bottom: 34, left: 0, right: 0 };
    await render(
      <SafeAreaInsetsContext.Provider value={insets}>
        <TopBar
          title="Fix the flaky widget test"
          subtitle="acme/api · fix-flaky-widget"
          left={<RoundButton icon="back" label="Back" onPress={() => undefined} />}
        />
        <Inset />
      </SafeAreaInsetsContext.Provider>,
    );
    expect(screen.getByRole("header")).toBeTruthy();
    expect(screen.getByText("acme/api · fix-flaky-widget")).toBeTruthy();
    expect(styleOf(screen.getByTestId("top-bar"))).toMatchObject({
      position: "absolute",
      height: 62 + BAR_HEIGHT,
      paddingTop: 62,
    });
    expect(screen.getByText(`inset ${62 + BAR_HEIGHT}`)).toBeTruthy();
  });

  it("fades to the screen's own colour, not to grey", () => {
    expect(withAlpha("#121211", 0)).toBe("rgba(18, 18, 17, 0)");
    expect(withAlpha("#ffffff", 0.5)).toBe("rgba(255, 255, 255, 0.5)");
  });

  it.each([
    ["light", LIGHT],
    ["dark", DARK],
  ] as const)(
    "hides what scrolls under it behind an opaque band in %s, then fades",
    async (scheme, colors) => {
      const insets = { top: 62, bottom: 34, left: 0, right: 0 };
      await render(
        <ThemeProvider scheme={scheme}>
          <SafeAreaInsetsContext.Provider value={insets}>
            <TopBar title="Session" />
          </SafeAreaInsetsContext.Provider>
        </ThemeProvider>,
      );
      const fade = screen.getByTestId("top-bar-fade");
      const bands = (fade.children as unknown[]).map(styleOf);
      // No CSS gradient: it draws nothing in Expo Go, which let the timeline show through the title.
      expect(styleOf(fade).backgroundImage).toBeUndefined();
      expect(bands[0]).toEqual({ height: 62 + BAR_HEIGHT + 8 - 20, backgroundColor: colors.bg });
      const steps = bands.slice(1);
      expect(steps.reduce((sum, band) => sum + Number(band.height), 0)).toBe(20);
      const alphas = steps.map((band) =>
        Number(/, ([\d.]+)\)$/.exec(String(band.backgroundColor))?.[1]),
      );
      expect(alphas).toEqual([...alphas].sort((a, b) => b - a));
      expect(alphas[0]).toBeGreaterThan(0.9);
      expect(alphas.at(-1)).toBeLessThan(0.1);
    },
  );
});

describe("Capsule", () => {
  it("shows the context ring and the more button, and only what it has", async () => {
    const onMore = jest.fn();
    await render(<Capsule contextPercent={18} onMore={onMore} />);
    expect(screen.getByLabelText("Context, 18% used")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Session menu" }));
    expect(onMore).toHaveBeenCalledTimes(1);
    await render(<Capsule contextPercent={null} />);
    expect(screen.queryByTestId("capsule")).toBeNull();
  });

  it("draws the ring's share of its length, clamped", () => {
    expect(ringDash(0)).toBe("0.0 69.1");
    expect(ringDash(50)).toBe("34.6 69.1");
    expect(ringDash(140)).toBe("69.1 69.1");
  });
});

describe("FilterPill", () => {
  it("is a tab with its count, amber for needs you", async () => {
    const onPress = jest.fn();
    await render(
      <View>
        <FilterPill label="All" selected onPress={() => undefined} />
        <FilterPill label="Needs you" count={2} needsYou selected={false} onPress={onPress} />
      </View>,
    );
    expect(screen.getByRole("tab", { name: "All" }).props.accessibilityState).toMatchObject({
      selected: true,
    });
    const needs = screen.getByRole("tab", { name: "Needs you, 2" });
    await fireEvent.press(needs);
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(styleOf(screen.getByText("2")).color).toBe(LIGHT.attentionText);
  });
});

describe("Chip and Segmented", () => {
  it("names a chip with its detail", async () => {
    await render(<Chip label="Opus 5.5" detail="High" icon="folder" />);
    expect(screen.getByLabelText("Opus 5.5, High")).toBeTruthy();
  });

  it("raises the chosen segment and reports a change", async () => {
    const onChange = jest.fn();
    await render(
      <Segmented
        options={[
          { value: "changed", label: "Changed" },
          { value: "all", label: "All files" },
        ]}
        value="changed"
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("tab", { name: "Changed" }).props.accessibilityState).toMatchObject({
      selected: true,
    });
    await fireEvent.press(screen.getByText("All files"));
    expect(onChange).toHaveBeenCalledWith("all");
  });
});

describe("Toggle", () => {
  it("turns on in the strong green", async () => {
    const onChange = jest.fn();
    await render(<Toggle label="Needs you notifications" value onChange={onChange} />);
    const toggle = screen.getByLabelText("Needs you notifications");
    expect(toggle.props.onTintColor ?? toggle.props.trackColor?.true).toBe(LIGHT.positiveStrong);
    await fireEvent(toggle, "valueChange", false);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

describe("ConnectionPill", () => {
  it("shows nothing while live, and says the link is down otherwise", async () => {
    await render(<ConnectionPill state="live" label="Live" hint="" testID="pill" />);
    expect(screen.queryByTestId("pill")).toBeNull();
    await render(
      <ConnectionPill
        state="reconnecting"
        label="Reconnecting"
        hint="The session keeps running."
        testID="pill"
      />,
    );
    expect(
      screen.getByLabelText("Connection: Reconnecting. The session keeps running."),
    ).toBeTruthy();
    expect(screen.getByText("Reconnecting")).toBeTruthy();
  });
});

describe("ChangesChip", () => {
  it("counts files, additions and deletions, and opens when it can", async () => {
    const onPress = jest.fn();
    await render(<ChangesChip files={4} additions={72} deletions={3} onPress={onPress} />);
    expect(screen.getByText("+72")).toBeTruthy();
    expect(screen.getByText("−3")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "4 files, 72 added, 3 removed" }));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(filesLabel(1)).toBe("1 file");
  });

  it("is plain information without somewhere to open", async () => {
    await render(<ChangesChip files={1} additions={6} deletions={2} variant="card" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByLabelText("1 file, 6 added, 2 removed")).toBeTruthy();
  });
});
