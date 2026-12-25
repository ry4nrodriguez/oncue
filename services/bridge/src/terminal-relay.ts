/**
 * The bridge's half of the terminal (record 02, "The terminal"). On the
 * object's `bridge.terminal` open it asks the supervisor for `start_terminal`,
 * connects to the terminal host on loopback, and relays: the host's output to
 * the one browser attached through the object, within the browser's credit
 * window and the frame and byte rates, and that browser's input, resizes, and
 * acknowledgements to the host. While no browser is attached the output fills
 * a bounded ring the next attach replays from.
 *
 * Terminal frames never enter the event outbox or its resend ring and take no
 * runtime sequence: they are at most once, and a lost one costs a redraw, not
 * a timeline row. Nothing here logs what passes through it.
 */

import { connect, createServer } from "node:net";
import {
  type BridgeTerminalFrame,
  encodeTerminalFrame,
  TERMINAL_LIMITS,
  type TerminalFailure,
  type ToBridgeTerminal,
} from "@oncue/protocol";
import type { SupervisorClient } from "./supervisor-client";
import {
  attachPlan,
  BadHostFrame,
  encodeHostFrame,
  HOST_CLOSE,
  HOST_INPUT,
  HOST_RESIZE,
  type HostFrame,
  HostFrameReader,
  resizePayload,
  ScrollbackRing,
  TokenBucket,
} from "./terminal";

/** Tries, and the wait between them, to reach a host that has just been spawned. */
export const HOST_CONNECT_ATTEMPTS = 50;
export const HOST_CONNECT_RETRY_MS = 100;
/** A host that connects but does not say READY by then is given up on. */
export const HOST_READY_TIMEOUT_MS = 5_000;
/** After CLOSE, how long the host has to end before its socket is dropped. */
export const HOST_CLOSE_GRACE_MS = 5_000;
/** Output waiting on the link to the object past this waits for it to drain. */
export const LINK_BUFFER_LIMIT = 1024 * 1024;
/** While no browser is attached the host is read at most this fast. */
export const DETACHED_READ_BYTES_PER_SECOND = 4 * 1024 * 1024;
/** Input waiting for the host past this is dropped rather than queued. */
export const INPUT_QUEUE_LIMIT = 64 * 1024;
/** Ids remembered, so a repeated open is answered as the first was. */
const KNOWN_IDS = 32;

export interface TerminalLink {
  send(text: string): void;
  /** Bytes the socket to the object has not sent yet. */
  bufferedAmount(): number;
}

export interface HostSocket {
  write(data: Buffer): void;
  /** Bytes written and not yet handed to the kernel. */
  writableLength(): number;
  pause(): void;
  resume(): void;
  end(): void;
  destroy(): void;
  onData(listener: (chunk: Buffer) => void): void;
  onClose(listener: () => void): void;
}

export interface TerminalRelayDeps {
  readonly supervisor: Pick<SupervisorClient, "startTerminal">;
  pickPort(): Promise<number>;
  /** One attempt; null when nothing listens yet. */
  connectHost(port: number): Promise<HostSocket | null>;
  nowMs(): number;
  /** Returns the cancel. */
  setTimer(run: () => void, ms: number): () => void;
  log(line: string): void;
}

export interface TerminalRelay {
  handle(message: ToBridgeTerminal): void;
  linkUp(link: TerminalLink): void;
  linkDown(link: TerminalLink): void;
  shutdown(): Promise<void>;
  /** For tests and one diagnostic line; never holds a byte of output. */
  snapshot(): TerminalSnapshot | null;
}

export interface TerminalSnapshot {
  readonly terminalId: string;
  readonly phase: Phase;
  readonly viewer: string | null;
  readonly cursor: number;
  readonly acked: number;
  readonly ringStart: number;
  readonly ringEnd: number;
  readonly paused: boolean;
}

type Phase = "starting" | "running" | "closing" | "closed";

interface Terminal {
  readonly id: string;
  phase: Phase;
  rows: number;
  cols: number;
  socket: HostSocket | null;
  readonly ring: ScrollbackRing;
  readonly reader: HostFrameReader;
  cursor: number;
  acked: number;
  viewer: string | null;
  viewerLink: TerminalLink | null;
  readonly pausedFor: Set<"flow" | "rate">;
  readonly frames: TokenBucket;
  readonly bytes: TokenBucket;
  readonly detachedRead: TokenBucket;
  pumpTimer: (() => void) | null;
  rateTimer: (() => void) | null;
  closeTimer: (() => void) | null;
  exit: { exitCode: number | null; signal: string | null } | null;
  inputDropped: boolean;
}

/** Read through a call, since an await may have moved it. */
function phaseOf(terminal: Terminal): Phase {
  return terminal.phase;
}

