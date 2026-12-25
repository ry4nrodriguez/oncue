/**
 * The browser's half of Web Push (record 17): whether this browser can take
 * notifications, asking for permission (only ever from a click), the service
 * worker, and its subscription. Every function takes the browser objects it
 * uses, so tests pass fakes and nothing here reaches a real push service.
 */

export interface PushEnvironment {
  readonly navigator: Navigator;
  readonly window: Window & typeof globalThis;
}

function realEnvironment(): PushEnvironment {
  return { navigator, window };
}

export type PushSupport =
  /** Service worker, Push API, and notifications are all here. */
  | "ready"
  /** iPhone or iPad in Safari: Web Push works only from the Home Screen app. */
  | "needs_install"
  | "unsupported";

function isAppleMobile(env: PushEnvironment): boolean {
  const ua = env.navigator.userAgent;
  // iPadOS reports itself as a Mac; its touch points give it away.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && env.navigator.maxTouchPoints > 1);
}

function isStandalone(env: PushEnvironment): boolean {
  const media = env.window.matchMedia?.("(display-mode: standalone)");
  return media?.matches === true || (env.navigator as { standalone?: boolean }).standalone === true;
}

export function pushSupport(env: PushEnvironment = realEnvironment()): PushSupport {
  const supported =
    "serviceWorker" in env.navigator && "PushManager" in env.window && "Notification" in env.window;
  if (supported && (!isAppleMobile(env) || isStandalone(env))) {
    return "ready";
  }
  return isAppleMobile(env) && !isStandalone(env) ? "needs_install" : "unsupported";
}

export type PermissionState = NotificationPermission | "unsupported";

export function notificationPermission(env: PushEnvironment = realEnvironment()): PermissionState {
  return "Notification" in env.window ? env.window.Notification.permission : "unsupported";
}

/** "Chrome on macOS", from the user agent, for the device list. Display only. */
export function deviceLabel(userAgent: string): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Browser";
  const system = /iPhone|iPad|iPod/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /Mac OS X|Macintosh/.test(userAgent)
        ? "macOS"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : null;
  return system === null ? browser : `${browser} on ${system}`;
}

export function decodeKey(base64Url: string): Uint8Array {
  const padded = base64Url.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Whether a subscription was made under this public key. */
export function madeWithKey(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options?.applicationServerKey;
  if (key === null || key === undefined) {
    return false;
  }
  const made = new Uint8Array(key);
  const wanted = decodeKey(publicKey);
  return made.length === wanted.length && made.every((byte, index) => byte === wanted[index]);
}

export async function endpointHashOf(endpoint: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The service worker that shows notifications. It has no fetch handler, so it changes no page load. */
export const SERVICE_WORKER_URL = "/sw.js";

export async function registration(
  env: PushEnvironment = realEnvironment(),
): Promise<ServiceWorkerRegistration | null> {
  try {
    await env.navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: "/" });
    return await env.navigator.serviceWorker.ready;
  } catch {
    return null;
  }
}

export type TurnOnResult =
  | { readonly kind: "subscribed"; readonly subscription: PushSubscriptionJSON }
  | { readonly kind: "denied" }
  | { readonly kind: "failed" };

/**
 * Asks for permission (call it from a click: browsers ignore or punish a
 * prompt nobody asked for), then subscribes under the deployment's key. A
 * subscription made under another key is replaced.
 */
export async function turnOn(
  publicKey: string,
  env: PushEnvironment = realEnvironment(),
): Promise<TurnOnResult> {
  const permission = await env.window.Notification.requestPermission();
  if (permission !== "granted") {
    return { kind: "denied" };
  }
  const worker = await registration(env);
  if (worker === null) {
    return { kind: "failed" };
  }
  try {
    const existing = await worker.pushManager.getSubscription();
    if (existing !== null && madeWithKey(existing, publicKey)) {
      return { kind: "subscribed", subscription: existing.toJSON() };
    }
    await existing?.unsubscribe();
    const subscription = await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeKey(publicKey) as BufferSource,
    });
    return { kind: "subscribed", subscription: subscription.toJSON() };
  } catch {
    return { kind: "failed" };
  }
}

/** This browser's subscription, when it has one. Never prompts. */
export async function currentSubscription(
  env: PushEnvironment = realEnvironment(),
): Promise<PushSubscription | null> {
  if (pushSupport(env) !== "ready" || notificationPermission(env) !== "granted") {
    return null;
  }
  try {
    const worker = await env.navigator.serviceWorker.getRegistration("/");
    return (await worker?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

/** Ends this browser's subscription locally; the caller removes the row. */
export async function turnOff(env: PushEnvironment = realEnvironment()): Promise<void> {
  const subscription = await currentSubscription(env);
  await subscription?.unsubscribe().catch(() => false);
}
