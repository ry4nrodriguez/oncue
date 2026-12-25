import { describe, expect, it, vi } from "vitest";
import {
  currentSubscription,
  decodeKey,
  deviceLabel,
  endpointHashOf,
  madeWithKey,
  notificationPermission,
  type PushEnvironment,
  pushSupport,
  registration,
  turnOff,
  turnOn,
} from "./push-client";

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const KEY = "BAECAwQ";

interface FakeOptions {
  readonly userAgent?: string;
  readonly touch?: number;
  readonly standalone?: boolean;
  readonly push?: boolean;
  readonly permission?: NotificationPermission;
  readonly answer?: NotificationPermission;
  readonly existing?: Partial<PushSubscription> | null;
  readonly registerFails?: boolean;
  readonly subscribeFails?: boolean;
}

function fakeSubscription(endpoint: string, key: Uint8Array | null): PushSubscription {
  return {
    endpoint,
    options: { applicationServerKey: key === null ? null : key.buffer, userVisibleOnly: true },
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
  } as unknown as PushSubscription;
}

function fake(options: FakeOptions = {}) {
  const subscribe = vi.fn(async () => {
    if (options.subscribeFails) {
      throw new Error("push service unavailable");
    }
    return fakeSubscription("https://fcm.googleapis.com/fcm/send/new", decodeKey(KEY));
  });
  const existing =
    options.existing === undefined ? null : (options.existing as PushSubscription | null);
  const worker = { pushManager: { getSubscription: vi.fn(async () => existing), subscribe } };
  const serviceWorker = {
    register: vi.fn(async () => {
      if (options.registerFails) {
        throw new Error("no");
      }
      return worker;
    }),
    ready: Promise.resolve(worker),
    getRegistration: vi.fn(async () => worker),
  };
  const Notification = {
    permission: options.permission ?? "default",
    requestPermission: vi.fn(async () => options.answer ?? "granted"),
  };
  const env = {
    navigator: {
      userAgent: options.userAgent ?? CHROME_MAC,
      maxTouchPoints: options.touch ?? 0,
      standalone: options.standalone,
      serviceWorker,
    },
    window: {
      ...(options.push === false ? {} : { PushManager: class {}, Notification }),
      matchMedia: () => ({ matches: options.standalone === true }),
    },
  } as unknown as PushEnvironment;
  return { env, subscribe, serviceWorker, Notification, worker };
}

describe("pushSupport", () => {
  it("is ready where the APIs exist", () => {
    expect(pushSupport(fake().env)).toBe("ready");
  });

  it("asks an iPhone or iPad in Safari to install OnCue first", () => {
    expect(pushSupport(fake({ userAgent: SAFARI_IPHONE, push: false }).env)).toBe("needs_install");
    expect(pushSupport(fake({ userAgent: SAFARI_IPHONE }).env)).toBe("needs_install");
    // iPadOS says it is a Mac; touch gives it away.
    expect(pushSupport(fake({ touch: 5 }).env)).toBe("needs_install");
    expect(pushSupport(fake({ userAgent: SAFARI_IPHONE, standalone: true }).env)).toBe("ready");
  });

  it("is unsupported elsewhere without the APIs", () => {
    expect(pushSupport(fake({ push: false }).env)).toBe("unsupported");
    expect(notificationPermission(fake({ push: false }).env)).toBe("unsupported");
    expect(notificationPermission(fake({ permission: "denied" }).env)).toBe("denied");
  });
});

describe("deviceLabel", () => {
  it.each([
    [CHROME_MAC, "Chrome on macOS"],
    [SAFARI_IPHONE, "Safari on iOS"],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
      "Firefox on Windows",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0",
      "Edge on Windows",
    ],
    [
      "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
      "Chrome on Android",
    ],
    ["Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/133.0", "Firefox on Linux"],
    ["curl/8.0", "Browser"],
  ])("names %s", (ua, label) => {
    expect(deviceLabel(ua)).toBe(label);
  });
});

describe("subscriptions", () => {
  it("compares a subscription's key with the deployment's", () => {
    expect(madeWithKey(fakeSubscription("e", decodeKey(KEY)), KEY)).toBe(true);
    expect(madeWithKey(fakeSubscription("e", new Uint8Array([4, 1])), KEY)).toBe(false);
    expect(madeWithKey(fakeSubscription("e", new Uint8Array([4, 1, 2, 3, 9])), KEY)).toBe(false);
    expect(madeWithKey(fakeSubscription("e", null), KEY)).toBe(false);
  });

  it("hashes an endpoint as the server does", async () => {
    expect(await endpointHashOf("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("asks permission, then subscribes under the deployment's key", async () => {
    const { env, subscribe, Notification } = fake();
    const result = await turnOn(KEY, env);
    expect(Notification.requestPermission).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: decodeKey(KEY),
    });
    expect(result).toEqual({
      kind: "subscribed",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/new",
        keys: { p256dh: "p", auth: "a" },
      },
    });
  });

  it("keeps a subscription made under the same key, and replaces one made under another", async () => {
    const same = fakeSubscription("https://fcm.googleapis.com/fcm/send/same", decodeKey(KEY));
    const kept = fake({ existing: same });
    expect((await turnOn(KEY, kept.env)).kind).toBe("subscribed");
    expect(kept.subscribe).not.toHaveBeenCalled();
    const old = fakeSubscription("https://fcm.googleapis.com/fcm/send/old", new Uint8Array([4, 9]));
    const replaced = fake({ existing: old });
    await turnOn(KEY, replaced.env);
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(replaced.subscribe).toHaveBeenCalled();
  });

  it("reports a refusal and a failure", async () => {
    expect(await turnOn(KEY, fake({ answer: "denied" }).env)).toEqual({ kind: "denied" });
    expect(await turnOn(KEY, fake({ registerFails: true }).env)).toEqual({ kind: "failed" });
    expect(await turnOn(KEY, fake({ subscribeFails: true }).env)).toEqual({ kind: "failed" });
    expect(await registration(fake({ registerFails: true }).env)).toBeNull();
  });

  it("reads and ends this browser's subscription without prompting", async () => {
    const existing = fakeSubscription("https://fcm.googleapis.com/fcm/send/x", decodeKey(KEY));
    const granted = fake({ permission: "granted", existing });
    expect(await currentSubscription(granted.env)).toBe(existing);
    await turnOff(granted.env);
    expect(existing.unsubscribe).toHaveBeenCalled();
    expect(await currentSubscription(fake({ permission: "default", existing }).env)).toBeNull();
    const broken = fake({ permission: "granted" });
    broken.serviceWorker.getRegistration.mockRejectedValue(new Error("no"));
    expect(await currentSubscription(broken.env)).toBeNull();
    const none = fake({ permission: "granted" });
    none.serviceWorker.getRegistration.mockResolvedValue(undefined as never);
    expect(await currentSubscription(none.env)).toBeNull();
    await turnOff(fake({ permission: "default" }).env);
  });
});
