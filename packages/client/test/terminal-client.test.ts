/**
 * The terminal client on a fake socket, screen, and clock. It sits beside the
 * source guard rather than under `src` because it builds and reads frames with
 * the platform's own base64 and UTF-8, as the browser does.
 */
import { encodeTerminalFrame, TERMINAL_LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  ACK_INTERVAL_MS,
  clampSize,
  inputChunks,
  MAX_UNDRAWN_BYTES,
  RESIZE_DEBOUNCE_MS,
  TerminalClient,
  type TerminalNotice,
} from "../src/terminal-client";

const ID = "term_1";

function base64(text: string): string {
  return btoa(text);
}

function output(offset: number, text: string, terminalId = ID): string {
  return encodeTerminalFrame({ type: "terminal.output", terminalId, offset, data: base64(text) });
}

/** A client on a fake socket, screen, and clock; draws finish when `flush` says. */
function world(options: { sendOk?: boolean } = {}) {
  const sent: Record<string, unknown>[] = [];
  const screen: string[] = [];
  const pending: Array<() => void> = [];
  let clears = 0;
  let now = 1_000;
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextTimer = 1;
  const detached: string[] = [];
  const notices: TerminalNotice[] = [];
  let sendOk = options.sendOk ?? true;
  const client = new TerminalClient({
    terminalId: ID,
    viewerId: "viewer_1",
    send: (frame) => {
      if (sendOk) {
        sent.push(JSON.parse(frame) as Record<string, unknown>);
      }
      return sendOk;
    },
    screen: {
      write: (bytes, drawn) => {
        screen.push(new TextDecoder().decode(bytes));
        pending.push(drawn);
      },
      clear: () => {
        clears += 1;
        screen.length = 0;
      },
    },
    onDetached: (reason) => detached.push(reason),
    onNotice: (notice) => notices.push(notice),
    timers: {
      setTimer: (run, ms) => {
        const id = nextTimer++;
        timers.set(id, { at: now + ms, run });
        return id;
      },
      clearTimer: (timer) => {
        timers.delete(timer as number);
      },
    },
    decodeBase64: (data) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
    nowMs: () => now,
  });
  return {
    client,
    sent,
    screen,
    detached,
    notices,
    get clears() {
      return clears;
    },
    setSendOk(value: boolean) {
      sendOk = value;
    },
    /** Every write handed to the screen so far is drawn. */
    flush() {
      for (const drawn of pending.splice(0)) {
        drawn();
      }
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.run();
        }
      }
    },
    of(type: string) {
      return sent.filter((frame) => frame.type === type);
    },
  };
}

