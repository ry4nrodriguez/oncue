/**
 * A recognizer the test speaks through: it answers permissions from fields
 * the test sets, records every call, and reports what the test says it heard.
 */
import type {
  DictationMode,
  DictationPermission,
  Recognizer,
  RecognizerEvents,
} from "./recognizer";

export type FakeRecognizer = Recognizer & {
  readonly calls: string[];
  currentMode: DictationMode;
  /** What reading, then asking for, the permission answers; a function may wait or throw. */
  held: DictationPermission | (() => Promise<DictationPermission>);
  asked: DictationPermission | (() => Promise<DictationPermission>);
  /** Another dictation has not ended, so a start is refused. */
  busy: boolean;
  /** Reports to the newest dictation. */
  readonly events: () => RecognizerEvents;
  readonly started: () => number;
};

export function fakeRecognizer(): FakeRecognizer {
  const sessions: RecognizerEvents[] = [];
  const answer = async (value: FakeRecognizer["held"]) =>
    typeof value === "function" ? value() : value;
  const fake: FakeRecognizer = {
    calls: [],
    currentMode: "on_device",
    held: "granted",
    asked: "granted",
    busy: false,
    mode: () => fake.currentMode,
    permission: (mode) => {
      fake.calls.push(`read ${mode}`);
      return answer(fake.held);
    },
    requestPermission: (mode) => {
      fake.calls.push(`ask ${mode}`);
      return answer(fake.asked);
    },
    start: (mode, events) => {
      fake.calls.push(`start ${mode}`);
      if (fake.busy) {
        return null;
      }
      sessions.push(events);
      return {
        stop: () => fake.calls.push("stop"),
        abort: () => fake.calls.push("abort"),
        drop: () => fake.calls.push("drop"),
      };
    },
    events: () => {
      const last = sessions.at(-1);
      if (last === undefined) {
        throw new Error("nothing was started");
      }
      return last;
    },
    started: () => sessions.length,
  };
  return fake;
}
