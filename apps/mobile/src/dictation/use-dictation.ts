/**
 * The composer's microphone. A tap asks for permission if it must, then
 * listens; the words go into the draft as they are heard, and a second tap
 * stops. Anything else that takes the person away from dictating (sending,
 * typing, leaving the screen or the app) ends it at once with the words kept.
 * It never sends anything, and it never starts again by itself.
 *
 * Without a recognizer, as in Expo Go, the microphone focuses the field, where
 * the keyboard has its own dictation key.
 */
import type { ForegroundSignal, Timers } from "@oncue/client";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { type Place, placeAt, placeWords, type Selection } from "./place";
import type {
  DictationMode,
  DictationPermission,
  Recognizer,
  RecognizerProblem,
  RecognizerSession,
} from "./recognizer";
import { hearWords, NOTHING_HEARD, settleWords, type Transcript, wordsOf } from "./transcript";

/** The recognizer must start listening within this, or the tap has failed. */
export const START_WAIT_MS = 5000;
/** The recognizer can stop, or fail, without saying it has ended. */
export const END_WAIT_MS = 2000;

export type DictationState =
  | "idle"
  | "asking"
  | "starting"
  | "listening"
  | "stopping"
  | "denied"
  | "restricted"
  /** No recognizer: the microphone focuses the field. */
  | "keyboard";

/** What a screen reader says the microphone does. */
export const DICTATION_LABELS: Readonly<Record<DictationState, string>> = {
  idle: "Dictate",
  asking: "Starting dictation",
  starting: "Starting dictation",
  listening: "Stop dictating",
  stopping: "Finishing dictation",
  denied: "Dictate, microphone access is off",
  restricted: "Dictate, speech recognition is restricted",
  keyboard: "Dictate with the keyboard",
};

/** The line under the composer, and whether it offers Settings. */
export type DictationNote = { readonly text: string; readonly settings: boolean };

const PROBLEM_WORDS: Readonly<Record<RecognizerProblem, string>> = {
  unavailable: "Dictation isn't available right now. You can use the microphone on the keyboard.",
  language:
    "This phone can't dictate in your language here. You can use the microphone on the keyboard.",
  network: "Dictation lost its connection. What you said so far is in the message.",
  interrupted: "Dictation stopped because something else needed the microphone.",
  no_speech: "Nothing was heard.",
};

export function problemNote(problem: RecognizerProblem): DictationNote {
  return { text: PROBLEM_WORDS[problem], settings: false };
}

export function refusedNote(
  permission: "denied" | "restricted",
  mode: DictationMode,
): DictationNote {
  if (permission === "restricted") {
    return { text: "Speech recognition is restricted on this phone.", settings: false };
  }
  return {
    text:
      mode === "apple"
        ? "OnCue needs the microphone and Speech Recognition to dictate. Turn them on in Settings."
        : "Microphone access is off for OnCue. Turn it on in Settings to dictate.",
    settings: true,
  };
}

/** The field, as far as dictation reaches it. */
export type DictationField = {
  focus(): void;
  setSelection(start: number, end: number): void;
};

/** What the composer draws the microphone from. */
export type DictationButton = {
  readonly label: string;
  readonly state: DictationState;
  readonly onPress?: () => void;
};

export type Dictation = {
  readonly button: DictationButton;
  readonly note: DictationNote | null;
  /** The microphone's tap, for a screen asked to listen on arrival. */
  readonly press: () => void;
  /** Wraps the field's own change: what the person types ends dictation and stands. */
  readonly onChangeText: (text: string) => void;
  readonly onSelectionChange: (selection: Selection) => void;
  /** Ends dictation with the words kept and clears the line: a send, or a menu over the screen. */
  readonly end: () => void;
};

/** One tap's dictation, from the permission to the recognizer's end. */
type Attempt = {
  readonly place: Place;
  transcript: Transcript;
  session: RecognizerSession | null;
  phase: "asking" | "starting" | "listening" | "stopping";
  /** Ended by the person or the app: every later word and error is ignored. */
  cancelled: boolean;
  problem: RecognizerProblem | null;
  timer: unknown;
};

