/**
 * The phone's speech recognizer behind a small port: iOS's and Android's own,
 * through the native module of `expo-speech-recognition`. Only types come
 * from the package, because its JavaScript throws at import where the native
 * module is absent, as in Expo Go.
 *
 * On iOS, speech is recognized on the phone wherever the phone can do it, and
 * otherwise by Apple's service. The choice is made once per tap and kept, so
 * a recognizer that fails on the phone never goes on over the network.
 */
import { requireOptionalNativeModule } from "expo";
import type {
  ExpoSpeechRecognitionErrorCode,
  ExpoSpeechRecognitionModule,
} from "expo-speech-recognition";
import { Platform } from "react-native";

/** Recognized on this phone; by Apple's service; or by Android's default recognizer. */
export type DictationMode = "on_device" | "apple" | "android";

/** `ask`: not granted, and the system can still be asked. */
export type DictationPermission = "granted" | "ask" | "denied" | "restricted";

export type RecognizerProblem =
  | "unavailable"
  | "language"
  | "network"
  | "interrupted"
  | "no_speech";

export type RecognizerEvents = {
  readonly onStart: () => void;
  readonly onWords: (heard: { readonly words: string; readonly final: boolean }) => void;
  /** A stretch with no words in it. Listening may go on. */
  readonly onNoMatch: () => void;
  /** Listening is over, and the end should follow. */
  readonly onProblem: (problem: RecognizerProblem) => void;
  /** The last event of a dictation; none follows it. */
  readonly onEnd: () => void;
};

export type RecognizerSession = {
  /** Stops listening; the last words may still arrive before the end. */
  readonly stop: () => void;
  /** Stops at once, with no more words. */
  readonly abort: () => void;
  /** Gives up on an end that never came: aborts, and reports nothing more. */
  readonly drop: () => void;
};

export type Recognizer = {
  readonly mode: () => DictationMode;
  readonly permission: (mode: DictationMode) => Promise<DictationPermission>;
  readonly requestPermission: (mode: DictationMode) => Promise<DictationPermission>;
  /** Null when another dictation has not ended yet. */
  readonly start: (mode: DictationMode, events: RecognizerEvents) => RecognizerSession | null;
};

type SpeechModule = typeof ExpoSpeechRecognitionModule;

/** The part of the native module used here, which a test fakes. */
export type NativeRecognizer = Pick<
  SpeechModule,
  | "abort"
  | "addListener"
  | "getMicrophonePermissionsAsync"
  | "getPermissionsAsync"
  | "getSupportedLocales"
  | "requestMicrophonePermissionsAsync"
  | "requestPermissionsAsync"
  | "setAudioSessionActiveIOS"
  | "start"
  | "stop"
  | "supportsOnDeviceRecognition"
>;

type PermissionAnswer = {
  readonly granted: boolean;
  readonly canAskAgain: boolean;
  readonly restricted?: boolean;
};

function permissionOf(answer: PermissionAnswer): DictationPermission {
  if (answer.granted) {
    return "granted";
  }
  if (answer.restricted === true) {
    return "restricted";
  }
  return answer.canAskAgain ? "ask" : "denied";
}

/**
 * What an error means to the person; null for one that says nothing new. The
 * permission was read before listening, so `not-allowed` is the recognizer
 * refusing.
 */
export function problemOf(error: ExpoSpeechRecognitionErrorCode): RecognizerProblem | null {
  switch (error) {
    case "aborted":
      return null;
    case "no-speech":
    case "speech-timeout":
      return "no_speech";
    case "network":
      return "network";
    case "interrupted":
      return "interrupted";
    case "language-not-supported":
      return "language";
    default:
      return "unavailable";
  }
}

/**
 * The supported locale to listen in: the phone's own, then its language and
 * region without a script, then the language's usual region, then any of the
 * language. Null when the recognizer has none; with no list, the phone's own.
 */
export function pickLanguage(phone: string, supported: readonly string[]): string | null {
  const own = phone.replaceAll("_", "-").replace(/-u-.*$/, "");
  if (supported.length === 0) {
    return own;
  }
  const language = own.replace(/-.*$/, "").toLowerCase();
  const region = own
    .split("-")
    .slice(1)
    .find((part) => /^([A-Za-z]{2}|\d{3})$/.test(part));
  const usual = language === "en" ? "en-US" : `${language}-${language}`;
  const wanted = [own, ...(region === undefined ? [] : [`${language}-${region}`]), usual];
  const named = (locale: string) => locale.replaceAll("_", "-").toLowerCase();
  for (const candidate of wanted) {
    const match = supported.find((locale) => named(locale) === candidate.toLowerCase());
    if (match !== undefined) {
      return match;
    }
  }
  return supported.find((locale) => named(locale).split("-")[0] === language) ?? null;
}

