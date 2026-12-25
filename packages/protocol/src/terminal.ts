/**
 * The terminal's frames (records 01, 02, and 13). They are not events: the
 * session object relays them between the bridge and the one browser socket
 * attached to the terminal and never stores, logs, or redacts them. Each is a
 * JSON object whose first key is `type`, so the object can tell one from an
 * event by its first bytes (`TERMINAL_FRAME_PREFIX`) and read nothing before
 * relaying it. Only `terminal.opened` and `terminal.closed` are events.
 *
 * Every parser here is total and hand-written, because the object runs them
 * on its hot path, and returns null for anything it would not relay.
 */

/** What a bridge names on `runtime.connected` when it can open a terminal. */
export const TERMINAL_CAPABILITY = "terminal";

/** How every terminal frame starts on the wire; nothing else does. */
export const TERMINAL_FRAME_PREFIX = '{"type":"terminal.';
/** How the object's frames to the bridge start. */
export const BRIDGE_TERMINAL_FRAME_PREFIX = '{"type":"bridge.terminal"';

export const TERMINAL_LIMITS = {
  /** Output the bridge may send past the browser's last acknowledgement. */
  windowBytes: 128 * 1024,
  /** Bytes of output in one frame, before base64. */
  outputFrameBytes: 32 * 1024,
  /** The bridge's sustained output rate, in frames and in bytes. */
  framesPerSecond: 16,
  bytesPerSecond: 1024 * 1024,
  /** Output the bridge keeps for a browser that attaches later. */
  scrollbackBytes: 1024 * 1024,
  /** At most this much of it is replayed to a browser whose place is gone. */
  replayOnAttachBytes: 256 * 1024,
  /** Characters of input in one frame. */
  inputChars: 4096,
  /** The most a paste may carry. */
  pasteBytes: 64 * 1024,
  maxRows: 500,
  maxCols: 1000,
  /** Terminals one sandbox generation may open. */
  opensPerGeneration: 20,
  /** Typing counts as activity for the idle stop, written at most this often. */
  activityWriteIntervalMs: 30_000,
  /**
   * The object's own bounds on a bridge, twice the bridge's limits over a
   * window, and on a browser; past them a frame is dropped and counted, and
   * `strikesToClose` counted windows close the terminal.
   */
  objectWindowMs: 10_000,
  objectFramesPerWindow: 2 * 16 * 10,
  objectBytesPerWindow: 2 * 1024 * 1024 * 10,
  objectInFlightBytes: 2 * 128 * 1024,
  clientFramesPerWindow: 64 * 10,
  strikesToClose: 3,
} as const;

/** The base64 of one full output frame. */
export const MAX_OUTPUT_DATA_CHARS = Math.ceil(TERMINAL_LIMITS.outputFrameBytes / 3) * 4;

export type TerminalFailure =
  /** The supervisor refused (no live agent, or one already open). */
  | "refused"
  /** Starting the host failed. */
  | "failed"
  /** The host never answered. */
  | "unreachable"
  /** This bridge has a terminal open already. */
  | "already_open";

export type TerminalDetachReason =
  /** Another socket of the owner attached to the terminal. */
  | "attached_elsewhere"
  /** The sandbox's bridge is not connected; attach again when it is. */
  | "bridge_disconnected"
  /** The terminal is not open, or is not this generation's. */
  | "not_open"
  /** The browser sent more than the object's bounds allow. */
  | "rate_exceeded";

export type TerminalOutputFrame = {
  readonly type: "terminal.output";
  readonly terminalId: string;
  /** Where the first byte sits in the terminal's output since it started. */
  readonly offset: number;
  /** The bytes, base64. */
  readonly data: string;
};

export type TerminalResetFrame = {
  readonly type: "terminal.reset";
  readonly terminalId: string;
  /** Where the next output frame starts: the screen starts over from there. */
  readonly offset: number;
};

/** What the bridge sends about a terminal. */
export type BridgeTerminalFrame =
  | { readonly type: "terminal.started"; readonly terminalId: string }
  | {
      readonly type: "terminal.failed";
      readonly terminalId: string;
      readonly reason: TerminalFailure;
    }
  | {
      readonly type: "terminal.exited";
      readonly terminalId: string;
      readonly exitCode: number | null;
      readonly signal: string | null;
    }
  | TerminalOutputFrame
  | TerminalResetFrame;

/** What the object tells the bridge, as `{ "type": "bridge.terminal", ... }`. */
export type ToBridgeTerminal =
  | {
      readonly action: "open";
      readonly terminalId: string;
      readonly rows: number;
      readonly cols: number;
    }
  | {
      readonly action: "attach";
      readonly terminalId: string;
      readonly viewerId: string;
      readonly rows: number;
      readonly cols: number;
      readonly resumeFrom: number | null;
    }
  | { readonly action: "detach"; readonly terminalId: string; readonly viewerId: string }
  | { readonly action: "input"; readonly terminalId: string; readonly data: string }
  | {
      readonly action: "resize";
      readonly terminalId: string;
      readonly rows: number;
      readonly cols: number;
    }
  | { readonly action: "ack"; readonly terminalId: string; readonly offset: number }
  | { readonly action: "close"; readonly terminalId: string };

