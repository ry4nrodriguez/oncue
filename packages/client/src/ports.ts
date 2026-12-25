/**
 * What a platform provides, passed in by the app that runs the client. The
 * package names no browser, Node, or React Native global, so the browser and
 * the phone each supply these from one module of their own. The shapes are
 * structural and minimal: the browser's own objects satisfy them as they are.
 */

/** A timer the platform returned; the client only hands it back to `clearTimer`. */
export type TimerHandle = unknown;

/** One-shot timers. Clearing `undefined` or a timer that already ran does nothing. */
export interface Timers {
  readonly setTimer: (run: () => void, ms: number) => TimerHandle;
  readonly clearTimer: (timer: TimerHandle) => void;
}

/**
 * A handler type whose parameter is checked both ways, so a platform socket
 * whose handlers take its own richer event type still fits.
 */
type Handler<E> = { bivarianceHack(event: E): void }["bivarianceHack"];

/** What the client reads from a message event. */
export interface SocketMessage {
  readonly data: unknown;
}

/** What the client reads from a close event. */
export interface SocketClose {
  readonly code: number;
}

/** The part of a WebSocket the client drives. */
export interface ClientSocket {
  readonly readyState: number;
  onopen: Handler<unknown> | null;
  onmessage: Handler<SocketMessage> | null;
  onclose: Handler<SocketClose> | null;
  onerror: Handler<unknown> | null;
  send(data: string): void;
  close(): void;
}

/** `readyState` of a socket that can send, as every WebSocket implementation numbers it. */
export const SOCKET_OPEN = 1;

/**
 * Opens a socket to `url`; the platform's WebSocket constructor, or a test's
 * fake. `headers` is given only when the app supplies credentials, read again
 * before every connect, so a token that changed between sockets is the one sent.
 */
export type SocketFactory = (
  url: string,
  headers?: Readonly<Record<string, string>>,
) => ClientSocket;

/**
 * Whether the network is up, and word when that changes. `isOffline` is true
 * only when the platform is sure; a platform that cannot tell answers false.
 */
export interface NetworkSignal {
  readonly isOffline: () => boolean;
  /** Calls back when the platform says the network came back or went; returns the unsubscribe. */
  readonly subscribe: (onOnline: () => void, onOffline: () => void) => () => void;
}

/**
 * Whether the app is in the background, and word when it moves. A phone
 * suspends an app's sockets soon after it leaves the foreground, so the
 * client treats the background as disconnected and the foreground as a
 * reason to try again at once.
 */
export interface ForegroundSignal {
  readonly isBackground: () => boolean;
  /** Calls back when the app comes to the foreground or leaves it; returns the unsubscribe. */
  readonly subscribe: (onForeground: () => void, onBackground: () => void) => () => void;
}

/**
 * Small per-device values, such as a dismissed offer. Either call may throw
 * when storage is unavailable, and callers treat that as nothing stored.
 */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** A fresh, unguessable identifier, such as a command id. */
export type IdGenerator = () => string;

/**
 * Standard base64 to its bytes, as the platform's own decoder reads it, so
 * input it refuses fails the same way. React Native neither provides nor
 * declares `atob`, so each app supplies one.
 */
export type Base64Decoder = (data: string) => Uint8Array;

/** The part of a fetch request the client sets. */
export interface FetchRequest {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** The part of a fetch response the client reads. */
export interface FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/** The platform's `fetch`, against the control plane's origin. */
export type Fetcher = (url: string, request?: FetchRequest) => Promise<FetchResponse>;

/**
 * Headers that prove who is asking. The browser sends its session cookie on
 * its own and supplies none; the phone supplies its bearer token.
 */
export type CredentialsSupplier = () => Promise<Readonly<Record<string, string>>>;
