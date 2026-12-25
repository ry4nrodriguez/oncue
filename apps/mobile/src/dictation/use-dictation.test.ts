import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { act, renderHook } from "@testing-library/react-native";
import { Platform } from "react-native";
import { ManualTimers } from "../screens/session/harness.test-helper";
import { type FakeRecognizer, fakeRecognizer } from "./fake-recognizer.test-helper";
import type { DictationPermission, RecognizerProblem } from "./recognizer";
import { END_WAIT_MS, problemNote, START_WAIT_MS, useDictation } from "./use-dictation";

type Props = { text: string; focused: boolean; blocked: boolean; scope: string };

async function mount(options: { recognizer?: FakeRecognizer | null; text?: string } = {}) {
  const recognizer = options.recognizer === undefined ? fakeRecognizer() : options.recognizer;
  const timers = new ManualTimers();
  const field = { current: { focus: jest.fn(), setSelection: jest.fn() } };
  const signals = { foreground: () => {}, background: () => {} };
  const foreground = {
    isBackground: () => false,
    subscribe: (onForeground: () => void, onBackground: () => void) => {
      signals.foreground = onForeground;
      signals.background = onBackground;
      return () => undefined;
    },
  };
  let props: Props = {
    text: options.text ?? "",
    focused: true,
    blocked: false,
    scope: "sess_1",
  };
  const written: string[] = [];
  const hook = await renderHook(
    (current: Props) =>
      useDictation({
        ...current,
        recognizer,
        onText: (next) => {
          written.push(next);
          props = { ...props, text: next };
        },
        field,
        timers,
        foreground,
      }),
    { initialProps: props },
  );
  /** Draws again with the draft as it now is, and any other change. */
  const draw = async (change: Partial<Props> = {}) => {
    props = { ...props, ...change };
    await hook.rerender(props);
  };
  const does = async (run: () => void) => {
    await act(async () => run());
    await draw();
  };
  const now = () => hook.result.current;
  return {
    recognizer: recognizer as FakeRecognizer,
    timers,
    field: field.current,
    signals,
    written,
    unmount: hook.unmount,
    draw,
    does,
    now,
    text: () => props.text,
    state: () => now().button.state,
    tap: () => does(() => now().button.onPress?.()),
    says: (words: string, final = false) =>
      does(() => (recognizer as FakeRecognizer).events().onWords({ words, final })),
    fails: (problem: RecognizerProblem) =>
      does(() => (recognizer as FakeRecognizer).events().onProblem(problem)),
    ends: () => does(() => (recognizer as FakeRecognizer).events().onEnd()),
  };
}

/** Mounted and listening. */
async function listening(options: { text?: string } = {}) {
  const hook = await mount(options);
  await hook.tap();
  await hook.does(() => hook.recognizer.events().onStart());
  expect(hook.state()).toBe("listening");
  return hook;
}

/** A permission answered when the test says. */
function later() {
  let answer: (value: DictationPermission) => void = () => undefined;
  const promise = new Promise<DictationPermission>((resolve) => {
    answer = resolve;
  });
  return { ask: () => promise, answer: (value: DictationPermission) => answer(value) };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the microphone", () => {
  it("goes from idle to listening to idle by two taps, the last words included", async () => {
    const hook = await mount({ text: "Please" });
    expect(hook.now().button).toMatchObject({ label: "Dictate", state: "idle" });
    await hook.tap();
    expect(hook.now().button).toMatchObject({ label: "Starting dictation", state: "starting" });
    await hook.does(() => hook.recognizer.events().onStart());
    expect(hook.now().button).toMatchObject({ label: "Stop dictating", state: "listening" });
    await hook.says("fix the");
    await hook.says("fix the test");
    expect(hook.text()).toBe("Please fix the test");
    await hook.tap();
    expect(hook.now().button).toEqual({ label: "Finishing dictation", state: "stopping" });
    await hook.does(() => hook.now().press());
    await hook.says("Fix the test now.", true);
    await hook.ends();
    expect(hook.text()).toBe("Please Fix the test now.");
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toBeNull();
    expect(hook.timers.pending.size).toBe(0);
    expect(hook.recognizer.calls).toEqual(["read on_device", "start on_device", "stop"]);
  });

  it("puts the words at the cursor, and the next dictation after them", async () => {
    const hook = await mount({ text: "Run now" });
    await hook.does(() => hook.now().onSelectionChange({ start: 3, end: 3 }));
    await hook.tap();
    await hook.does(() => hook.recognizer.events().onStart());
    // Moving the cursor while listening does not move the words.
    await hook.does(() => hook.now().onSelectionChange({ start: 0, end: 0 }));
    await hook.says("the tests");
    expect(hook.text()).toBe("Run the tests now");
    await hook.ends();
    await hook.tap();
    await hook.says("twice");
    expect(hook.text()).toBe("Run the tests twice now");
    expect(hook.field.setSelection).not.toHaveBeenCalled();
  });

  it("closes a selection as it starts, and replaces its text with the first words", async () => {
    const hook = await mount({ text: "Say this now" });
    await hook.does(() => hook.now().onSelectionChange({ start: 4, end: 8 }));
    await hook.tap();
    expect(hook.field.setSelection).toHaveBeenCalledWith(8, 8);
    expect(hook.written).toEqual([]);
    await hook.says(" ");
    expect(hook.written).toEqual([]);
    await hook.says("hello");
    expect(hook.text()).toBe("Say hello now");
  });

  it("sets the cursor after the words on Android, where the field may not", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const hook = await listening({ text: "Say" });
    await hook.says("hello");
    await hook.ends();
    expect(hook.field.setSelection).toHaveBeenCalledWith(9, 9);
  });

  it("focuses the field without a recognizer, for the keyboard's own dictation", async () => {
    const hook = await mount({ recognizer: null });
    expect(hook.now().button).toMatchObject({
      label: "Dictate with the keyboard",
      state: "keyboard",
    });
    await hook.tap();
    await hook.does(() => hook.signals.foreground());
    expect(hook.field.focus).toHaveBeenCalledTimes(1);
    expect(hook.state()).toBe("keyboard");
  });

  it("does nothing while the draft may not change", async () => {
    const hook = await mount();
    await hook.draw({ blocked: true });
    expect(hook.now().button.onPress).toBeUndefined();
    await hook.does(() => hook.now().press());
    expect(hook.recognizer.calls).toEqual([]);
  });
});