export function createTerminalRelay(deps: TerminalRelayDeps): TerminalRelay {
  let link: TerminalLink | null = null;
  let current: Terminal | null = null;
  const known: string[] = [];

  function send(frame: BridgeTerminalFrame, via: TerminalLink | null = link): void {
    via?.send(encodeTerminalFrame(frame));
  }

  function remember(id: string): void {
    known.push(id);
    if (known.length > KNOWN_IDS) {
      known.shift();
    }
  }

  function setPaused(terminal: Terminal, reason: "flow" | "rate", paused: boolean): void {
    const before = terminal.pausedFor.size > 0;
    if (paused) {
      terminal.pausedFor.add(reason);
    } else {
      terminal.pausedFor.delete(reason);
    }
    const after = terminal.pausedFor.size > 0;
    if (before !== after) {
      if (after) {
        terminal.socket?.pause();
      } else {
        terminal.socket?.resume();
      }
    }
  }

  function schedulePump(terminal: Terminal, ms: number): void {
    if (terminal.pumpTimer !== null) {
      return;
    }
    terminal.pumpTimer = deps.setTimer(
      () => {
        terminal.pumpTimer = null;
        pump(terminal);
      },
      Math.max(1, ms),
    );
  }

  let pumping = false;

  /** Sends what the window, the rates, and the link allow, then decides whether to read on. */
  function pump(terminal: Terminal): void {
    if (pumping) {
      // A link that answers within `send` must not re-enter the loop.
      schedulePump(terminal, 1);
      return;
    }
    pumping = true;
    try {
      pumpOnce(terminal);
    } finally {
      pumping = false;
    }
  }

  function pumpOnce(terminal: Terminal): void {
    const via = terminal.viewerLink;
    if (current !== terminal || terminal.viewer === null || via === null) {
      setPaused(terminal, "flow", false);
      return;
    }
    for (;;) {
      const inFlight = terminal.cursor - terminal.acked;
      const unsent = terminal.ring.end - terminal.cursor;
      if (unsent <= 0 || inFlight >= TERMINAL_LIMITS.windowBytes) {
        break;
      }
      if (via.bufferedAmount() > LINK_BUFFER_LIMIT) {
        schedulePump(terminal, 50);
        break;
      }
      const now = deps.nowMs();
      if (terminal.frames.available(now) < 1) {
        schedulePump(terminal, terminal.frames.waitMs(1, now));
        break;
      }
      const allowance = Math.min(
        TERMINAL_LIMITS.outputFrameBytes,
        TERMINAL_LIMITS.windowBytes - inFlight,
        unsent,
        terminal.bytes.available(now),
      );
      if (allowance <= 0) {
        schedulePump(terminal, terminal.bytes.waitMs(1, now));
        break;
      }
      const chunk = terminal.ring.slice(terminal.cursor, allowance);
      send(
        {
          type: "terminal.output",
          terminalId: terminal.id,
          offset: terminal.cursor,
          data: chunk.toString("base64"),
        },
        via,
      );
      terminal.cursor += chunk.length;
      terminal.frames.take(1, now);
      terminal.bytes.take(chunk.length, now);
    }
    // A browser that falls a window behind stops the host, which stops the
    // shell's writes: the ring never has to drop what it still owes.
    setPaused(terminal, "flow", terminal.ring.end - terminal.cursor >= TERMINAL_LIMITS.windowBytes);
  }

  function finish(terminal: Terminal, report: boolean): void {
    if (terminal.phase === "closed") {
      return;
    }
    terminal.phase = "closed";
    for (const cancel of [terminal.pumpTimer, terminal.rateTimer, terminal.closeTimer]) {
      cancel?.();
    }
    terminal.socket?.destroy();
    if (report) {
      send({
        type: "terminal.exited",
        terminalId: terminal.id,
        exitCode: terminal.exit?.exitCode ?? null,
        signal: terminal.exit?.signal ?? null,
      });
    }
    if (current === terminal) {
      current = null;
    }
  }

  function fail(terminal: Terminal, reason: TerminalFailure): void {
    send({ type: "terminal.failed", terminalId: terminal.id, reason });
    finish(terminal, false);
  }

  function onHostFrame(terminal: Terminal, frame: HostFrame): void {
    switch (frame.kind) {
      case "ready":
        if (terminal.phase === "starting") {
          terminal.phase = "running";
          send({ type: "terminal.started", terminalId: terminal.id });
        }
        return;
      case "exit":
        terminal.exit = { exitCode: frame.exitCode, signal: frame.signal };
        return;
      case "data":
        terminal.ring.append(frame.bytes);
        if (terminal.viewer !== null) {
          pump(terminal);
          return;
        }
        // No browser: read on, but no faster than the detached rate.
        terminal.detachedRead.take(frame.bytes.length, deps.nowMs());
        if (terminal.detachedRead.available(deps.nowMs()) <= 0 && terminal.rateTimer === null) {
          setPaused(terminal, "rate", true);
          terminal.rateTimer = deps.setTimer(
            () => {
              terminal.rateTimer = null;
              setPaused(terminal, "rate", false);
            },
            Math.max(1, terminal.detachedRead.waitMs(1, deps.nowMs())),
          );
        }
        return;
    }
  }

  function adopt(terminal: Terminal, socket: HostSocket): void {
    terminal.socket = socket;
    socket.onData((chunk) => {
      let frames: HostFrame[];
      try {
        frames = terminal.reader.push(chunk);
      } catch (error) {
        if (!(error instanceof BadHostFrame)) {
          throw error;
        }
        deps.log("terminal: the host sent a frame the bridge does not take; closing it");
        if (terminal.phase === "starting") {
          fail(terminal, "failed");
        } else {
          finish(terminal, true);
        }
        return;
      }
      for (const frame of frames) {
        onHostFrame(terminal, frame);
      }
    });
    socket.onClose(() => {
      if (terminal.phase === "starting") {
        fail(terminal, "unreachable");
        return;
      }
      finish(terminal, true);
    });
    if (terminal.phase === "closing") {
      socket.write(encodeHostFrame(HOST_CLOSE));
    }
  }

  async function start(terminal: Terminal): Promise<void> {
    let port: number;
    try {
      port = await deps.pickPort();
    } catch {
      fail(terminal, "failed");
      return;
    }
    const started = await deps.supervisor.startTerminal({
      port,
      rows: terminal.rows,
      cols: terminal.cols,
    });
    if (started.kind !== "ok") {
      fail(
        terminal,
        started.kind === "refused"
          ? "refused"
          : started.kind === "failed"
            ? "failed"
            : "unreachable",
      );
      return;
    }
    for (let attempt = 0; attempt < HOST_CONNECT_ATTEMPTS; attempt += 1) {
      if (phaseOf(terminal) === "closed") {
        return;
      }
      const socket = await deps.connectHost(port);
      if (socket !== null) {
        if (phaseOf(terminal) === "closed") {
          socket.destroy();
          return;
        }
        adopt(terminal, socket);
        if (phaseOf(terminal) !== "starting") {
          return;
        }
        terminal.closeTimer = deps.setTimer(() => {
          terminal.closeTimer = null;
          if (terminal.phase === "starting") {
            fail(terminal, "unreachable");
          }
        }, HOST_READY_TIMEOUT_MS);
        return;
      }
      await new Promise<void>((resolve) => {
        deps.setTimer(resolve, HOST_CONNECT_RETRY_MS);
      });
    }
    fail(terminal, "unreachable");
  }

  function open(id: string, rows: number, cols: number): void {
    if (known.includes(id)) {
      // A repeated open is answered as the first was, if that one still runs.
      if (current?.id === id && current.phase === "running") {
        send({ type: "terminal.started", terminalId: id });
      }
      return;
    }
    remember(id);
    if (current !== null) {
      send({ type: "terminal.failed", terminalId: id, reason: "already_open" });
      return;
    }
    const now = deps.nowMs();
    const terminal: Terminal = {
      id,
      phase: "starting",
      rows,
      cols,
      socket: null,
      ring: new ScrollbackRing(TERMINAL_LIMITS.scrollbackBytes),
      reader: new HostFrameReader(),
      cursor: 0,
      acked: 0,
      viewer: null,
      viewerLink: null,
      pausedFor: new Set(),
      frames: new TokenBucket(
        TERMINAL_LIMITS.framesPerSecond,
        TERMINAL_LIMITS.framesPerSecond,
        now,
      ),
      bytes: new TokenBucket(TERMINAL_LIMITS.bytesPerSecond, TERMINAL_LIMITS.bytesPerSecond, now),
      detachedRead: new TokenBucket(
        DETACHED_READ_BYTES_PER_SECOND,
        DETACHED_READ_BYTES_PER_SECOND,
        now,
      ),
      pumpTimer: null,
      rateTimer: null,
      closeTimer: null,
      exit: null,
      inputDropped: false,
    };
    current = terminal;
    void start(terminal);
  }

  function running(id: string): Terminal | null {
    return current !== null && current.id === id && current.phase === "running" ? current : null;
  }

  return {
    handle(message) {
      switch (message.action) {
        case "open":
          open(message.terminalId, message.rows, message.cols);
          return;
        case "attach": {
          const terminal = running(message.terminalId);
          if (terminal === null) {
            // The object thinks it is open and it is not: say it ended, so
            // the object closes it rather than the browser waiting on it.
            if (current?.id !== message.terminalId) {
              send({
                type: "terminal.exited",
                terminalId: message.terminalId,
                exitCode: null,
                signal: null,
              });
            }
            return;
          }
          terminal.viewer = message.viewerId;
          terminal.viewerLink = link;
          terminal.rows = message.rows;
          terminal.cols = message.cols;
          terminal.socket?.write(
            encodeHostFrame(HOST_RESIZE, resizePayload(message.rows, message.cols)),
          );
          const plan = attachPlan(
            terminal.ring,
            message.resumeFrom,
            TERMINAL_LIMITS.replayOnAttachBytes,
          );
          if (plan.reset) {
            send({ type: "terminal.reset", terminalId: terminal.id, offset: plan.from }, link);
          }
          terminal.cursor = plan.from;
          terminal.acked = plan.from;
          setPaused(terminal, "rate", false);
          pump(terminal);
          return;
        }
        case "detach": {
          const terminal = running(message.terminalId);
          if (terminal !== null && terminal.viewer === message.viewerId) {
            terminal.viewer = null;
            terminal.viewerLink = null;
            setPaused(terminal, "flow", false);
          }
          return;
        }
        case "input": {
          const terminal = running(message.terminalId);
          const socket = terminal?.socket;
          if (terminal === null || socket === null || socket === undefined) {
            return;
          }
          const bytes = Buffer.from(message.data, "utf8");
          if (socket.writableLength() + bytes.length > INPUT_QUEUE_LIMIT) {
            if (!terminal.inputDropped) {
              terminal.inputDropped = true;
              deps.log("terminal: the shell is not reading; input dropped");
            }
            return;
          }
          terminal.inputDropped = false;
          socket.write(encodeHostFrame(HOST_INPUT, bytes));
          return;
        }
        case "resize": {
          const terminal = running(message.terminalId);
          if (terminal !== null) {
            terminal.rows = message.rows;
            terminal.cols = message.cols;
            terminal.socket?.write(
              encodeHostFrame(HOST_RESIZE, resizePayload(message.rows, message.cols)),
            );
          }
          return;
        }
        case "ack": {
          const terminal = running(message.terminalId);
          if (terminal !== null && terminal.viewer !== null) {
            terminal.acked = Math.max(terminal.acked, Math.min(message.offset, terminal.cursor));
            pump(terminal);
          }
          return;
        }
        case "close": {
          const terminal = current;
          if (terminal === null || terminal.id !== message.terminalId) {
            return;
          }
          if (terminal.phase === "closing" || terminal.phase === "closed") {
            return;
          }
          // A host still starting gets its CLOSE as soon as it is reached.
          terminal.socket?.write(encodeHostFrame(HOST_CLOSE));
          terminal.phase = "closing";
          terminal.viewer = null;
          terminal.viewerLink = null;
          terminal.closeTimer?.();
          terminal.closeTimer = deps.setTimer(() => {
            terminal.closeTimer = null;
            finish(terminal, true);
          }, HOST_CLOSE_GRACE_MS);
          return;
        }
      }
    },
    linkUp(next) {
      link = next;
    },
    linkDown(gone) {
      if (link === gone) {
        link = null;
      }
      const terminal = current;
      if (terminal !== null && terminal.viewerLink === gone) {
        terminal.viewer = null;
        terminal.viewerLink = null;
        setPaused(terminal, "flow", false);
      }
    },
    async shutdown() {
      const terminal = current;
      if (terminal === null) {
        return;
      }
      terminal.socket?.write(encodeHostFrame(HOST_CLOSE));
      terminal.socket?.end();
      finish(terminal, true);
    },
    snapshot() {
      const terminal = current;
      return terminal === null
        ? null
        : {
            terminalId: terminal.id,
            phase: terminal.phase,
            viewer: terminal.viewer,
            cursor: terminal.cursor,
            acked: terminal.acked,
            ringStart: terminal.ring.start,
            ringEnd: terminal.ring.end,
            paused: terminal.pausedFor.size > 0,
          };
    },
  };
}

/** A loopback port nothing holds right now, released for the host to bind. */
export function freeTerminalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => (port === 0 ? reject(new Error("no free port")) : resolve(port)));
    });
  });
}

/** One attempt at the host's loopback port. */
export function connectNodeHost(port: number): Promise<HostSocket | null> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("error", () => resolve(null));
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      socket.on("error", () => {});
      resolve({
        write: (data) => {
          if (!socket.destroyed) {
            socket.write(data);
          }
        },
        writableLength: () => socket.writableLength,
        pause: () => socket.pause(),
        resume: () => socket.resume(),
        end: () => socket.end(),
        destroy: () => socket.destroy(),
        onData: (listener) => socket.on("data", (chunk: Buffer) => listener(chunk)),
        onClose: (listener) => socket.once("close", () => listener()),
      });
    });
  });
}
