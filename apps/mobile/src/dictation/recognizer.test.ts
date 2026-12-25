/**
 * The port over a fake of the native module, which holds one dictation and
 * sends its events to every listener, as the real one does.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, jest } from "@jest/globals";
import { act } from "@testing-library/react-native";
import {
  createRecognizer,
  type DictationMode,
  type NativeRecognizer,
  phoneRecognizer,
  pickLanguage,
  problemOf,
  type Recognizer,
} from "./recognizer";

type Answer = { granted: boolean; canAskAgain: boolean; restricted?: boolean };

function fakeNative(options: { onDevice?: boolean; locales?: readonly string[] | null } = {}) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const calls: string[] = [];
  const answers: Record<string, Answer> = {};
  const permission = (name: string) => async () => {
    calls.push(name);
    return answers[name] ?? { granted: true, canAskAgain: true };
  };
  const starts: Record<string, unknown>[] = [];
  const active = jest.fn();
  const start = jest.fn((value: unknown) => {
    calls.push("start");
    starts.push(value as Record<string, unknown>);
  });
  const native = {
    addListener: (name: string, listener: (event: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set.add(listener));
      return { remove: () => set.delete(listener) };
    },
    getMicrophonePermissionsAsync: permission("read microphone"),
    requestMicrophonePermissionsAsync: permission("ask microphone"),
    getPermissionsAsync: permission("read both"),
    requestPermissionsAsync: permission("ask both"),
    getSupportedLocales: async () => {
      if (options.locales === null) {
        throw new Error("not on this Android");
      }
      const locales = [...(options.locales ?? ["en-GB", "en-US", "fr-FR"])];
      return { locales, installedLocales: locales };
    },
    supportsOnDeviceRecognition: () => options.onDevice ?? true,
    setAudioSessionActiveIOS: active,
    start,
    stop: () => void calls.push("stop"),
    abort: () => void calls.push("abort"),
  } as unknown as NativeRecognizer;
  const emit = (name: string, event: unknown = null) => {
    for (const listener of [...(listeners.get(name) ?? [])]) {
      listener(event);
    }
  };
  const listening = () =>
    ["start", "result", "nomatch", "error", "end"].map((name) => listeners.get(name)?.size ?? 0);
  return { native, calls, answers, starts, start, active, emit, listening };
}

function recorder() {
  const seen: string[] = [];
  return {
    seen,
    events: {
      onStart: () => void seen.push("start"),
      onWords: (heard: { words: string; final: boolean }) =>
        void seen.push(`${heard.final ? "final" : "interim"}:${heard.words}`),
      onNoMatch: () => void seen.push("nomatch"),
      onProblem: (problem: string) => void seen.push(`problem:${problem}`),
      onEnd: () => void seen.push("end"),
    },
  };
}

function phone(native: NativeRecognizer, os = "ios", locale = "en-US"): Recognizer {
  return createRecognizer(native, { os, locale: () => locale }) as Recognizer;
}

/** Lets the supported languages be read, after which the native start is called. */
const begun = () => act(async () => undefined);

