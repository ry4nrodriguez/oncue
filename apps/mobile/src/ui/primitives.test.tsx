/**
 * The kit's primitives: text, icons, the status marks and their trail, the
 * shimmer, and the brand marks.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { NEUTRAL_MARKS, PLAIN_HARNESS_MARK_PATH } from "@oncue/client";
import { render, screen } from "@testing-library/react-native";
import { AccessibilityInfo, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { ThemeProvider } from "../theme/theme";
import { DARK, LIGHT, TYPE } from "../theme/tokens";
import { BrandMark, OnCueMark } from "./BrandMark";
import { BRAND_MARK_IDS, BRAND_MARKS } from "./brand-marks";
import { ICON_NAMES, Icon } from "./Icon";
import { Shimmer } from "./Shimmer";
import { StatusMark, TRAIL_ORDER, trailInterpolation } from "./StatusMark";
import { Text } from "./Text";

afterEach(() => {
  jest.restoreAllMocks();
});

function styleOf(node: unknown): Record<string, unknown> {
  const style = (node as { props: { style: StyleProp<ViewStyle> } }).props.style;
  return (StyleSheet.flatten(style) ?? {}) as Record<string, unknown>;
}

describe("Text", () => {
  it("draws a variant of the type scale in a theme colour", async () => {
    await render(
      <ThemeProvider scheme="dark">
        <Text variant="sub" tone="muted" strong>
          acme/api
        </Text>
      </ThemeProvider>,
    );
    const style = StyleSheet.flatten(screen.getByText("acme/api").props.style);
    expect(style).toMatchObject({
      fontSize: TYPE.sub.fontSize,
      color: DARK.muted,
      fontWeight: "600",
    });
  });
});

describe("Icon", () => {
  it("draws every icon at its size, hidden from screen readers", async () => {
    await render(
      <View>
        {ICON_NAMES.map((name) => (
          <Icon key={name} name={name} size="sm" />
        ))}
      </View>,
    );
    for (const name of ICON_NAMES) {
      const icon = screen.getByTestId(`icon-${name}`, { includeHiddenElements: true });
      expect(icon.props.accessibilityElementsHidden).toBe(true);
    }
    expect(ICON_NAMES.length).toBeGreaterThan(30);
  });
});

describe("StatusMark", () => {
  it.each([
    ["needs_you", LIGHT.attention, 9],
    ["new", LIGHT.finished, 8],
    ["failed", LIGHT.danger, 8],
  ] as const)("draws %s as a plain dot", async (kind, colour, size) => {
    await render(<StatusMark kind={kind} label="said in words" />);
    const mark = screen.getByLabelText("said in words");
    expect(styleOf(mark.children[0])).toEqual({
      width: size,
      height: size,
      borderRadius: size / 2,
      backgroundColor: colour,
    });
  });

  it("draws the working matrix of nine dots, and nothing for a settled session", async () => {
    await render(
      <>
        <StatusMark kind="working" label="Working" />
        <StatusMark kind="none" />
      </>,
    );
    expect(screen.getByTestId("mark-working-matrix").children).toHaveLength(9);
    expect(screen.getByTestId("mark-none").children).toHaveLength(0);
  });

  it("stands still under reduced motion, with only the first dot lit", async () => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    await render(<StatusMark kind="working" />);
    const cells = screen.getByTestId("mark-working-matrix").children;
    const opacities = cells.map((cell) => styleOf(cell).opacity);
    expect(opacities).toEqual([1, 0.22, 0.22, 0.22, 0.22, 0.22, 0.22, 0.22, 0.22]);
  });

  it("runs the trail round the ring, never through the centre", () => {
    expect([...TRAIL_ORDER].sort()).toEqual([0, 1, 2, 3, 5, 6, 7, 8]);
    const first = trailInterpolation(0);
    expect(first.inputRange[0]).toBe(0);
    expect(first.outputRange[0]).toBe(1);
    expect(first.outputRange.at(-1)).toBeCloseTo(0.22);
    const later = trailInterpolation(0.5);
    // Dim just before its turn, lit on it, and the range only ever climbs.
    const at = (phase: number) => later.outputRange[later.inputRange.indexOf(phase)];
    expect(at(0.5)).toBe(1);
    expect(at(0.4999)).toBe(0.22);
    expect(at(0.8)).toBeCloseTo(0.55);
    for (let index = 1; index < later.inputRange.length; index += 1) {
      expect(later.inputRange[index]).toBeGreaterThan(later.inputRange[index - 1] as number);
    }
  });
});

describe("Shimmer", () => {
  it("shows its words on one line in the muted colour", async () => {
    await render(<Shimmer>Running npm test</Shimmer>);
    const text = screen.getByText("Running npm test");
    expect(text.props.numberOfLines).toBe(1);
    expect(StyleSheet.flatten(text.props.style).color).toBe(LIGHT.muted);
  });
});

describe("BrandMark", () => {
  it("draws every mark the app names as one of OnCue's own shapes", async () => {
    await render(
      <View>
        {BRAND_MARK_IDS.map((id) => (
          <BrandMark key={id} id={id} label={`${id} mark`} tile="md" />
        ))}
      </View>,
    );
    for (const id of BRAND_MARK_IDS) {
      expect(screen.getByLabelText(`${id} mark`)).toBeTruthy();
      expect(BRAND_MARKS[id]).toBe(NEUTRAL_MARKS[BRAND_MARKS[id].shape]);
    }
    // Every harness, Claude Code and Codex included, draws the plain terminal; providers the disc.
    for (const id of ["claude", "codex", "opencode", "plain-harness"] as const) {
      expect(BRAND_MARKS[id].paths).toEqual([{ d: PLAIN_HARNESS_MARK_PATH }]);
    }
    expect(BRAND_MARKS.anthropic.shape).toBe("provider");
    expect(BRAND_MARKS.github.shape).toBe("service");
  });

  it("is decorative without a label, and OnCue's mark is drawn at its size", async () => {
    await render(
      <>
        <BrandMark id="github" />
        <OnCueMark size={72} label="OnCue" />
      </>,
    );
    expect(screen.getByTestId("brand-github").props.accessible).toBe(false);
    expect(screen.getByLabelText("OnCue")).toBeTruthy();
  });
});
