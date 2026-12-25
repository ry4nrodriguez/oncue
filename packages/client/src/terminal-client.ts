/**
 * The client's half of a terminal (record 13): what it sends the object and
 * what it does with what comes back. Everything from the socket is untrusted,
 * so each frame goes through the protocol's parser, and output is written to
 * the screen only where it continues what is already drawn. Nothing here
 * keeps a byte once the screen has it, and nothing is stored on the device.
 */
import {
  encodeTerminalFrame,
  parseToClientTerminalFrame,
  TERMINAL_LIMITS,
  type TerminalDetachReason,
} from "@oncue/protocol";
import type { Base64Decoder, TimerHandle, Timers } from "./ports";
import { utf8Length } from "./utf8";

/** The emulator as the client sees it: bytes in, and a call once they are drawn. */
export interface TerminalScreen {
  write(bytes: Uint8Array, drawn: () => void): void;
  /** Starts the screen over, for a `terminal.reset`. */
  clear(): void;
}

/** What the person is told, outside the emulator. */
export type TerminalNotice =
  /** The client fell behind and dropped what it had not drawn. */
  | "too_fast"
  /** A paste over `TERMINAL_LIMITS.pasteBytes`; nothing of it was sent. */
  | "paste_too_long";

export type TerminalClientOptions = {
  readonly terminalId: string;
  readonly viewerId: string;
  /** Writes one frame to the session socket; false when no socket is open. */
  readonly send: (frame: string) => boolean;
  readonly screen: TerminalScreen;
  readonly onDetached: (reason: TerminalDetachReason) => void;
  readonly onNotice: (notice: TerminalNotice) => void;
  readonly timers: Timers;
  /** Reads each output frame's base64; the platform's own, so bad input fails as it does there. */
  readonly decodeBase64: Base64Decoder;
  readonly nowMs?: () => number;
};

/** Acknowledgements go at most this often, as the bridge's window expects. */
export const ACK_INTERVAL_MS = 100;
/** Resizes while the panel is dragged collapse into one. */
export const RESIZE_DEBOUNCE_MS = 100;
/** Bytes handed to the screen and not yet drawn, past which the client starts over. */
export const MAX_UNDRAWN_BYTES = 4 * 1024 * 1024;

/** The terminal's size, held inside the bounds the object and supervisor enforce. */
export function clampSize(rows: number, cols: number): { rows: number; cols: number } {
  const bound = (value: number, max: number) =>
    Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : 1;
  return { rows: bound(rows, TERMINAL_LIMITS.maxRows), cols: bound(cols, TERMINAL_LIMITS.maxCols) };
}

/**
 * Splits typed or pasted text into frames of at most `inputChars` UTF-16 units,
 * never between the two halves of a surrogate pair.
 */
export function inputChunks(data: string): readonly string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = Math.min(data.length, start + TERMINAL_LIMITS.inputChars);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}

export class TerminalClient {
  /**
   * The offset after the last byte handed to the screen, where an attach
   * resumes; null until the first frame says where the stream starts.
   */
  private next: number | null = null;
  /** The offset drawn so far, which the acknowledgements carry. */
  private drawn: number | null = null;
  private acked: number | null = null;
  private lastAckAt = Number.NEGATIVE_INFINITY;
  private ackTimer: TimerHandle = null;
  private resizeTimer: TimerHandle = null;
  private undrawn = 0;
  private attached = false;
  private size: { rows: number; cols: number } = { rows: 24, cols: 80 };
  /** Bumped on every reset, so a draw callback from before one is ignored. */
  private screenEpoch = 0;
  private disposed = false;

  private readonly timers: Timers;
  private readonly nowMs: () => number;

