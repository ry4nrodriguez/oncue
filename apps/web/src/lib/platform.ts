/**
 * The browser's implementations of the client package's ports. This is the
 * one module that reaches the browser's globals on the package's behalf; each
 * reads its global when called, never at import, so a test's stub of the
 * global is what runs.
 */
import type {
  Base64Decoder,
  ClientSocket,
  IdGenerator,
  KeyValueStorage,
  NetworkSignal,
  Timers,
} from "@oncue/client";

/** `localStorage`; a call throws where the browser refuses storage, which callers expect. */
export const browserStorage: KeyValueStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};

export const browserTimers: Timers = {
  setTimer: (run, ms) => window.setTimeout(run, ms),
  clearTimer: (timer) => window.clearTimeout(timer as number | undefined),
};

/**
 * `navigator.onLine` and the window's `online` and `offline` events. Only a
 * definite `false` counts as offline, as some browsers lack the property.
 */
export const browserNetwork: NetworkSignal = {
  isOffline: () => typeof navigator !== "undefined" && navigator.onLine === false,
  subscribe: (onOnline, onOffline) => {
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  },
};

/** The browser's WebSocket, which already has the shape the package drives. */
export function browserSocket(url: string): ClientSocket {
  return new WebSocket(url);
}

export const browserIds: IdGenerator = () => crypto.randomUUID();

/** `atob`, as bytes; it throws on input that is not base64. */
export const browserBase64: Base64Decoder = (data) => {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
};