describe("TerminalClient", () => {
  it("attaches with the clamped size and no resume point on a fresh screen", () => {
    const w = world();
    expect(w.client.attach(9999, 0)).toBe(true);
    expect(w.sent).toEqual([
      {
        type: "terminal.attach",
        terminalId: ID,
        viewerId: "viewer_1",
        rows: TERMINAL_LIMITS.maxRows,
        cols: 1,
        resumeFrom: null,
      },
    ]);
    expect(w.client.isAttached).toBe(true);
  });

  it("is not attached when no socket took the frame", () => {
    const w = world({ sendOk: false });
    expect(w.client.attach(24, 80)).toBe(false);
    expect(w.client.isAttached).toBe(false);
    expect(w.client.input("ls\r")).toBe(false);
  });

  it("draws output in order and acknowledges what is drawn, at most every 100 ms", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "hello "));
    w.client.receive(output(6, "world"));
    expect(w.screen).toEqual(["hello ", "world"]);
    // Nothing is acknowledged before the screen says it drew it.
    expect(w.of("terminal.ack")).toEqual([]);
    w.flush();
    // The first draw is acknowledged at once; the second waits out the interval.
    expect(w.of("terminal.ack")).toEqual([{ type: "terminal.ack", terminalId: ID, offset: 6 }]);
    w.client.receive(output(11, "!"));
    w.flush();
    expect(w.of("terminal.ack")).toHaveLength(1);
    w.advance(ACK_INTERVAL_MS);
    expect(w.of("terminal.ack").map((frame) => frame.offset)).toEqual([6, 12]);
    // Nothing new drawn: no further acknowledgement.
    w.advance(ACK_INTERVAL_MS * 3);
    expect(w.of("terminal.ack")).toHaveLength(2);
    // Past the interval, a draw is acknowledged at once again.
    w.client.receive(output(12, "?"));
    w.flush();
    expect(w.of("terminal.ack").map((frame) => frame.offset)).toEqual([6, 12, 13]);
  });

  it("starts the stream where the first frame says and draws only what continues it", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(500, "abc"));
    // A repeat of what is drawn, and an overlap that adds two bytes.
    w.client.receive(output(500, "abc"));
    w.client.receive(output(501, "bcde"));
    expect(w.screen).toEqual(["abc", "de"]);
  });

  it("asks again from what it holds when bytes go missing between frames", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "abc"));
    w.client.receive(output(10, "lost the middle"));
    expect(w.screen).toEqual(["abc"]);
    expect(w.of("terminal.attach").at(-1)).toMatchObject({ resumeFrom: 3 });
  });

  it("resumes on a new socket after the last byte handed to the screen", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "abcdef"));
    // Not drawn yet, but handed over, so it is not asked for again.
    w.client.attach(30, 100);
    expect(w.of("terminal.attach").at(-1)).toMatchObject({ rows: 30, cols: 100, resumeFrom: 6 });
  });

  it("starts the screen over on a reset and ignores draws from before it", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "old"));
    w.client.receive(encodeTerminalFrame({ type: "terminal.reset", terminalId: ID, offset: 4096 }));
    expect(w.clears).toBe(1);
    w.flush();
    // The old draw finished after the reset: no acknowledgement of it.
    expect(w.of("terminal.ack")).toEqual([]);
    w.client.receive(output(4096, "new"));
    w.flush();
    expect(w.screen).toEqual(["new"]);
    expect(w.of("terminal.ack")).toEqual([{ type: "terminal.ack", terminalId: ID, offset: 4099 }]);
  });

  it("drops frames for another terminal, malformed frames, and frames of other kinds", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "not mine", "term_2"));
    w.client.receive('{"type":"terminal.output","terminalId":"term_1","offset":-1,"data":"aA=="}');
    w.client.receive('{"type":"terminal.output","terminalId":"term_1","offset":0,"data":"!!!"}');
    w.client.receive("not json");
    w.client.receive(encodeTerminalFrame({ type: "terminal.started", terminalId: ID }));
    w.client.receive('{"type":"terminal.title","terminalId":"term_1","title":"x"}');
    expect(w.screen).toEqual([]);
    expect(w.clears).toBe(0);
  });

  it("hears a detach and stops counting itself attached", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(
      encodeTerminalFrame({
        type: "terminal.detached",
        terminalId: ID,
        reason: "attached_elsewhere",
      }),
    );
    expect(w.detached).toEqual(["attached_elsewhere"]);
    expect(w.client.isAttached).toBe(false);
    expect(w.client.input("x")).toBe(false);
  });

  it("sends typing in frames of at most the input limit and refuses a paste over 64 KiB", () => {
    const w = world();
    w.client.attach(24, 80);
    expect(w.client.input("")).toBe(false);
    expect(w.client.input("ls -la\r")).toBe(true);
    const paste = "x".repeat(TERMINAL_LIMITS.inputChars * 2 + 10);
    expect(w.client.input(paste)).toBe(true);
    const inputs = w.of("terminal.input").map((frame) => frame.data as string);
    expect(inputs.map((data) => data.length)).toEqual([7, 4096, 4096, 10]);
    expect(w.client.input("y".repeat(TERMINAL_LIMITS.pasteBytes + 1))).toBe(false);
    expect(w.notices).toEqual(["paste_too_long"]);
    expect(w.of("terminal.input")).toHaveLength(4);
  });

  it("stops a paste at the first frame no socket took", () => {
    const w = world();
    w.client.attach(24, 80);
    w.setSendOk(false);
    expect(w.client.input("x".repeat(5000))).toBe(false);
  });

  it("sends one resize after the panel stops changing, and none for the same size", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.resize(24, 80);
    w.client.resize(30, 90);
    w.advance(RESIZE_DEBOUNCE_MS / 2);
    w.client.resize(40, 120);
    w.advance(RESIZE_DEBOUNCE_MS);
    expect(w.of("terminal.resize")).toEqual([
      { type: "terminal.resize", terminalId: ID, rows: 40, cols: 120 },
    ]);
  });

  it("holds a resize while detached, and sends the size with the next attach", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.detach();
    w.client.resize(50, 150);
    w.advance(RESIZE_DEBOUNCE_MS);
    expect(w.of("terminal.resize")).toEqual([]);
    w.client.attach(50, 150);
    expect(w.of("terminal.attach").at(-1)).toMatchObject({ rows: 50, cols: 150 });
  });

  it("starts over on the latest output when the screen falls behind", () => {
    const w = world();
    w.client.attach(24, 80);
    const chunk = "z".repeat(TERMINAL_LIMITS.outputFrameBytes);
    let offset = 0;
    while (offset <= MAX_UNDRAWN_BYTES) {
      w.client.receive(output(offset, chunk));
      offset += chunk.length;
    }
    expect(w.notices).toEqual(["too_fast"]);
    expect(w.clears).toBe(1);
    expect(w.of("terminal.attach").at(-1)).toMatchObject({ resumeFrom: null });
    // What was queued before the restart is not acknowledged when it is drawn.
    w.flush();
    expect(w.of("terminal.ack")).toEqual([]);
  });

  it("detaches once on dispose and ignores everything after", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "a"));
    w.client.resize(40, 100);
    w.client.dispose();
    w.client.dispose();
    expect(w.of("terminal.detach")).toEqual([
      { type: "terminal.detach", terminalId: ID, viewerId: "viewer_1" },
    ]);
    w.flush();
    w.advance(1_000);
    w.client.receive(output(1, "b"));
    expect(w.client.attach(24, 80)).toBe(false);
    expect(w.of("terminal.ack")).toEqual([]);
    expect(w.of("terminal.resize")).toEqual([]);
    expect(w.screen).toEqual(["a"]);
  });

  it("sends no acknowledgement while detached", () => {
    const w = world();
    w.client.attach(24, 80);
    w.client.receive(output(0, "a"));
    w.client.detach();
    w.flush();
    expect(w.of("terminal.ack")).toEqual([]);
  });
});

describe("clampSize", () => {
  it("holds sizes inside the object's bounds", () => {
    expect(clampSize(0, -5)).toEqual({ rows: 1, cols: 1 });
    expect(clampSize(24.7, 80.2)).toEqual({ rows: 24, cols: 80 });
    expect(clampSize(Number.NaN, Number.POSITIVE_INFINITY)).toEqual({ rows: 1, cols: 1 });
    expect(clampSize(10_000, 10_000)).toEqual({
      rows: TERMINAL_LIMITS.maxRows,
      cols: TERMINAL_LIMITS.maxCols,
    });
  });
});

describe("inputChunks", () => {
  it("never splits a surrogate pair across frames", () => {
    const text = `${"a".repeat(TERMINAL_LIMITS.inputChars - 1)}😀b`;
    const chunks = inputChunks(text);
    expect(chunks.map((chunk) => chunk.length)).toEqual([TERMINAL_LIMITS.inputChars - 1, 3]);
    expect(chunks.join("")).toBe(text);
  });
});