const phoneLocale = () => Intl.DateTimeFormat().resolvedOptions().locale;

export function createRecognizer(
  native: NativeRecognizer | null,
  platform: { readonly os: string; readonly locale: () => string } = {
    os: Platform.OS,
    locale: phoneLocale,
  },
): Recognizer | null {
  if (native === null) {
    return null;
  }
  const ios = platform.os === "ios";
  /** The one dictation the native module can hold: whether it was begun there, and told to finish. */
  let current: { finishing: boolean; begun: boolean } | null = null;
  let guarded = false;

  /**
   * A native start finishes after its call returns, so one that was cancelled
   * early can still begin listening. Nothing would show that the microphone
   * is on, so a start nobody waits for is aborted.
   */
  const guardStarts = () => {
    if (!guarded) {
      guarded = true;
      native.addListener("start", () => {
        if (current === null || !current.begun || current.finishing) {
          native.abort();
        }
      });
    }
  };

  const giveBackAudio = () => {
    if (!ios) {
      return;
    }
    try {
      // The package takes the audio session and never gives it back, which would keep other audio paused.
      native.setAudioSessionActiveIOS(false, { notifyOthersOnDeactivation: true });
    } catch {
      // Something else already has it.
    }
  };

  const supportedLocales = async (): Promise<readonly string[]> => {
    try {
      return (await native.getSupportedLocales({})).locales;
    } catch {
      return [];
    }
  };

  return {
    mode: () => (!ios ? "android" : native.supportsOnDeviceRecognition() ? "on_device" : "apple"),
    // The system's speech prompt says audio goes to Apple, so on-device dictation asks for the microphone alone.
    permission: async (mode) =>
      permissionOf(
        await (mode === "apple"
          ? native.getPermissionsAsync()
          : native.getMicrophonePermissionsAsync()),
      ),
    requestPermission: async (mode) =>
      permissionOf(
        await (mode === "apple"
          ? native.requestPermissionsAsync()
          : native.requestMicrophonePermissionsAsync()),
      ),
    start: (mode, events) => {
      if (current !== null) {
        return null;
      }
      guardStarts();
      const session = { finishing: false, begun: false };
      current = session;
      let over = false;
      let listeners: readonly { remove: () => void }[] = [];
      const finish = () => {
        if (over) {
          return false;
        }
        over = true;
        for (const listener of listeners) {
          listener.remove();
        }
        current = null;
        if (session.begun) {
          giveBackAudio();
        }
        return true;
      };
      const end = () => {
        if (finish()) {
          events.onEnd();
        }
      };
      const begin = (lang: string) => {
        listeners = [
          native.addListener("start", () => {
            if (!session.finishing) {
              events.onStart();
            }
          }),
          native.addListener("result", (event) =>
            events.onWords({
              words: event.results[0]?.transcript ?? "",
              final: event.isFinal,
            }),
          ),
          native.addListener("nomatch", events.onNoMatch),
          native.addListener("error", (event) => {
            const problem = problemOf(event.error);
            if (problem !== null) {
              events.onProblem(problem);
            }
          }),
          native.addListener("end", end),
        ];
        session.begun = true;
        native.start({
          lang,
          interimResults: true,
          continuous: true,
          maxAlternatives: 1,
          addsPunctuation: true,
          iosTaskHint: "dictation",
          requiresOnDeviceRecognition: mode === "on_device",
        });
      };
      void supportedLocales().then((supported) => {
        if (over) {
          return;
        }
        const lang = pickLanguage(platform.locale(), supported);
        if (lang === null) {
          events.onProblem("language");
          end();
          return;
        }
        try {
          begin(lang);
        } catch {
          events.onProblem("unavailable");
          end();
        }
      });
      const finishWith = (call: () => void) => {
        if (over) {
          return;
        }
        session.finishing = true;
        if (session.begun) {
          call();
        } else {
          end();
        }
      };
      return {
        stop: () => finishWith(() => native.stop()),
        abort: () => finishWith(() => native.abort()),
        drop: () => {
          if (over) {
            return;
          }
          if (session.begun) {
            native.abort();
          }
          finish();
        },
      };
    },
  };
}

/** Null in Expo Go, where the native module does not exist. */
export const phoneRecognizer: Recognizer | null = createRecognizer(
  requireOptionalNativeModule<NativeRecognizer>("ExpoSpeechRecognition"),
);
