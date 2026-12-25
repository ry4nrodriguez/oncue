/**
 * The kit's timeline and card pieces: the bubble, the fold, tool rows, code
 * boxes, the composer, the decision card, the sheet, the menu, and the
 * session row.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react-native";
import {
  AccessibilityInfo,
  Animated,
  type StyleProp,
  StyleSheet,
  View,
  type ViewStyle,
} from "react-native";
import { DICTATION_LABELS, type DictationState } from "../dictation/use-dictation";
import { LIGHT } from "../theme/tokens";
import { Bubble } from "./Bubble";
import { CodeBox } from "./CodeBox";
import { Composer, composerAction } from "./Composer";
import { DecisionCard } from "./DecisionCard";
import { Fold } from "./Fold";
import { PopoverMenu } from "./PopoverMenu";
import { SessionRow } from "./SessionRow";
import { SHEET_OPTIONS, Sheet } from "./Sheet";
import { ToolRow } from "./ToolRow";

function styleOf(node: unknown): Record<string, unknown> {
  const style = (node as { props: { style: StyleProp<ViewStyle> } }).props.style;
  return (StyleSheet.flatten(style) ?? {}) as Record<string, unknown>;
}

describe("Bubble and Fold", () => {
  it("puts the person's words in the warm bubble", async () => {
    await render(<Bubble text="Fix the flaky widget test." />);
    expect(styleOf(screen.getByTestId("bubble")).backgroundColor).toBe(LIGHT.bubble);
    expect(screen.getByText("Fix the flaky widget test.")).toBeTruthy();
  });

  it("folds work behind one line that says whether it is open", async () => {
    const onPress = jest.fn();
    await render(<Fold label="Worked for 3m · 14 steps" open={false} onPress={onPress} />);
    const fold = screen.getByRole("button");
    expect(fold.props.accessibilityState).toMatchObject({ expanded: false });
    expect(screen.getByText("Worked for 3m · 14 steps").props.children).toBe(
      "Worked for 3m · 14 steps",
    );
    await fireEvent.press(fold);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe("ToolRow", () => {
  it("shows the verb, the target on its own, and what changed", async () => {
    await render(
      <ToolRow icon="edit" verb="Edited" target="widgets.test.js" additions={6} deletions={2} />,
    );
    expect(screen.getByText("widgets.test.js")).toBeTruthy();
    expect(screen.getByText(" +6")).toBeTruthy();
    expect(screen.getByText(" −2")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("draws a broken step in red and opens on tap", async () => {
    const onPress = jest.fn();
    await render(
      <ToolRow
        icon="terminal"
        target="npm test -- --repeat 20"
        mono
        detail=" · 4 failed"
        failed
        expanded={false}
        onPress={onPress}
        testID="tool-1"
      />,
    );
    expect(styleOf(screen.getByText("npm test -- --repeat 20")).color).toBe(LIGHT.danger);
    await fireEvent.press(screen.getByTestId("tool-1"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe("CodeBox", () => {
  it("draws each section with its header, and copies on tap", async () => {
    const onCopy = jest.fn();
    await render(
      <CodeBox
        sections={[
          { title: "Shell", text: "$ npm test", onCopy },
          {
            title: "Output · last 2 lines",
            text: "✗ debounces input\nTests: 1 failed",
            output: true,
          },
        ]}
      />,
    );
    expect(screen.getByText("Shell")).toBeTruthy();
    expect(screen.getByText("$ npm test")).toBeTruthy();
    expect(styleOf(screen.getByText(/Tests: 1 failed/)).color).toBe(LIGHT.muted);
    await fireEvent.press(screen.getByRole("button", { name: "Copy" }));
    expect(onCopy).toHaveBeenCalledTimes(1);
  });
});

describe("Composer", () => {
  it("ends in grey Send idle, Stop while working, and Send once something is typed", () => {
    expect(composerAction({ value: "", working: false, canStop: true })).toBe("send_off");
    expect(composerAction({ value: "  ", working: true, canStop: true })).toBe("stop");
    expect(composerAction({ value: "", working: true, canStop: false })).toBe("stop_off");
    expect(composerAction({ value: "use fake timers", working: true, canStop: true })).toBe("send");
    expect(
      composerAction({ value: "use fake timers", working: false, canStop: true, canSend: false }),
    ).toBe("send_off");
  });

  it("keeps Send off with words typed when it cannot send, and draws what sits above the field", async () => {
    const onSend = jest.fn();
    await render(
      <Composer
        placeholder="Draft a reply"
        value="later"
        onChangeText={() => undefined}
        onSend={onSend}
        canSend={false}
        above={<View testID="above-field" />}
      />,
    );
    expect(screen.getByRole("button", { name: "Send, unavailable" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByTestId("above-field")).toBeTruthy();
  });

  it("draws from its props and sends nothing itself", async () => {
    const onSend = jest.fn();
    const onStop = jest.fn();
    await render(
      <Composer
        placeholder="Steer, or queue the next message"
        value=""
        working
        onStop={onStop}
        onSend={onSend}
      />,
    );
    await fireEvent.press(screen.getByRole("button", { name: "Stop the run" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    await render(<Composer placeholder="Ask for changes" value="and a test" onSend={onSend} />);
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    // Without a handler for typing, the field is shown but cannot be typed in.
    expect(screen.getByLabelText("Ask for changes").props.editable).toBe(false);
  });
});

describe("the composer's microphone", () => {
  const draw = async (state: DictationState, onPress?: () => void) => {
    await render(
      <Composer
        placeholder="Message"
        value=""
        onChangeText={() => undefined}
        dictation={{
          label: DICTATION_LABELS[state],
          state,
          ...(onPress === undefined ? {} : { onPress }),
        }}
      />,
    );
    return screen.getByRole("button", { name: DICTATION_LABELS[state] });
  };

  it.each<[DictationState, string]>([
    ["idle", "Dictate"],
    ["asking", "Starting dictation"],
    ["starting", "Starting dictation"],
    ["listening", "Stop dictating"],
    ["denied", "Dictate, microphone access is off"],
    ["restricted", "Dictate, speech recognition is restricted"],
    ["keyboard", "Dictate with the keyboard"],
  ])("says what it does while %s, and answers a tap", async (state, label) => {
    const onPress = jest.fn();
    const mic = await draw(state, onPress);
    expect(mic.props.accessibilityLabel).toBe(label);
    // Only listening is on; the others leave the state out.
    expect(mic.props.accessibilityState.selected).toBe(state === "listening" ? true : undefined);
    const off = state === "denied" || state === "restricted";
    expect(
      screen.getByTestId(off ? "icon-micOff" : "icon-mic", { includeHiddenElements: true }),
    ).toBeTruthy();
    await fireEvent.press(mic);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("is off while it finishes, and while it has nothing to do", async () => {
    expect((await draw("stopping")).props.accessibilityState.disabled).toBe(true);
    await screen.unmount();
    expect((await draw("idle")).props.accessibilityState.disabled).toBe(true);
  });

  it("fades while listening, and stands still under reduced motion", async () => {
    const fade = { start: jest.fn(), stop: jest.fn(), reset: jest.fn() };
    const loop = jest
      .spyOn(Animated, "loop")
      .mockReturnValue(fade as unknown as Animated.CompositeAnimation);
    // The preset's own mock, which a restore would empty for the tests after this one.
    const reduced = jest.mocked(AccessibilityInfo.isReduceMotionEnabled);
    try {
      reduced.mockResolvedValueOnce(false);
      await draw("listening");
      expect(fade.start).toHaveBeenCalledTimes(1);
      expect(fade.stop).not.toHaveBeenCalled();
      await screen.unmount();
      expect(fade.stop).toHaveBeenCalledTimes(1);
      reduced.mockResolvedValueOnce(true);
      await draw("listening");
      expect(fade.stop).toHaveBeenCalledTimes(fade.start.mock.calls.length);
    } finally {
      loop.mockRestore();
    }
  });

  it("is not drawn without dictation, and the field reports its selection", async () => {
    const onSelectionChange = jest.fn();
    await render(
      <Composer
        placeholder="Message"
        value="Fix it"
        onChangeText={() => undefined}
        onSelectionChange={onSelectionChange}
      />,
    );
    expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();
    const field = screen.getByLabelText("Message");
    await fireEvent(field, "selectionChange", {
      nativeEvent: { selection: { start: 2, end: 4 } },
    });
    expect(onSelectionChange).toHaveBeenCalledWith({ start: 2, end: 4 });
    expect(field.props.selection).toBeUndefined();
  });
});

describe("DecisionCard", () => {
  it("asks with a yellow dot, shows its body, and answers side by side", async () => {
    const deny = jest.fn();
    const allow = jest.fn();
    await render(
      <DecisionCard
        title="Run this command?"
        actions={[
          { label: "Deny", variant: "quiet", onPress: deny },
          { label: "Allow once", onPress: allow },
        ]}
      >
        <CodeBox sections={[{ text: "npm install p-retry@6" }]} />
      </DecisionCard>,
    );
    expect(screen.getByTestId("mark-needs_you")).toBeTruthy();
    expect(screen.getByText("npm install p-retry@6")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    expect(allow).toHaveBeenCalledTimes(1);
    expect(deny).not.toHaveBeenCalled();
  });

  it("takes its own mark, a trailing word, a disabled answer, and a footer", async () => {
    const allow = jest.fn();
    await render(
      <DecisionCard
        title="Run this command?"
        trailing="Shell"
        mark={<View testID="own-mark" />}
        actions={[{ label: "Allow once", onPress: allow, disabled: true }]}
        footer={<View testID="card-footer" />}
      />,
    );
    expect(screen.getByTestId("own-mark")).toBeTruthy();
    expect(screen.queryByTestId("mark-needs_you")).toBeNull();
    expect(screen.getByText("Shell")).toBeTruthy();
    expect(screen.getByTestId("card-footer")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    expect(allow).not.toHaveBeenCalled();
  });
});

describe("Sheet", () => {
  it("has a title, a second line, and a close button", async () => {
    const onClose = jest.fn();
    await render(
      <Sheet title="Changes" subtitle="+72 −3 · 4 files" onClose={onClose} grabber>
        <View testID="sheet-body" />
      </Sheet>,
    );
    expect(screen.getByRole("header")).toBeTruthy();
    expect(screen.getByTestId("sheet-grabber")).toBeTruthy();
    expect(screen.getByTestId("sheet-body")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(SHEET_OPTIONS.presentation).toBe("formSheet");
  });

  it("keeps its content in a view of its own, inset from the sheet's edges, below the bar", async () => {
    await render(
      <Sheet title="Where to work" onClose={() => undefined}>
        <View testID="sheet-body" />
      </Sheet>,
    );
    const content = screen.getByTestId("sheet-content");
    // Never flattened: the system sheet would otherwise stretch a ScrollView inside over the bar.
    expect(content.props.collapsable).toBe(false);
    expect(styleOf(content)).toMatchObject({ flex: 1, paddingHorizontal: 16 });
    expect(screen.getByTestId("sheet-body")).toBeTruthy();
  });
});

describe("PopoverMenu", () => {
  it("closes before a row's action runs, and on a tap outside", async () => {
    const order: string[] = [];
    const onClose = jest.fn(() => order.push("close"));
    await render(
      <PopoverMenu
        visible
        onClose={onClose}
        anchor={{ top: 100, left: 16 }}
        entries={[
          { label: "Pin", icon: "pin", onPress: () => order.push("pin") },
          { kind: "separator" },
          { kind: "header", label: "Danger" },
          { label: "Delete", icon: "trash", danger: true, onPress: () => order.push("delete") },
        ]}
      />,
    );
    expect(styleOf(screen.getByText("Delete")).color).toBe(LIGHT.danger);
    await fireEvent.press(screen.getByRole("menuitem", { name: "Pin" }));
    expect(order).toEqual(["close", "pin"]);
    await fireEvent.press(screen.getByTestId("menu-scrim", { includeHiddenElements: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("SessionRow", () => {
  it("shows the mark, the title, a line in its tone, and the time", async () => {
    const onPress = jest.fn();
    await render(
      <View>
        <SessionRow
          mark="needs_you"
          markLabel="Needs you"
          title="Add a retry helper"
          line={{ tone: "needs_you", text: "Run npm install?" }}
          onPress={onPress}
          testID="row-1"
        />
        <SessionRow
          mark="failed"
          markLabel="Failed, not opened yet"
          title="Upgrade to Vite 8"
          line={{ tone: "failed", text: "Failed" }}
          tail="1h"
          unread
          onPress={() => undefined}
        />
        <SessionRow
          mark="working"
          title="Fix the flaky widget test"
          line={{ tone: "working", text: "Running npm test" }}
          onPress={() => undefined}
        />
      </View>,
    );
    expect(screen.getByLabelText("Needs you")).toBeTruthy();
    expect(styleOf(screen.getByText("Run npm install?")).color).toBe(LIGHT.attentionText);
    expect(styleOf(screen.getByText("Failed")).color).toBe(LIGHT.danger);
    expect(styleOf(screen.getByText("Upgrade to Vite 8")).fontWeight).toBe("600");
    expect(screen.getByText("1h")).toBeTruthy();
    expect(screen.getByText("Running npm test")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("row-1"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
