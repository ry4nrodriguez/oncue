/**
 * The terminal's pure parts (record 02, "The terminal"): the terminal host's
 * framing, the scrollback the bridge keeps, and the rate it sends at. No I/O;
 * `terminal-relay.ts` drives them. The host is on the agent's side of the
 * Unix-user boundary, so everything read from it is bounded and refused, not
 * trusted.
 */

/** The terminal host's frame kinds (`terminal_host.py`). */
export const HOST_DATA = 0x01;
export const HOST_READY = 0x02;
export const HOST_EXIT = 0x03;
export const HOST_INPUT = 0x11;
export const HOST_RESIZE = 0x12;
export const HOST_CLOSE = 0x13;

const HEADER_BYTES = 5;
/** The host's own bound on a frame's payload. */
export const MAX_HOST_PAYLOAD = 64 * 1024;

export type HostFrame =
  | { readonly kind: "data"; readonly bytes: Buffer }
  | { readonly kind: "ready"; readonly pid: number }
  | { readonly kind: "exit"; readonly exitCode: number | null; readonly signal: string | null };

export function encodeHostFrame(kind: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

export function resizePayload(rows: number, cols: number): Buffer {
  const payload = Buffer.alloc(4);
  payload.writeUInt16BE(rows, 0);
  payload.writeUInt16BE(cols, 2);
  return payload;
}

function jsonOf(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Thrown for a frame the bridge would not take from the host. */
export class BadHostFrame extends Error {}

/**
 * Splits the host's byte stream into frames. A frame of another kind, one past
 * `MAX_HOST_PAYLOAD`, or a READY or EXIT that is not the host's JSON is
 * refused, and the caller closes the terminal.
 */
export class HostFrameReader {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): HostFrame[] {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const frames: HostFrame[] = [];
    while (this.pending.length >= HEADER_BYTES) {
      const kind = this.pending.readUInt8(0);
      const length = this.pending.readUInt32BE(1);
      if (length > MAX_HOST_PAYLOAD || ![HOST_DATA, HOST_READY, HOST_EXIT].includes(kind)) {
        throw new BadHostFrame("frame");
      }
      if (this.pending.length < HEADER_BYTES + length) {
        break;
      }
      const payload = this.pending.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.pending = this.pending.subarray(HEADER_BYTES + length);
      frames.push(hostFrameOf(kind, Buffer.from(payload)));
    }
    return frames;
  }
}

function hostFrameOf(kind: number, payload: Buffer): HostFrame {
  if (kind === HOST_DATA) {
    return { kind: "data", bytes: payload };
  }
  const fields = jsonOf(payload);
  if (kind === HOST_READY) {
    const pid = fields?.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      throw new BadHostFrame("ready");
    }
    return { kind: "ready", pid };
  }
  const exitCode = fields?.exitCode;
  const signal = fields?.signal;
  if (
    exitCode !== null &&
    !(typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 0)
  ) {
    throw new BadHostFrame("exit");
  }
  if (signal !== null && !(typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/.test(signal))) {
    throw new BadHostFrame("exit");
  }
  return { kind: "exit", exitCode, signal };
}

/**
 * The output the bridge keeps, by offset in the terminal's output since it
 * started. Past `limit` bytes the oldest go first; nothing else is ever
 * dropped, because the relay stops reading the host before a browser it
 * serves could fall further behind than that.
 */
export class ScrollbackRing {
  private chunks: Buffer[] = [];
  private bytes = 0;
  /** The offset of the first byte kept. */
  start = 0;

  constructor(private readonly limit: number) {}

  /** The offset after the last byte kept. */
  get end(): number {
    return this.start + this.bytes;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > this.limit) {
      const first = this.chunks[0] as Buffer;
      const over = this.bytes - this.limit;
      if (first.length <= over) {
        this.chunks.shift();
        this.bytes -= first.length;
        this.start += first.length;
      } else {
        this.chunks[0] = first.subarray(over);
        this.bytes -= over;
        this.start += over;
      }
    }
  }

  /** At most `max` bytes from offset `from`, which must lie in the ring. */
  slice(from: number, max: number): Buffer {
    if (from < this.start || from >= this.end || max <= 0) {
      return Buffer.alloc(0);
    }
    const parts: Buffer[] = [];
    let skip = from - this.start;
    let want = Math.min(max, this.end - from);
    for (const chunk of this.chunks) {
      if (want === 0) {
        break;
      }
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      const part = chunk.subarray(skip, skip + want);
      skip = 0;
      want -= part.length;
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
}

/**
 * Where a browser attaching to the terminal starts. A place the ring still
 * holds resumes without a reset; anything else is a reset at most `replay`
 * bytes from the end, moved past the first newline within its first 4 KiB so
 * the screen does not start inside an escape sequence.
 */
export function attachPlan(
  ring: ScrollbackRing,
  resumeFrom: number | null,
  replay: number,
): { readonly reset: boolean; readonly from: number } {
  if (resumeFrom !== null && resumeFrom >= ring.start && resumeFrom <= ring.end) {
    return { reset: false, from: resumeFrom };
  }
  const from = Math.max(ring.start, ring.end - replay);
  if (from === ring.start && ring.start === 0) {
    return { reset: true, from };
  }
  const head = ring.slice(from, 4096);
  const newline = head.indexOf(0x0a);
  return { reset: true, from: newline === -1 ? from : from + newline + 1 };
}

/**
 * A token bucket: `capacity` at most, refilled at `perSecond`. The relay keeps
 * one for frames and one for bytes.
 */
export class TokenBucket {
  private tokens: number;
  private at: number;

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    nowMs: number,
  ) {
    this.tokens = capacity;
    this.at = nowMs;
  }

  private refill(nowMs: number): void {
    const elapsed = Math.max(0, nowMs - this.at);
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed * this.perSecond) / 1000);
    this.at = nowMs;
  }

  /** How many tokens there are now, whole. */
  available(nowMs: number): number {
    this.refill(nowMs);
    return Math.floor(this.tokens);
  }

  take(count: number, nowMs: number): void {
    this.refill(nowMs);
    this.tokens -= count;
  }

  /** How long until `count` tokens are there. */
  waitMs(count: number, nowMs: number): number {
    this.refill(nowMs);
    const missing = count - this.tokens;
    return missing <= 0 ? 0 : Math.ceil((missing * 1000) / this.perSecond);
  }
}
