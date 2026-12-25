import {
  type CommandType,
  type EphemeralEventType,
  type HeldMessageView,
  KEEPALIVE_REQUEST,
  type ProtocolEventOf,
  parseQueueFrame,
  parseSideFrame,
  QUEUE_FRAME_PREFIX,
  SIDE_FRAME_PREFIX,
  type SideFrame,
  TERMINAL_FRAME_PREFIX,
} from "@oncue/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CONNECT_TIMEOUT_MS,
  OFFLINE_RETRY_MS,
  type OutgoingCommand,
  type SendOptions,
  type SendResult,
  type SessionConnection,
  type SideChannel,
  STABLE_AFTER_MS,
  type TerminalChannel,
} from "../commands";
import {
  commitEvent,
  commitEvents,
  dropLive,
  emptyStore,
  liveEvent,
  resumeFrom,
  type SessionStore,
} from "../event-store";
import {
  type ClientSocket,
  type CredentialsSupplier,
  type ForegroundSignal,
  type NetworkSignal,
  SOCKET_OPEN,
  type SocketClose,
  type SocketFactory,
  type SocketMessage,
  type TimerHandle,
  type Timers,
} from "../ports";
import { continueFrom } from "../sequence";
import {
  backoffDelay,
  type ConnectionState,
  type HeldEvent,
  parseFrame,
  socketUrl,
} from "../transport";

/** Close codes `worker/auth/authorize.ts` uses for a denied upgrade. */
const DENIAL_CLOSE_CODES = new Set([4401, 4403]);

/**
 * Sign-in for a client that sends its own credentials on the socket, rather
 * than a cookie the platform attaches by itself.
 */
export type SessionCredentials = {
  /** Read before every connect and passed to `createSocket`. */
  readonly headers: CredentialsSupplier;
  /**
   * Gets a fresh credential after the server closed a socket with 4401.
   * Asked once until a socket is answered again; false means none can be had,
   * and the refusal then stands.
   */
  readonly refresh: () => Promise<boolean>;
};

/** A small frame sent on a quiet socket, and how long to wait for any frame back. */
export type KeepaliveOptions = {
  readonly intervalMs: number;
  readonly timeoutMs: number;
};

/**
 * For a client that keeps its own copy of the event log. The hook then holds
 * the log strictly: it applies only events that follow the last one held with
 * no hole, reports each run of them, and drops a frame that would leave a
 * hole, reconnecting from the last event held so the server sends it again.
 */
export type SessionHistory = {
  /** Events already held for this session, folded before the first socket opens. */
  readonly seed: readonly HeldEvent[];
  /**
   * Hears the events each frame added, in order and following the last ones
   * reported. An entry this build cannot read is among them, so the saved log
   * keeps no hole and a newer build can read it.
   */
  readonly onCommitted: (events: readonly HeldEvent[]) => void;
};

/**
 * What the app supplies for the session socket. The browser passes the first
 * four; the others are for a phone, and each changes nothing when absent.
 */
export type SessionPlatform = {
  readonly createSocket: SocketFactory;
  /** The control plane's origin, `https://...`; the socket dials its `wss://` form. */
  readonly origin: string;
  readonly timers: Timers;
  readonly network: NetworkSignal;
  /** Coming to the foreground probes at once, as the network coming back does; the background closes the socket. */
  readonly foreground?: ForegroundSignal;
  readonly credentials?: SessionCredentials;
  readonly keepalive?: KeepaliveOptions;
  readonly history?: SessionHistory;
  /**
   * The least time between two applications of live frames. The first after a
   * quiet spell applies at once; the rest wait and apply together, so a fast
   * answer does not render the screen for every delta. Committed events never
   * wait, and what waits applies before them.
   */
  readonly liveBatchMs?: number;
};

const NOTHING_HELD: readonly HeldMessageView[] = [];

type Queued = { readonly command: OutgoingCommand; readonly onSent: (() => void) | undefined };

/**
 * Owns the socket and the store for one session. A reconnect resumes from the
 * last applied sequence and drops the transient buffer first, since the replay
 * carries everything durable. At most one socket is live: opening another
 * closes the last, and a socket that is no longer current is ignored.
 */