  constructor(private readonly options: TerminalClientOptions) {
    this.timers = options.timers;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get isAttached(): boolean {
    return this.attached;
  }

  /**
   * Asks for the terminal's output on this socket. It resumes where the screen
   * left off when it has drawn anything; the bridge answers a place it no
   * longer holds with a reset and the latest output.
   */
  attach(rows: number, cols: number): boolean {
    if (this.disposed) {
      return false;
    }
    this.size = clampSize(rows, cols);
    this.attached = this.options.send(
      encodeTerminalFrame({
        type: "terminal.attach",
        terminalId: this.options.terminalId,
        viewerId: this.options.viewerId,
        rows: this.size.rows,
        cols: this.size.cols,
        // Bytes already handed to the screen will be drawn, so they are not asked for again.
        resumeFrom: this.next,
      }),
    );
    return this.attached;
  }

  /** Stops the output to this client; the terminal itself keeps running. */
  detach(): void {
    if (!this.attached) {
      return;
    }
    this.attached = false;
    this.options.send(
      encodeTerminalFrame({
        type: "terminal.detach",
        terminalId: this.options.terminalId,
        viewerId: this.options.viewerId,
      }),
    );
  }

  /** A frame from the socket. Anything not for this terminal, or malformed, is dropped. */
  receive(raw: string): void {
    if (this.disposed) {
      return;
    }
    const frame = parseToClientTerminalFrame(raw);
    if (frame === null || frame.terminalId !== this.options.terminalId) {
      return;
    }
    switch (frame.type) {
      case "terminal.reset":
        this.startOver(frame.offset);
        return;
      case "terminal.detached":
        this.attached = false;
        this.options.onDetached(frame.reason);
        return;
      case "terminal.output":
        this.output(frame.offset, frame.data);
        return;
    }
  }

  /** Typed or pasted text. False when it was not sent: too long, or no socket. */
  input(data: string): boolean {
    if (!this.attached || data.length === 0) {
      return false;
    }
    if (utf8Length(data) > TERMINAL_LIMITS.pasteBytes) {
      this.options.onNotice("paste_too_long");
      return false;
    }
    for (const chunk of inputChunks(data)) {
      const sent = this.options.send(
        encodeTerminalFrame({
          type: "terminal.input",
          terminalId: this.options.terminalId,
          data: chunk,
        }),
      );
      if (!sent) {
        return false;
      }
    }
    return true;
  }

  /** The panel's new size in cells; sent once it has stopped changing. */
  resize(rows: number, cols: number): void {
    const size = clampSize(rows, cols);
    if (size.rows === this.size.rows && size.cols === this.size.cols) {
      return;
    }
    this.size = size;
    if (this.resizeTimer !== null) {
      this.timers.clearTimer(this.resizeTimer);
    }
    this.resizeTimer = this.timers.setTimer(() => {
      this.resizeTimer = null;
      if (!this.attached || this.disposed) {
        return;
      }
      this.options.send(
        encodeTerminalFrame({
          type: "terminal.resize",
          terminalId: this.options.terminalId,
          rows: this.size.rows,
          cols: this.size.cols,
        }),
      );
    }, RESIZE_DEBOUNCE_MS);
  }

  dispose(): void {
    this.detach();
    this.disposed = true;
    for (const timer of [this.ackTimer, this.resizeTimer]) {
      if (timer !== null) {
        this.timers.clearTimer(timer);
      }
    }
    this.ackTimer = null;
    this.resizeTimer = null;
  }

  private startOver(offset: number): void {
    this.screenEpoch += 1;
    this.options.screen.clear();
    this.next = offset;
    this.drawn = offset;
    this.acked = offset;
    this.undrawn = 0;
  }

  private output(offset: number, data: string): void {
    const bytes = this.options.decodeBase64(data);
    if (this.next === null) {
      // The first frame on a fresh screen: it says where the stream starts.
      this.next = offset;
      this.drawn = offset;
      this.acked = offset;
    }
    const end = offset + bytes.length;
    if (offset > this.next) {
      // Bytes went missing between frames: ask again from what is drawn.
      this.attach(this.size.rows, this.size.cols);
      return;
    }
    if (end <= this.next) {
      return;
    }
    const fresh = bytes.subarray(this.next - offset);
    this.next = end;
    this.undrawn += fresh.length;
    if (this.undrawn > MAX_UNDRAWN_BYTES) {
      // Start over on the latest output rather than queue without bound.
      this.options.onNotice("too_fast");
      this.screenEpoch += 1;
      this.options.screen.clear();
      this.next = null;
      this.drawn = null;
      this.acked = null;
      this.undrawn = 0;
      this.attach(this.size.rows, this.size.cols);
      return;
    }
    const epoch = this.screenEpoch;
    this.options.screen.write(fresh, () => {
      if (this.disposed || epoch !== this.screenEpoch) {
        return;
      }
      this.undrawn -= fresh.length;
      this.drawn = Math.max(this.drawn ?? 0, end);
      this.scheduleAck();
    });
  }

  private scheduleAck(): void {
    if (this.ackTimer !== null) {
      return;
    }
    const wait = this.lastAckAt + ACK_INTERVAL_MS - this.nowMs();
    if (wait <= 0) {
      this.sendAck();
      return;
    }
    this.ackTimer = this.timers.setTimer(() => {
      this.ackTimer = null;
      this.sendAck();
    }, wait);
  }

  private sendAck(): void {
    if (this.disposed || !this.attached || this.drawn === null || this.drawn === this.acked) {
      return;
    }
    this.lastAckAt = this.nowMs();
    this.acked = this.drawn;
    this.options.send(
      encodeTerminalFrame({
        type: "terminal.ack",
        terminalId: this.options.terminalId,
        offset: this.drawn,
      }),
    );
  }
}