export function useDictation(input: {
  readonly recognizer: Recognizer | null;
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly field: RefObject<DictationField | null>;
  /** False while another route or sheet covers the screen. */
  readonly focused: boolean;
  /** True while the draft may not change: it is being sent, or is not read yet. */
  readonly blocked: boolean;
  /** Whose draft this is; dictation never carries over to another's. */
  readonly scope: string;
  readonly timers: Timers;
  readonly foreground: ForegroundSignal;
}): Dictation {
  const { recognizer, text, focused, blocked, scope, timers, foreground } = input;
  const latest = useRef(input);
  latest.current = input;
  const [state, setState] = useState<DictationState>(recognizer === null ? "keyboard" : "idle");
  const [note, setNote] = useState<DictationNote | null>(null);
  const attempt = useRef<Attempt | null>(null);
  /** The draft as the person or dictation last wrote it. */
  const known = useRef(text);
  const selection = useRef<Selection | null>(null);
  /** The mode whose permission was refused, to read again on the way back from Settings. */
  const refused = useRef<DictationMode | null>(null);

  const settle = useCallback(
    (tried: Attempt) => {
      timers.clearTimer(tried.timer);
      if (attempt.current !== tried) {
        return;
      }
      attempt.current = null;
      setState("idle");
      if (tried.cancelled) {
        return;
      }
      const heard = wordsOf(tried.transcript).trim() !== "";
      if (tried.problem !== null && !(heard && tried.problem === "no_speech")) {
        setNote(problemNote(tried.problem));
      }
      if (heard && Platform.OS === "android" && selection.current !== null) {
        // iOS keeps the caret after the words by itself.
        const caret = selection.current.start;
        latest.current.field.current?.setSelection(caret, caret);
      }
    },
    [timers],
  );

  const waitFor = useCallback(
    (tried: Attempt, ms: number) => {
      timers.clearTimer(tried.timer);
      tried.timer = timers.setTimer(() => {
        if (tried.phase === "starting") {
          tried.problem = "unavailable";
        }
        tried.session?.drop();
        settle(tried);
      }, ms);
    },
    [timers, settle],
  );

  const cancel = useCallback(() => {
    const tried = attempt.current;
    if (tried === null || tried.cancelled) {
      return;
    }
    tried.cancelled = true;
    if (tried.session === null) {
      // The permission's answer may still come, and starts nothing.
      settle(tried);
      return;
    }
    tried.phase = "stopping";
    setState("stopping");
    waitFor(tried, END_WAIT_MS);
    tried.session.abort();
  }, [settle, waitFor]);

  const write = useCallback((tried: Attempt) => {
    const words = wordsOf(tried.transcript);
    const next = placeWords(tried.place, words);
    if (words === "" || next === known.current) {
      return;
    }
    known.current = next;
    const caret = next.length - tried.place.after.length;
    selection.current = { start: caret, end: caret };
    latest.current.onText(next);
  }, []);

  const listen = useCallback(
    (tried: Attempt, with_: Recognizer, mode: DictationMode) => {
      const session = with_.start(mode, {
        onStart: () => {
          if (tried.cancelled || tried.phase !== "starting") {
            return;
          }
          timers.clearTimer(tried.timer);
          tried.phase = "listening";
          setState("listening");
        },
        onWords: (heard) => {
          if (!tried.cancelled) {
            tried.transcript = hearWords(tried.transcript, heard);
            write(tried);
          }
        },
        onNoMatch: () => {
          tried.transcript = settleWords(tried.transcript);
          tried.problem ??= "no_speech";
        },
        onProblem: (problem) => {
          if (tried.cancelled) {
            return;
          }
          tried.transcript = settleWords(tried.transcript);
          tried.problem =
            tried.problem === null || tried.problem === "no_speech" ? problem : tried.problem;
          tried.phase = "stopping";
          setState("stopping");
          waitFor(tried, END_WAIT_MS);
        },
        onEnd: () => {
          if (tried.phase === "starting") {
            tried.problem ??= "unavailable";
          }
          settle(tried);
        },
      });
      if (session === null) {
        tried.problem = "unavailable";
        settle(tried);
        return;
      }
      tried.session = session;
      tried.phase = "starting";
      setState("starting");
      waitFor(tried, START_WAIT_MS);
      if (tried.place.selected !== "") {
        // iOS keeps the caret a fixed distance from the end as words arrive, which a range would break.
        const caret = tried.place.before.length + tried.place.selected.length;
        latest.current.field.current?.setSelection(caret, caret);
      }
    },
    [timers, settle, waitFor, write],
  );

  const ask = useCallback(
    async (tried: Attempt, with_: Recognizer) => {
      let mode: DictationMode;
      let permission: DictationPermission;
      try {
        mode = with_.mode();
        permission = await with_.permission(mode);
        if (permission === "ask" && !tried.cancelled) {
          permission = await with_.requestPermission(mode);
        }
      } catch {
        tried.problem = "unavailable";
        settle(tried);
        return;
      }
      if (tried.cancelled) {
        return;
      }
      if (permission === "granted") {
        listen(tried, with_, mode);
        return;
      }
      settle(tried);
      // Android may be asked again on the next tap, so a first no says nothing.
      if (permission !== "ask") {
        refused.current = mode;
        setState(permission);
        setNote(refusedNote(permission, mode));
      }
    },
    [settle, listen],
  );

  const press = useCallback(() => {
    const now = latest.current;
    if (now.recognizer === null) {
      now.field.current?.focus();
      return;
    }
    const tried = attempt.current;
    if (tried === null) {
      if (now.blocked) {
        return;
      }
      const next: Attempt = {
        place: placeAt(now.text, selection.current),
        transcript: NOTHING_HEARD,
        session: null,
        phase: "asking",
        cancelled: false,
        problem: null,
        timer: undefined,
      };
      attempt.current = next;
      refused.current = null;
      setNote(null);
      setState("asking");
      void ask(next, now.recognizer);
    } else if (tried.phase === "asking" || tried.phase === "starting") {
      cancel();
    } else if (tried.phase === "listening") {
      tried.phase = "stopping";
      setState("stopping");
      waitFor(tried, END_WAIT_MS);
      tried.session?.stop();
    }
  }, [ask, cancel, waitFor]);

  const onChangeText = useCallback(
    (next: string) => {
      if (attempt.current !== null && next === known.current) {
        // The field repeating what dictation wrote, not the person typing.
        return;
      }
      cancel();
      known.current = next;
      setNote(null);
      latest.current.onText(next);
    },
    [cancel],
  );

  const onSelectionChange = useCallback((next: Selection) => {
    selection.current = next;
  }, []);

  const end = useCallback(() => {
    cancel();
    setNote(null);
  }, [cancel]);

  // The draft changed by neither typing nor dictation (sent and emptied, or read back): the old cursor and words no longer fit it.
  useLayoutEffect(() => {
    if (text !== known.current) {
      known.current = text;
      selection.current = null;
      cancel();
    }
  }, [text, cancel]);

  useEffect(() => {
    if (!focused || blocked) {
      cancel();
    }
  }, [focused, blocked, cancel]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: another draft ends the dictation into this one.
  useEffect(() => cancel, [scope, cancel]);

  useEffect(
    () =>
      foreground.subscribe(() => {
        const mode = refused.current;
        if (mode === null || recognizer === null) {
          return;
        }
        // Back from Settings, perhaps with the microphone allowed.
        void recognizer.permission(mode).then(
          (permission) => {
            if (permission === "granted" && refused.current === mode) {
              refused.current = null;
              setState("idle");
              setNote(null);
            }
          },
          () => undefined,
        );
      }, cancel),
    [foreground, recognizer, cancel],
  );

  return {
    button: {
      label: DICTATION_LABELS[state],
      state,
      ...((blocked && recognizer !== null) || state === "stopping" ? {} : { onPress: press }),
    },
    note,
    press,
    onChangeText,
    onSelectionChange,
    end,
  };
}