describe("the permission", () => {
  it("is asked for once when the system can still be asked, then listening starts", async () => {
    const hook = await mount();
    hook.recognizer.held = "ask";
    await hook.tap();
    expect(hook.recognizer.calls).toEqual(["read on_device", "ask on_device", "start on_device"]);
  });

  it("keeps one mode from the permission to the start", async () => {
    const hook = await mount();
    hook.recognizer.currentMode = "apple";
    hook.recognizer.held = async () => {
      hook.recognizer.currentMode = "on_device";
      return "ask";
    };
    await hook.tap();
    expect(hook.recognizer.calls).toEqual(["read apple", "ask apple", "start apple"]);
  });

  it.each([
    ["on_device", "Microphone access is off for OnCue. Turn it on in Settings to dictate."],
    [
      "apple",
      "OnCue needs the microphone and Speech Recognition to dictate. Turn them on in Settings.",
    ],
  ] as const)(
    "is denied with Open Settings in %s mode, and idle again once allowed there",
    async (mode, text) => {
      const hook = await mount();
      hook.recognizer.currentMode = mode;
      hook.recognizer.held = "ask";
      hook.recognizer.asked = "denied";
      await hook.tap();
      expect(hook.now().note).toEqual({ text, settings: true });
      expect(hook.now().button.label).toBe("Dictate, microphone access is off");
      hook.recognizer.held = "denied";
      await hook.does(() => hook.signals.foreground());
      expect(hook.state()).toBe("denied");
      hook.recognizer.held = async () => {
        throw new Error("no answer");
      };
      await hook.does(() => hook.signals.foreground());
      expect(hook.state()).toBe("denied");
      hook.recognizer.held = "granted";
      await hook.does(() => hook.signals.foreground());
      expect(hook.state()).toBe("idle");
      expect(hook.now().note).toBeNull();
      // It was read, never asked for again, and nothing listens by itself.
      expect(hook.recognizer.calls.filter((call) => call.startsWith("ask"))).toHaveLength(1);
      expect(hook.recognizer.started()).toBe(0);
    },
  );

  it("drops a return's answer when a tap has begun again meanwhile", async () => {
    const hook = await mount();
    hook.recognizer.held = "denied";
    await hook.tap();
    const read = later();
    hook.recognizer.held = read.ask;
    await hook.does(() => hook.signals.foreground());
    hook.recognizer.held = "granted";
    await hook.tap();
    expect(hook.state()).toBe("starting");
    await hook.does(() => read.answer("granted"));
    expect(hook.state()).toBe("starting");
  });

  it("is restricted without Open Settings", async () => {
    const hook = await mount();
    hook.recognizer.currentMode = "apple";
    hook.recognizer.held = "restricted";
    await hook.tap();
    expect(hook.state()).toBe("restricted");
    expect(hook.now().note).toEqual({
      text: "Speech recognition is restricted on this phone.",
      settings: false,
    });
  });

  it("says nothing after a first no that may be asked again", async () => {
    const hook = await mount();
    hook.recognizer.held = "ask";
    hook.recognizer.asked = "ask";
    await hook.tap();
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toBeNull();
  });

  it("says dictation is unavailable when the permission cannot be read", async () => {
    const hook = await mount();
    hook.recognizer.held = async () => {
      throw new Error("no answer");
    };
    await hook.tap();
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toEqual(problemNote("unavailable"));
  });

  it.each(["read", "asked for"])(
    "starts nothing when the screen is left while it is %s",
    async (step) => {
      const hook = await mount();
      const answer = later();
      if (step === "read") {
        hook.recognizer.held = answer.ask;
      } else {
        hook.recognizer.held = "ask";
        hook.recognizer.asked = answer.ask;
      }
      await hook.tap();
      expect(hook.state()).toBe("asking");
      await hook.draw({ focused: false });
      expect(hook.state()).toBe("idle");
      await hook.does(() => answer.answer(step === "read" ? "ask" : "granted"));
      expect(hook.recognizer.started()).toBe(0);
      expect(hook.recognizer.calls).toHaveLength(step === "read" ? 1 : 2);
      expect(hook.state()).toBe("idle");
    },
  );

  it("shows no line for a failure after the person moved on", async () => {
    const hook = await mount();
    let fail: () => void = () => undefined;
    hook.recognizer.held = () =>
      new Promise((_resolve, reject) => {
        fail = () => reject(new Error("no answer"));
      });
    await hook.tap();
    await hook.tap();
    expect(hook.state()).toBe("idle");
    await hook.does(() => fail());
    expect(hook.now().note).toBeNull();
  });
});

