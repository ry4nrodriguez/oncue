/**
 * The session list's socket: it hears that the list changed and asks its owner
 * to read it again. It carries no row, so it needs no history and no replay; a
 * reconnect is followed by one read, which covers whatever was missed.
 */

import {
  KEEPALIVE_REQUEST,
  type ListChangePace,
  parseWorkspaceFrame,
  WORKSPACE_SOCKET_PATH,
} from "@oncue/protocol";
import { CONNECT_TIMEOUT_MS, OFFLINE_RETRY_MS, STABLE_AFTER_MS } from "./commands";
import {
  type ClientSocket,
  type CredentialsSupplier,
  type NetworkSignal,
  SOCKET_OPEN,
  type SocketFactory,
  type TimerHandle,
  type Timers,
} from "./ports";
import { backoffDelay } from "./transport";

/** The least time between two reads the socket asks for, however many sessions changed. */
export const LIST_READ_SPACING_MS: Record<ListChangePace, number> = { now: 1_000, soon: 5_000 };

/**
 * After this many failures in a row the retry slows to `SLOW_RETRY_MS`, because
 * a control plane with no such socket, or out of its daily quota, refuses every
 * try and each one is billed. The list polls meanwhile.
 */
export const FAST_RETRIES = 10;
export const SLOW_RETRY_MS = 60_000;

export type WorkspaceSocketPlatform = {
  readonly createSocket: SocketFactory;
  /** The control plane's origin, `https://...`. */
  readonly origin: string;
  readonly timers: Timers;
  readonly network: NetworkSignal;
  readonly keepalive: { readonly intervalMs: number; readonly timeoutMs: number };
  /** For a client with no cookie; as the session socket's. */
  readonly credentials?: {
    readonly headers: CredentialsSupplier;
    readonly refresh: () => Promise<boolean>;
  };
};

export type WorkspaceSocketListener = {
  /** Whether changes are being heard; false from the first moment they may not be. */
  readonly onLive: (live: boolean) => void;
  /** Read the list now. Called on every connect and, spaced out, on every change. */
  readonly onRead: () => void;
  /** Whether an activity line is worth a read now; a hidden tab says no. */
  readonly wantsSoon?: () => boolean;
};

export type WorkspaceSocket = {
  /** The person is looking again: ask an open socket whether it still works, and replace any other at once. */
  readonly probe: () => void;
  readonly close: () => void;
};