export function useSession(sessionId: string | null, platform: SessionPlatform): SessionConnection {
  const [store, setStore] = useState<SessionStore>(emptyStore);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [denied, setDenied] = useState(false);
  const [held, setHeld] = useState<readonly HeldMessageView[]>(NOTHING_HELD);
  const storeRef = useRef(store);
  storeRef.current = store;
  // `sendCommand` runs outside the effect's closure, so it reads the socket from a ref.
  const socketRef = useRef<ClientSocket | null>(null);
  // Commands waiting for the next open socket, in the order they were sent.
  const outbox = useRef(new Map<string, Queued>());
  const terminalListeners = useRef(new Set<(frame: string) => void>());
  const sideListeners = useRef(new Set<(frame: SideFrame) => void>());
  const [epoch, setEpoch] = useState(0);

  // A ref, so an inline factory does not reopen the socket on every render.
  const optionsRef = useRef(platform);
  optionsRef.current = platform;

  const write = useCallback(
    (socket: ClientSocket, command: OutgoingCommand) => {
      socket.send(
        JSON.stringify({
          type: "command",
          command: {
            commandId: command.commandId,
            sessionId,
            runId: command.runId,
            issuedAt: new Date().toISOString(),
            expected: command.expected,
            type: command.type,
            payload: command.payload,
          },
        }),
      );
    },
    [sessionId],
  );

  useEffect(() => {
    if (sessionId === null) {
      return;
    }

    let attempt = 0;
    let socket: ClientSocket | null = null;
    let retryTimer: TimerHandle;
    let connectTimer: TimerHandle;
    let stableTimer: TimerHandle;
    let pingTimer: TimerHandle;
    let replyTimer: TimerHandle;
    let liveTimer: TimerHandle;
    let closed = false;
    // Counts connects, so a credential read that finishes after its connect
    // was abandoned does not open a socket.
    let connects = 0;
    // A 4401 is answered with one fresh credential until a socket is answered again.
    let refreshTried = false;
    const queued = outbox.current;
    queued.clear();
    setDenied(false);
    setHeld(NOTHING_HELD);

    const base = optionsRef.current.origin;
    const { timers, network, foreground, credentials, keepalive, history, liveBatchMs } =
      optionsRef.current;
    let background = foreground?.isBackground() ?? false;

    // With a history the hook keeps its own count of what it holds, because
    // the store's state lags a burst of frames until React renders.
    let held = 0;
    if (history !== undefined) {
      const seeded = continueFrom(0, history.seed);
      const events = seeded.kind === "next" ? seeded.events : [];
      held = events.at(-1)?.sessionSequence ?? 0;
      const store = commitEvents(emptyStore(), events);
      storeRef.current = store;
      setStore(store);
    }

    /**
     * Applies a frame's committed events under the history's rule; false when
     * they would leave a hole, and the socket is then replaced.
     */
    function admitHistory(events: readonly HeldEvent[]): boolean {
      if (history === undefined) {
        setStore((current) => commitEvents(current, events));
        return true;
      }
      const next = continueFrom(held, events);
      if (next.kind === "gap") {
        scheduleRetry();
        return false;
      }
      if (next.events.length > 0) {
        held = next.events.at(-1)?.sessionSequence ?? held;
        setStore((current) => commitEvents(current, next.events));
        history.onCommitted(next.events);
      }
      return true;
    }

    // Live frames waiting to be applied together, and whether the wait is running.
    let waitingLive: ProtocolEventOf<EphemeralEventType>[] = [];
    let liveWait = false;

    function applyWaitingLive() {
      if (waitingLive.length === 0) {
        return;
      }
      const events = waitingLive;
      waitingLive = [];
      setStore((current) => events.reduce(liveEvent, current));
    }

    function admitLive(event: ProtocolEventOf<EphemeralEventType>) {
      waitingLive.push(event);
      if (liveWait) {
        return;
      }
      applyWaitingLive();
      if (liveBatchMs !== undefined) {
        waitForLive(liveBatchMs);
      }
    }

    function waitForLive(ms: number) {
      liveWait = true;
      liveTimer = timers.setTimer(() => {
        liveWait = false;
        if (waitingLive.length > 0) {
          applyWaitingLive();
          waitForLive(ms);
        }
      }, ms);
    }

    function offline() {
      return network.isOffline();
    }

    /** Detaches the current socket so nothing it does later reaches this hook, and closes it. */
    function retire() {
      connects += 1;
      timers.clearTimer(connectTimer);
      timers.clearTimer(stableTimer);
      timers.clearTimer(pingTimer);
      timers.clearTimer(replyTimer);
      timers.clearTimer(liveTimer);
      liveWait = false;
      applyWaitingLive();
      const old = socket;
      socket = null;
      if (socketRef.current === old) {
        socketRef.current = null;
      }
      if (old !== null) {
        old.onopen = null;
        old.onmessage = null;
        old.onclose = null;
        old.onerror = null;
        old.close();
      }
    }

    /** The current socket failed or was abandoned: back off and try again. */
    function scheduleRetry() {
      retire();
      attempt += 1;
      setConnection(offline() ? "offline" : "reconnecting");
      timers.clearTimer(retryTimer);
      retryTimer = timers.setTimer(open, backoffDelay(attempt));
    }

    /** Sends a keepalive now, and the next one an interval later. */
    function ping(current: ClientSocket) {
      if (keepalive === undefined || socket !== current || current.readyState !== SOCKET_OPEN) {
        return;
      }
      current.send(KEEPALIVE_REQUEST);
      timers.clearTimer(replyTimer);
      replyTimer = timers.setTimer(() => {
        if (socket === current) {
          scheduleRetry();
        }
      }, keepalive.timeoutMs);
      timers.clearTimer(pingTimer);
      pingTimer = timers.setTimer(() => ping(current), keepalive.intervalMs);
    }

    /** `tryOffline` opens a socket even while the browser says it is offline. */
    function open(tryOffline = false) {
      if (closed || background) {
        return;
      }
      retire();
      timers.clearTimer(retryTimer);
      if (offline() && !tryOffline) {
        setConnection("offline");
        retryTimer = timers.setTimer(() => open(true), OFFLINE_RETRY_MS);
        return;
      }

      // Replayed history supersedes anything buffered from the old stream.
      setStore((current) => dropLive(current));
      setConnection(offline() ? "offline" : attempt === 0 ? "connecting" : "reconnecting");

      const url = socketUrl(
        sessionId ?? "",
        history === undefined ? resumeFrom(storeRef.current) : held,
        base,
      );
      if (credentials === undefined) {
        dial(url, undefined);
        return;
      }
      const ticket = connects;
      // A credential read that never finishes is abandoned like a handshake.
      connectTimer = timers.setTimer(() => {
        if (connects === ticket) {
          scheduleRetry();
        }
      }, CONNECT_TIMEOUT_MS);
      credentials.headers().then(
        (headers) => {
          if (!closed && connects === ticket) {
            timers.clearTimer(connectTimer);
            dial(url, headers);
          }
        },
        () => {
          if (!closed && connects === ticket) {
            scheduleRetry();
          }
        },
      );
    }

    function dial(url: string, headers: Readonly<Record<string, string>> | undefined) {
      const create = optionsRef.current.createSocket;
      const next = headers === undefined ? create(url) : create(url, headers);
      socket = next;
      socketRef.current = next;

      connectTimer = timers.setTimer(() => {
        if (socket === next) {
          scheduleRetry();
        }
      }, CONNECT_TIMEOUT_MS);

      next.onopen = () => {
        if (socket !== next) {
          return;
        }
        timers.clearTimer(connectTimer);
        stableTimer = timers.setTimer(() => {
          attempt = 0;
        }, STABLE_AFTER_MS);
        if (keepalive !== undefined) {
          pingTimer = timers.setTimer(() => ping(next), keepalive.intervalMs);
        }
        // Held commands go first, in order, before anything sent from now on.
        const pending = [...queued.values()];
        queued.clear();
        for (const entry of pending) {
          write(next, entry.command);
          entry.onSent?.();
        }
        setEpoch((current) => current + 1);
      };

      next.onmessage = (event: SocketMessage) => {
        if (socket !== next) {
          return;
        }
        // Any frame proves the link, the keepalive's reply among them.
        timers.clearTimer(replyTimer);
        if (typeof event.data !== "string") {
          return;
        }
        // The terminal's bytes go to its pane alone, which parses them itself.
        if (event.data.startsWith(TERMINAL_FRAME_PREFIX)) {
          for (const listener of terminalListeners.current) {
            listener(event.data);
          }
          return;
        }
        // Side-chat frames go to whoever shows a chat; a malformed one is dropped.
        if (event.data.startsWith(SIDE_FRAME_PREFIX)) {
          const side = parseSideFrame(event.data);
          if (side !== null) {
            for (const listener of sideListeners.current) {
              listener(side);
            }
          }
          return;
        }
        // Each queue frame carries the whole list, so the newest replaces the last.
        if (event.data.startsWith(QUEUE_FRAME_PREFIX)) {
          const queue = parseQueueFrame(event.data);
          if (queue !== null) {
            setHeld(queue.messages);
          }
          return;
        }
        const frame = parseFrame(event.data);
        if (frame.kind !== "unknown") {
          refreshTried = false;
        }
        switch (frame.kind) {
          case "replay":
            applyWaitingLive();
            admitHistory(frame.events);
            return;
          case "caught_up":
            // Caught up past what arrived means a batch went missing.
            if (history !== undefined && frame.through > held) {
              scheduleRetry();
              return;
            }
            setConnection("caught_up");
            return;
          case "committed":
            applyWaitingLive();
            if (history !== undefined) {
              if (admitHistory([frame.event])) {
                setConnection("live");
              }
              return;
            }
            setStore((current) => commitEvent(current, frame.event));
            setConnection("live");
            return;
          case "live":
            admitLive(frame.event);
            setConnection("live");
            return;
          case "unknown":
            return;
        }
      };

      next.onclose = (event: SocketClose) => {
        if (closed || socket !== next) {
          return;
        }
        // A signed-out socket gets one fresh credential before the refusal stands.
        if (event.code === 4401 && credentials !== undefined && !refreshTried) {
          refreshTried = true;
          retire();
          setConnection("reconnecting");
          credentials.refresh().then(
            (fresh) => {
              if (closed) {
                return;
              }
              if (fresh) {
                open();
              } else {
                setDenied(true);
              }
            },
            () => {
              if (!closed) {
                setDenied(true);
              }
            },
          );
          return;
        }
        // A refusal is final; retrying would loop forever.
        if (DENIAL_CLOSE_CODES.has(event.code)) {
          retire();
          setDenied(true);
          return;
        }
        scheduleRetry();
      };

      next.onerror = () => {
        if (socket === next) {
          scheduleRetry();
        }
      };
    }

    open();

    const onOnline = () => {
      attempt = 0;
      // A socket that is still open stays; anything else is replaced now
      // rather than at the end of its backoff.
      if (socket !== null && socket.readyState === SOCKET_OPEN) {
        return;
      }
      open();
    };
    const onOffline = () => setConnection("offline");
    const unsubscribe = network.subscribe(onOnline, onOffline);

    const onForeground = () => {
      background = false;
      attempt = 0;
      // A socket that survived the background is asked at once whether it still works.
      if (socket !== null && socket.readyState === SOCKET_OPEN) {
        ping(socket);
        return;
      }
      open();
    };
    // The platform suspends a background app's sockets, so the socket is
    // closed rather than left to fail later; no retry runs until it returns.
    const onBackground = () => {
      background = true;
      timers.clearTimer(retryTimer);
      retire();
      setConnection("reconnecting");
    };
    const unsubscribeForeground = foreground?.subscribe(onForeground, onBackground);

    return () => {
      closed = true;
      timers.clearTimer(retryTimer);
      unsubscribe();
      unsubscribeForeground?.();
      retire();
      queued.clear();
    };
  }, [sessionId, write]);

  const sendCommand = useCallback(
    <T extends CommandType>(command: OutgoingCommand<T>, options: SendOptions = {}): SendResult => {
      if (sessionId === null) {
        return "not_sent";
      }
      const socket = socketRef.current;
      // A socket mid-handshake or closing would silently drop the send.
      if (socket !== null && socket.readyState === SOCKET_OPEN) {
        write(socket, command as OutgoingCommand);
        options.onSent?.();
        return "sent";
      }
      if (options.queue === true) {
        outbox.current.set(command.commandId, {
          command: command as OutgoingCommand,
          onSent: options.onSent,
        });
        return "queued";
      }
      return "not_sent";
    },
    [sessionId, write],
  );

  const cancelQueued = useCallback(
    (commandId: string): boolean => outbox.current.delete(commandId),
    [],
  );

  const sendTerminal = useCallback((frame: string): boolean => {
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== SOCKET_OPEN) {
      return false;
    }
    socket.send(frame);
    return true;
  }, []);

  const subscribeTerminal = useCallback((listener: (frame: string) => void) => {
    const listeners = terminalListeners.current;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const terminal = useMemo<TerminalChannel>(
    () => ({ epoch, send: sendTerminal, subscribe: subscribeTerminal }),
    [epoch, sendTerminal, subscribeTerminal],
  );

  const subscribeSide = useCallback((listener: (frame: SideFrame) => void) => {
    const listeners = sideListeners.current;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const side = useMemo<SideChannel>(
    () => ({ epoch, subscribe: subscribeSide }),
    [epoch, subscribeSide],
  );

  return { view: store.view, connection, denied, sendCommand, cancelQueued, terminal, held, side };
}