describe("what ends listening", () => {
  type Hook = Awaited<ReturnType<typeof listening>>;
  const causes: [string, (hook: Hook) => Promise<void>][] = [
    ["the app going to the background", (hook) => hook.does(() => hook.signals.background())],
    ["another screen covering this one", (hook) => hook.draw({ focused: false })],
    ["the draft being sent", (hook) => hook.draw({ blocked: true })],
    ["another session's draft", (hook) => hook.draw({ scope: "sess_2" })],
    ["a send or a menu", (hook) => hook.does(() => hook.now().end())],
  ];
  it.each(causes)(
    "%s aborts it with the words kept, and later events are ignored",
    async (_, cause) => {
      const hook = await listening({ text: "Please" });
      await hook.says("fix it");
      await cause(hook);
      expect(hook.recognizer.calls.at(-1)).toBe("abort");
      expect(hook.state()).toBe("stopping");
      await hook.says("fix it later", true);
      await hook.does(() => hook.recognizer.events().onNoMatch());
      await hook.does(() => hook.recognizer.events().onStart());
      await hook.fails("interrupted");
      // A second cause aborts nothing twice.
      await hook.does(() => hook.now().end());
      expect(hook.text()).toBe("Please fix it");
      await hook.ends();
      expect(hook.state()).toBe("idle");
      expect(hook.now().note).toBeNull();
      expect(hook.recognizer.calls.filter((call) => call === "abort")).toHaveLength(1);
    },
  );

  it("typing aborts it, and what was typed stands", async () => {
    const hook = await listening({ text: "Please" });
    await hook.says("fix it");
    // The field repeating dictation's own words is not typing.
    await hook.does(() => hook.now().onChangeText("Please fix it"));
    expect(hook.state()).toBe("listening");
    await hook.does(() => hook.now().onChangeText("Please fix"));
    await hook.says("fix it now");
    expect(hook.recognizer.calls.at(-1)).toBe("abort");
    expect(hook.text()).toBe("Please fix");
  });

  it("aborts when something else changes the draft, and forgets the old cursor", async () => {
    const hook = await mount({ text: "Old" });
    await hook.does(() => hook.now().onSelectionChange({ start: 0, end: 0 }));
    await hook.tap();
    await hook.does(() => hook.recognizer.events().onStart());
    await hook.draw({ text: "New draft" });
    expect(hook.recognizer.calls.at(-1)).toBe("abort");
    await hook.ends();
    await hook.tap();
    await hook.says("here");
    expect(hook.text()).toBe("New draft here");
  });

  it("aborts on unmount", async () => {
    const hook = await listening();
    await hook.unmount();
    expect(hook.recognizer.calls.at(-1)).toBe("abort");
    // The wait outlives the screen, so an end that never comes does not block the next dictation.
    await act(async () => hook.timers.fire(END_WAIT_MS));
    expect(hook.recognizer.calls.at(-1)).toBe("drop");
  });

  it("a tap while it is starting cancels it", async () => {
    const hook = await mount();
    await hook.tap();
    await hook.tap();
    expect(hook.recognizer.calls.at(-1)).toBe("abort");
    expect(hook.state()).toBe("stopping");
    await hook.ends();
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toBeNull();
  });

  it("a send after the second tap still ignores the late words", async () => {
    const hook = await listening();
    await hook.says("fix it");
    await hook.tap();
    await hook.does(() => hook.now().end());
    await hook.draw({ text: "" });
    await hook.says("fix it", true);
    expect(hook.recognizer.calls.slice(-2)).toEqual(["stop", "abort"]);
    expect(hook.text()).toBe("");
  });
});