export function openWorkspaceSocket(
  platform: WorkspaceSocketPlatform,
  listener: WorkspaceSocketListener,
): WorkspaceSocket {
  const { timers, network, keepalive, credentials } = platform;
  const url = `${platform.origin.replace(/^http/, "ws")}${WORKSPACE_SOCKET_PATH}`;
  let socket: ClientSocket | null = null;
  let live = false;
  let closed = false;
  let failures = 0;
  // Counts connects, so a credential read that outlives its connect opens nothing.
  let connects = 0;
  let refreshTried = false;
  let retryTimer: TimerHandle;
  let connectTimer: TimerHandle;
  let stableTimer: TimerHandle;
  let pingTimer: TimerHandle;
  let replyTimer: TimerHandle;
  let readTimer: TimerHandle;
  let readPace: ListChangePace | null = null;
  let lastReadAt = Number.NEGATIVE_INFINITY;

  function setLive(next: boolean) {
    if (live !== next) {
      live = next;
      listener.onLive(next);
    }
  }

  function read() {
    timers.clearTimer(readTimer);
    readPace = null;
    lastReadAt = Date.now();
    listener.onRead();
  }

  function askForRead(pace: ListChangePace) {
    if (readPace === "now" || readPace === pace) {
      return;
    }
    const waitMs = lastReadAt + LIST_READ_SPACING_MS[pace] - Date.now();
    if (waitMs <= 0) {
      read();
      return;
    }
    timers.clearTimer(readTimer);
    readPace = pace;
    readTimer = timers.setTimer(read, waitMs);
  }

  /** Detaches the current socket so nothing it does later is heard, and closes it. */
  function retire() {
    connects += 1;
    for (const timer of [retryTimer, connectTimer, stableTimer, pingTimer, replyTimer]) {
      timers.clearTimer(timer);
    }
    const old = socket;
    socket = null;
    if (old !== null) {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      old.close();
    }
    setLive(false);
  }

  function scheduleRetry() {
    retire();
    failures += 1;
    retryTimer = timers.setTimer(
      open,
      failures > FAST_RETRIES ? SLOW_RETRY_MS : backoffDelay(failures),
    );
  }

  function ping(current: ClientSocket) {
    if (socket !== current || current.readyState !== SOCKET_OPEN) {
      return;
    }
    current.send(KEEPALIVE_REQUEST);
    timers.clearTimer(replyTimer);
    replyTimer = timers.setTimer(scheduleRetry, keepalive.timeoutMs);
    timers.clearTimer(pingTimer);
    pingTimer = timers.setTimer(() => ping(current), keepalive.intervalMs);
  }

  /** `tryOffline` opens a socket even while the platform says it is offline. */
  function open(tryOffline = false) {
    if (closed) {
      return;
    }
    retire();
    if (network.isOffline() && !tryOffline) {
      retryTimer = timers.setTimer(() => open(true), OFFLINE_RETRY_MS);
      return;
    }
    connectTimer = timers.setTimer(scheduleRetry, CONNECT_TIMEOUT_MS);
    if (credentials === undefined) {
      dial(undefined);
      return;
    }
    const ticket = connects;
    credentials.headers().then(
      (headers) => {
        if (connects === ticket) {
          dial(headers);
        }
      },
      () => {
        if (connects === ticket) {
          scheduleRetry();
        }
      },
    );
  }

  function dial(headers: Readonly<Record<string, string>> | undefined) {
    const next =
      headers === undefined ? platform.createSocket(url) : platform.createSocket(url, headers);
    socket = next;
    next.onmessage = (event) => {
      // Any frame proves the link, the keepalive's reply among them.
      timers.clearTimer(replyTimer);
      const frame = parseWorkspaceFrame(event.data);
      if (frame === null) {
        return;
      }
      if (frame.type === "workspace.connected") {
        timers.clearTimer(connectTimer);
        refreshTried = false;
        stableTimer = timers.setTimer(() => {
          failures = 0;
        }, STABLE_AFTER_MS);
        pingTimer = timers.setTimer(() => ping(next), keepalive.intervalMs);
        setLive(true);
        // Whatever changed while nothing was heard is in this read.
        read();
        return;
      }
      if (frame.pace === "now" || (listener.wantsSoon?.() ?? true)) {
        askForRead(frame.pace);
      }
    };
    next.onclose = (event) => {
      if (event.code === 4403) {
        // Not allowed in at all: no retry can change that.
        retire();
        return;
      }
      // A browser's cookie may be a moment stale after sleep and needs only the
      // ordinary retry; a bearer is replaced once, and a refusal after that is
      // the end of the sign-in.
      if (event.code === 4401 && credentials !== undefined) {
        retire();
        if (refreshTried) {
          return;
        }
        refreshTried = true;
        const ticket = connects;
        credentials.refresh().then(
          (fresh) => {
            if (fresh && connects === ticket) {
              open();
            }
          },
          () => undefined,
        );
        return;
      }
      scheduleRetry();
    };
    next.onerror = scheduleRetry;
  }

  function probe() {
    failures = 0;
    if (socket !== null && socket.readyState === SOCKET_OPEN) {
      ping(socket);
    } else {
      open();
    }
  }

  open();
  const unsubscribe = network.subscribe(probe, () => undefined);

  return {
    probe,
    close: () => {
      closed = true;
      unsubscribe();
      timers.clearTimer(readTimer);
      retire();
    },
  };
}