/** What a browser sends about a terminal it has open. */
export type ClientTerminalFrame =
  | {
      readonly type: "terminal.attach";
      readonly terminalId: string;
      readonly viewerId: string;
      readonly rows: number;
      readonly cols: number;
      readonly resumeFrom: number | null;
    }
  | { readonly type: "terminal.detach"; readonly terminalId: string; readonly viewerId: string }
  | { readonly type: "terminal.input"; readonly terminalId: string; readonly data: string }
  | {
      readonly type: "terminal.resize";
      readonly terminalId: string;
      readonly rows: number;
      readonly cols: number;
    }
  | { readonly type: "terminal.ack"; readonly terminalId: string; readonly offset: number };

/** What the object sends a browser about a terminal. */
export type ToClientTerminalFrame =
  | TerminalOutputFrame
  | TerminalResetFrame
  | {
      readonly type: "terminal.detached";
      readonly terminalId: string;
      readonly reason: TerminalDetachReason;
    };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const FAILURES: readonly string[] = ["refused", "failed", "unreachable", "already_open"];
const DETACH_REASONS: readonly string[] = [
  "attached_elsewhere",
  "bridge_disconnected",
  "not_open",
  "rate_exceeded",
];

type Fields = Record<string, unknown>;

function fieldsOf(raw: string, maxChars: number): Fields | null {
  if (raw.length > maxChars) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

export function isTerminalId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSize(rows: unknown, cols: unknown): boolean {
  return (
    typeof rows === "number" &&
    typeof cols === "number" &&
    Number.isInteger(rows) &&
    Number.isInteger(cols) &&
    rows >= 1 &&
    cols >= 1 &&
    rows <= TERMINAL_LIMITS.maxRows &&
    cols <= TERMINAL_LIMITS.maxCols
  );
}

function isOutputData(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_OUTPUT_DATA_CHARS &&
    value.length % 4 === 0 &&
    BASE64_PATTERN.test(value)
  );
}

function isInputData(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= TERMINAL_LIMITS.inputChars
  );
}

/** A frame no larger than the biggest output frame and its envelope. */
const MAX_FRAME_CHARS = MAX_OUTPUT_DATA_CHARS + 512;

function outputOf(fields: Fields): TerminalOutputFrame | null {
  const { terminalId, offset, data } = fields;
  return isTerminalId(terminalId) && isOffset(offset) && isOutputData(data)
    ? { type: "terminal.output", terminalId, offset, data }
    : null;
}

function resetOf(fields: Fields): TerminalResetFrame | null {
  const { terminalId, offset } = fields;
  return isTerminalId(terminalId) && isOffset(offset)
    ? { type: "terminal.reset", terminalId, offset }
    : null;
}

/** A bridge frame starting with `TERMINAL_FRAME_PREFIX`, or null. */
export function parseBridgeTerminalFrame(raw: string): BridgeTerminalFrame | null {
  const fields = fieldsOf(raw, MAX_FRAME_CHARS);
  if (fields === null || !isTerminalId(fields.terminalId)) {
    return null;
  }
  const terminalId = fields.terminalId;
  switch (fields.type) {
    case "terminal.started":
      return { type: "terminal.started", terminalId };
    case "terminal.failed":
      return typeof fields.reason === "string" && FAILURES.includes(fields.reason)
        ? { type: "terminal.failed", terminalId, reason: fields.reason as TerminalFailure }
        : null;
    case "terminal.exited": {
      const { exitCode, signal } = fields;
      if (exitCode !== null && !isOffset(exitCode)) {
        return null;
      }
      if (signal !== null && (typeof signal !== "string" || !/^SIG[A-Z0-9]{1,16}$/.test(signal))) {
        return null;
      }
      return { type: "terminal.exited", terminalId, exitCode, signal };
    }
    case "terminal.output":
      return outputOf(fields);
    case "terminal.reset":
      return resetOf(fields);
    default:
      return null;
  }
}