describe("a recognizer that fails", () => {
  it.each<[RecognizerProblem, string]>([
    ["interrupted", "Dictation stopped because something else needed the microphone."],
    ["network", "Dictation lost its connection. What you said so far is in the message."],
    ["no_speech", "Nothing was heard."],
    [
      "language",
      "This phone can't dictate in your language here. You can use the microphone on the keyboard.",
    ],
    [
      "unavailable",
      "Dictation isn't available right now. You can use the microphone on the keyboard.",
    ],
  ])("says %s in words once it has ended, without Open Settings", async (problem, text) => {
    const hook = await listening();
    await hook.fails(problem);
    // Not before the end: a screen reader's voice would reach the microphone.
    expect(hook.now().note).toBeNull();
    await hook.ends();
    expect(hook.now().note).toEqual({ text, settings: false });
    expect(hook.state()).toBe("idle");
  });

  it("is told apart from a refused permission", async () => {
    const hook = await mount();
    await hook.tap();
    await hook.fails("unavailable");
    await hook.ends();
    expect(hook.state()).toBe("idle");
    expect(hook.now().note?.settings).toBe(false);
    // The next tap tries the phone again, not the network.
    await hook.tap();
    expect(hook.recognizer.calls.at(-1)).toBe("start on_device");
  });

  it("keeps the words, and says nothing about silence when there were some", async () => {
    const hook = await listening();
    await hook.says("fix it");
    await hook.fails("no_speech");
    await hook.ends();
    expect(hook.text()).toBe("fix it");
    expect(hook.now().note).toBeNull();
  });

  it("goes on after a stretch without words, and says nothing was heard if that was all", async () => {
    const hook = await listening();
    await hook.does(() => hook.recognizer.events().onNoMatch());
    expect(hook.state()).toBe("listening");
    await hook.ends();
    expect(hook.now().note).toEqual(problemNote("no_speech"));
  });

  it("keeps the first real problem over silence and over a later one", async () => {
    const hook = await listening();
    await hook.does(() => hook.recognizer.events().onNoMatch());
    await hook.fails("interrupted");
    await hook.does(() => hook.recognizer.events().onNoMatch());
    await hook.fails("unavailable");
    await hook.ends();
    expect(hook.now().note).toEqual(problemNote("interrupted"));
  });

  it("returns to idle when no start arrives", async () => {
    const hook = await mount();
    await hook.tap();
    await hook.does(() => hook.timers.fire(START_WAIT_MS));
    expect(hook.recognizer.calls.at(-1)).toBe("drop");
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toEqual(problemNote("unavailable"));
    // The end that comes after all changes nothing.
    await hook.ends();
    expect(hook.state()).toBe("idle");
  });

  it("returns to idle when an error has no end", async () => {
    const hook = await mount();
    await hook.tap();
    await hook.fails("language");
    await hook.does(() => hook.timers.fire(END_WAIT_MS));
    expect(hook.recognizer.calls.at(-1)).toBe("drop");
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toEqual(problemNote("language"));
  });

  it("says it is unavailable when it ends before it starts, or is still ending another", async () => {
    const hook = await mount();
    await hook.tap();
    await hook.ends();
    expect(hook.now().note).toEqual(problemNote("unavailable"));
    hook.recognizer.busy = true;
    await hook.tap();
    expect(hook.state()).toBe("idle");
    expect(hook.now().note).toEqual(problemNote("unavailable"));
  });

  it("clears the line on the next tap, on typing, and on a send", async () => {
    const hook = await mount();
    const fail = async () => {
      await hook.tap();
      await hook.fails("network");
      await hook.ends();
      expect(hook.now().note).not.toBeNull();
    };
    await fail();
    await hook.tap();
    expect(hook.now().note).toBeNull();
    await hook.tap();
    await hook.ends();
    await fail();
    await hook.does(() => hook.now().onChangeText("a"));
    expect(hook.now().note).toBeNull();
    await fail();
    await hook.does(() => hook.now().end());
    expect(hook.now().note).toBeNull();
  });
});