describe("without the native module", () => {
  it("is null, as in Expo Go and under Jest", () => {
    expect(createRecognizer(null)).toBeNull();
    expect(phoneRecognizer).toBeNull();
  });

  it("takes only types from the package, whose JavaScript throws where the module is absent", () => {
    const files = (folder: string): string[] =>
      readdirSync(folder).flatMap((name) => {
        const path = join(folder, name);
        return statSync(path).isDirectory() ? files(path) : [path];
      });
    const root = join(__dirname, "..", "..");
    const importing = [...files(join(root, "src")), ...files(join(root, "app"))]
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
      .flatMap((path) => readFileSync(path, "utf8").split(";"))
      .filter((statement) =>
        /(from|import|require)\s*\(?\s*"expo-speech-recognition"/.test(statement),
      );
    expect(importing).toHaveLength(1);
    expect(importing[0]?.trim()).toMatch(/^import type \{/);
  });
});

describe("the mode and its permission", () => {
  it("recognizes on the phone where it can, then by Apple's service, and by Android's default there", () => {
    expect(phone(fakeNative().native).mode()).toBe("on_device");
    expect(phone(fakeNative({ onDevice: false }).native).mode()).toBe("apple");
    expect(phone(fakeNative().native, "android").mode()).toBe("android");
  });

  it.each<[DictationMode, string]>([
    ["on_device", "microphone"],
    ["android", "microphone"],
    ["apple", "both"],
  ])("asks for what %s needs: %s", async (mode, what) => {
    const fake = fakeNative();
    const recognizer = phone(fake.native);
    await recognizer.permission(mode);
    await recognizer.requestPermission(mode);
    expect(fake.calls).toEqual([`read ${what}`, `ask ${what}`]);
  });

  it("reads the system's answer", async () => {
    const fake = fakeNative();
    const recognizer = phone(fake.native);
    const read = async (answer: Answer) => {
      fake.answers["read both"] = answer;
      return recognizer.permission("apple");
    };
    expect(await read({ granted: true, canAskAgain: true })).toBe("granted");
    expect(await read({ granted: false, canAskAgain: true, restricted: false })).toBe("ask");
    expect(await read({ granted: false, canAskAgain: false })).toBe("denied");
    expect(await read({ granted: false, canAskAgain: false, restricted: true })).toBe("restricted");
  });
});

describe("listening", () => {
  it("passes interim, continuous, and the mode, and never asks for a recording", async () => {
    const fake = fakeNative();
    phone(fake.native).start("on_device", recorder().events);
    await begun();
    expect(fake.starts).toEqual([
      {
        lang: "en-US",
        interimResults: true,
        continuous: true,
        maxAlternatives: 1,
        addsPunctuation: true,
        iosTaskHint: "dictation",
        requiresOnDeviceRecognition: true,
      },
    ]);
  });

  it.each<DictationMode>(["apple", "android"])(
    "does not require the phone in %s mode",
    async (mode) => {
      const fake = fakeNative();
      phone(fake.native).start(mode, recorder().events);
      await begun();
      expect(fake.starts[0]).toMatchObject({ requiresOnDeviceRecognition: false });
    },
  );

  it("reports what is heard and how it ends, then nothing more", async () => {
    const fake = fakeNative();
    const { seen, events } = recorder();
    const session = phone(fake.native).start("on_device", events);
    await begun();
    fake.emit("start");
    fake.emit("result", { isFinal: false, results: [{ transcript: "fix" }] });
    fake.emit("result", { isFinal: true, results: [{ transcript: "fix it" }] });
    fake.emit("result", { isFinal: true, results: [] });
    fake.emit("nomatch");
    fake.emit("error", { error: "aborted" });
    fake.emit("error", { error: "network" });
    fake.emit("end");
    expect(seen).toEqual([
      "start",
      "interim:fix",
      "final:fix it",
      "final:",
      "nomatch",
      "problem:network",
      "end",
    ]);
    // Only the guard against a start nobody waits for stays.
    expect(fake.listening()).toEqual([1, 0, 0, 0, 0]);
    session?.stop();
    session?.abort();
    session?.drop();
    expect(fake.calls).toEqual(["start"]);
  });

  it("refuses a second start until the first has ended", async () => {
    const fake = fakeNative();
    const recognizer = phone(fake.native);
    expect(recognizer.start("on_device", recorder().events)).not.toBeNull();
    await begun();
    expect(recognizer.start("on_device", recorder().events)).toBeNull();
    fake.emit("end");
    expect(recognizer.start("on_device", recorder().events)).not.toBeNull();
  });

  it("stops and aborts through the native module", async () => {
    const fake = fakeNative();
    const session = phone(fake.native).start("on_device", recorder().events);
    await begun();
    fake.emit("start");
    session?.stop();
    session?.abort();
    expect(fake.calls).toEqual(["start", "stop", "abort"]);
  });

  it("never reaches the native module when it is ended before the languages are read", async () => {
    const { seen, events } = recorder();
    const fake = fakeNative();
    const recognizer = phone(fake.native);
    recognizer.start("on_device", events)?.abort();
    expect(seen).toEqual(["end"]);
    recognizer.start("on_device", events)?.drop();
    expect(seen).toEqual(["end"]);
    await begun();
    expect(fake.calls).toEqual([]);
    expect(fake.active).not.toHaveBeenCalled();
  });

  it("aborts a native start that arrives after the dictation was ended or given up on", async () => {
    const fake = fakeNative();
    const { seen, events } = recorder();
    const recognizer = phone(fake.native);
    const session = recognizer.start("on_device", events);
    await begun();
    session?.abort();
    fake.emit("start");
    expect(fake.calls).toEqual(["start", "abort", "abort"]);
    session?.drop();
    fake.emit("start");
    expect(fake.calls).toEqual(["start", "abort", "abort", "abort", "abort"]);
    expect(seen).toEqual([]);
    // A next dictation still waiting for its languages does not take that start for its own.
    recognizer.start("on_device", events);
    fake.emit("start");
    expect(fake.calls).toHaveLength(6);
    expect(seen).toEqual([]);
  });

  it("says the recognizer is unavailable when the native start throws", async () => {
    const fake = fakeNative();
    fake.start.mockImplementation(() => {
      throw new Error("bad option");
    });
    const { seen, events } = recorder();
    phone(fake.native).start("on_device", events);
    await begun();
    expect(seen).toEqual(["problem:unavailable", "end"]);
  });
});

describe("the audio session", () => {
  it("is given back on end, and a failure to give it back changes nothing", async () => {
    const fake = fakeNative();
    fake.active.mockImplementation(() => {
      throw new Error("in use");
    });
    const { seen, events } = recorder();
    phone(fake.native).start("on_device", events);
    await begun();
    fake.emit("end");
    expect(fake.active).toHaveBeenCalledWith(false, { notifyOthersOnDeactivation: true });
    expect(seen).toEqual(["end"]);
  });

  it("is iOS's alone", async () => {
    const fake = fakeNative();
    phone(fake.native, "android").start("android", recorder().events);
    await begun();
    fake.emit("end");
    expect(fake.active).not.toHaveBeenCalled();
  });
});

describe("the language", () => {
  it("is the phone's own, then its language and region, then the language's usual region, then any", () => {
    const supported = ["en-AU", "en-US", "es-ES", "es-MX", "yue-CN", "zh-CN", "zh-TW"];
    expect(pickLanguage("en-AU", supported)).toBe("en-AU");
    expect(pickLanguage("en_US", supported)).toBe("en-US");
    expect(pickLanguage("en-US-u-ca-gregory", supported)).toBe("en-US");
    expect(pickLanguage("en-ES", supported)).toBe("en-US");
    expect(pickLanguage("es-AR", supported)).toBe("es-ES");
    expect(pickLanguage("zh-Hant-TW", supported)).toBe("zh-TW");
    expect(pickLanguage("zh-Hans-SG", supported)).toBe("zh-CN");
    expect(pickLanguage("es", ["es_MX"])).toBe("es_MX");
    expect(pickLanguage("is-IS", supported)).toBeNull();
    expect(pickLanguage("is-IS", [])).toBe("is-IS");
  });

  it("is refused in words when the recognizer has none", async () => {
    const fake = fakeNative();
    const { seen, events } = recorder();
    phone(fake.native, "ios", "is-IS").start("on_device", events);
    await begun();
    expect(seen).toEqual(["problem:language", "end"]);
    expect(fake.calls).toEqual([]);
  });

  it("ends once, even for a caller that aborts as it is told the problem", async () => {
    const ended = jest.fn();
    const recognizer = phone(fakeNative().native, "ios", "is-IS");
    const session = recognizer.start("on_device", {
      ...recorder().events,
      onProblem: () => session?.abort(),
      onEnd: ended,
    });
    await begun();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("is the phone's own where the list cannot be read", async () => {
    const fake = fakeNative({ locales: null });
    phone(fake.native, "android", "pt-BR").start("android", recorder().events);
    await begun();
    expect(fake.starts[0]).toMatchObject({ lang: "pt-BR" });
  });

  it("comes from the phone's own settings when nothing else is given", async () => {
    const fake = fakeNative({ locales: null });
    createRecognizer(fake.native)?.start("on_device", recorder().events);
    await begun();
    expect(fake.starts[0]?.lang).toBe(Intl.DateTimeFormat().resolvedOptions().locale);
  });
});

describe("an error", () => {
  it.each([
    ["aborted", null],
    ["no-speech", "no_speech"],
    ["speech-timeout", "no_speech"],
    ["network", "network"],
    ["interrupted", "interrupted"],
    ["language-not-supported", "language"],
    ["not-allowed", "unavailable"],
    ["service-not-allowed", "unavailable"],
    ["audio-capture", "unavailable"],
    ["busy", "unavailable"],
  ] as const)("%s means %s", (error, problem) => {
    expect(problemOf(error)).toBe(problem);
  });
});