/** A browser frame starting with `TERMINAL_FRAME_PREFIX`, or null. */
export function parseClientTerminalFrame(raw: string): ClientTerminalFrame | null {
  const fields = fieldsOf(raw, TERMINAL_LIMITS.inputChars * 6 + 512);
  if (fields === null || !isTerminalId(fields.terminalId)) {
    return null;
  }
  const terminalId = fields.terminalId;
  switch (fields.type) {
    case "terminal.attach": {
      const { viewerId, rows, cols, resumeFrom } = fields;
      if (!isTerminalId(viewerId) || !isSize(rows, cols)) {
        return null;
      }
      if (resumeFrom !== null && !isOffset(resumeFrom)) {
        return null;
      }
      return {
        type: "terminal.attach",
        terminalId,
        viewerId,
        rows: rows as number,
        cols: cols as number,
        resumeFrom,
      };
    }
    case "terminal.detach":
      return isTerminalId(fields.viewerId)
        ? { type: "terminal.detach", terminalId, viewerId: fields.viewerId }
        : null;
    case "terminal.input":
      return isInputData(fields.data)
        ? { type: "terminal.input", terminalId, data: fields.data }
        : null;
    case "terminal.resize":
      return isSize(fields.rows, fields.cols)
        ? {
            type: "terminal.resize",
            terminalId,
            rows: fields.rows as number,
            cols: fields.cols as number,
          }
        : null;
    case "terminal.ack":
      return isOffset(fields.offset)
        ? { type: "terminal.ack", terminalId, offset: fields.offset }
        : null;
    default:
      return null;
  }
}

/** The browser's reading of an object frame starting with `TERMINAL_FRAME_PREFIX`. */
export function parseToClientTerminalFrame(raw: string): ToClientTerminalFrame | null {
  const fields = fieldsOf(raw, MAX_FRAME_CHARS);
  if (fields === null) {
    return null;
  }
  switch (fields.type) {
    case "terminal.output":
      return outputOf(fields);
    case "terminal.reset":
      return resetOf(fields);
    case "terminal.detached":
      return isTerminalId(fields.terminalId) &&
        typeof fields.reason === "string" &&
        DETACH_REASONS.includes(fields.reason)
        ? {
            type: "terminal.detached",
            terminalId: fields.terminalId,
            reason: fields.reason as TerminalDetachReason,
          }
        : null;
    default:
      return null;
  }
}

/** The bridge's reading of a `bridge.terminal` frame it already parsed as JSON. */
export function parseToBridgeTerminal(value: unknown): ToBridgeTerminal | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const fields = value as Fields;
  if (fields.type !== "bridge.terminal" || !isTerminalId(fields.terminalId)) {
    return null;
  }
  const terminalId = fields.terminalId;
  switch (fields.action) {
    case "open":
      return isSize(fields.rows, fields.cols)
        ? { action: "open", terminalId, rows: fields.rows as number, cols: fields.cols as number }
        : null;
    case "attach": {
      const { viewerId, rows, cols, resumeFrom } = fields;
      if (!isTerminalId(viewerId) || !isSize(rows, cols)) {
        return null;
      }
      if (resumeFrom !== null && !isOffset(resumeFrom)) {
        return null;
      }
      return {
        action: "attach",
        terminalId,
        viewerId,
        rows: rows as number,
        cols: cols as number,
        resumeFrom,
      };
    }
    case "detach":
      return isTerminalId(fields.viewerId)
        ? { action: "detach", terminalId, viewerId: fields.viewerId }
        : null;
    case "input":
      return isInputData(fields.data) ? { action: "input", terminalId, data: fields.data } : null;
    case "resize":
      return isSize(fields.rows, fields.cols)
        ? {
            action: "resize",
            terminalId,
            rows: fields.rows as number,
            cols: fields.cols as number,
          }
        : null;
    case "ack":
      return isOffset(fields.offset) ? { action: "ack", terminalId, offset: fields.offset } : null;
    case "close":
      return { action: "close", terminalId };
    default:
      return null;
  }
}

/**
 * Every terminal frame on the wire, `type` first, so `TERMINAL_FRAME_PREFIX`
 * and `BRIDGE_TERMINAL_FRAME_PREFIX` hold. The fields are rebuilt from the
 * frame's own, so nothing a peer added rides along.
 */
export function encodeTerminalFrame(
  frame: BridgeTerminalFrame | ClientTerminalFrame | ToClientTerminalFrame,
): string {
  switch (frame.type) {
    case "terminal.started":
      return JSON.stringify({ type: frame.type, terminalId: frame.terminalId });
    case "terminal.failed":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        reason: frame.reason,
      });
    case "terminal.exited":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        exitCode: frame.exitCode,
        signal: frame.signal,
      });
    case "terminal.output":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        offset: frame.offset,
        data: frame.data,
      });
    case "terminal.reset":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        offset: frame.offset,
      });
    case "terminal.detached":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        reason: frame.reason,
      });
    case "terminal.attach":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        viewerId: frame.viewerId,
        rows: frame.rows,
        cols: frame.cols,
        resumeFrom: frame.resumeFrom,
      });
    case "terminal.detach":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        viewerId: frame.viewerId,
      });
    case "terminal.input":
      return JSON.stringify({ type: frame.type, terminalId: frame.terminalId, data: frame.data });
    case "terminal.resize":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        rows: frame.rows,
        cols: frame.cols,
      });
    case "terminal.ack":
      return JSON.stringify({
        type: frame.type,
        terminalId: frame.terminalId,
        offset: frame.offset,
      });
  }
}

export function encodeToBridgeTerminal(message: ToBridgeTerminal): string {
  return JSON.stringify({ type: "bridge.terminal", ...message });
}
