import {
  type BridgeTerminalFrame,
  parseBridgeTerminalFrame,
  TERMINAL_LIMITS,
} from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import type { SupervisorOutcome } from "./supervisor-client";
import {
  encodeHostFrame,
  HOST_CLOSE,
  HOST_DATA,
  HOST_EXIT,
  HOST_INPUT,
  HOST_READY,
  HOST_RESIZE,
} from "./terminal";
import {
  createTerminalRelay,
  DETACHED_READ_BYTES_PER_SECOND,
  HOST_CLOSE_GRACE_MS,
  HOST_CONNECT_ATTEMPTS,
  HOST_READY_TIMEOUT_MS,
  type HostSocket,
  INPUT_QUEUE_LIMIT,
  LINK_BUFFER_LIMIT,
  type TerminalLink,
} from "./terminal-relay";

const ID = "term-1";

class FakeHost implements HostSocket {
  readonly written: Buffer[] = [];
  paused = false;
  pauses = 0;
  ended = false;
  destroyed = false;
  queued = 0;
  private dataListener: (chunk: Buffer) => void = () => {};
  private closeListener: () => void = () => {};

  write(data: Buffer): void {
    this.written.push(data);
  }
  writableLength(): number {
    return this.queued;
  }
  pause(): void {
    this.paused = true;
    this.pauses += 1;
  }
  resume(): void {
    this.paused = false;
  }
  end(): void {
    this.ended = true;
  }
  destroy(): void {
    this.destroyed = true;
  }
  onData(listener: (chunk: Buffer) => void): void {
    this.dataListener = listener;
  }
  onClose(listener: () => void): void {
    this.closeListener = listener;
  }
  emit(chunk: Buffer): void {
    this.dataListener(chunk);
  }
  ready(pid = 99): void {
    this.emit(encodeHostFrame(HOST_READY, Buffer.from(JSON.stringify({ pid }))));
  }
  output(text: string | Buffer): void {
    this.emit(encodeHostFrame(HOST_DATA, typeof text === "string" ? Buffer.from(text) : text));
  }
  exit(exitCode: number | null, signal: string | null): void {
    this.emit(encodeHostFrame(HOST_EXIT, Buffer.from(JSON.stringify({ exitCode, signal }))));
  }
  close(): void {
    this.closeListener();
  }
  kinds(): number[] {
    return this.written.map((frame) => frame.readUInt8(0));
  }
}

class FakeLink implements TerminalLink {
  readonly frames: BridgeTerminalFrame[] = [];
  buffered = 0;
  send(text: string): void {
    const frame = parseBridgeTerminalFrame(text);
    if (frame === null) {
      throw new Error(`the relay sent a frame the object would refuse: ${text.slice(0, 80)}`);
    }
    this.frames.push(frame);
  }
  bufferedAmount(): number {
    return this.buffered;
  }
  types(): string[] {
    return this.frames.map((frame) => frame.type);
  }
  outputBytes(): number {
    return this.frames.reduce(
      (sum, frame) =>
        frame.type === "terminal.output" ? sum + Buffer.from(frame.data, "base64").length : sum,
      0,
    );
  }
}

function world(
  options: {
    start?: SupervisorOutcome<{ readonly pid: number }>;
    hostAfterAttempts?: number;
    pickPortFails?: boolean;
  } = {},
) {
  let now = 0;
  const timers: { due: number; run: () => void; cancelled: boolean }[] = [];
  const host = new FakeHost();
  let attempts = 0;
  const starts: { port: number; rows: number; cols: number }[] = [];
  const logs: string[] = [];
  const relay = createTerminalRelay({
    supervisor: {
      startTerminal: async (request) => {
        starts.push({ ...request });
        return options.start ?? { kind: "ok", value: { pid: 77 } };
      },
    },
    pickPort: async () => {
      if (options.pickPortFails === true) {
        throw new Error("no port");
      }
      return 45_000;
    },
    connectHost: async () => {
      attempts += 1;
      return attempts > (options.hostAfterAttempts ?? 0) ? host : null;
    },
    nowMs: () => now,
    setTimer: (run, ms) => {
      const timer = { due: now + ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    log: (line) => logs.push(line),
  });
  const link = new FakeLink();
  relay.linkUp(link);
  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  }
  async function advance(ms: number): Promise<void> {
    const until = now + ms;
    for (;;) {
      await settle();
      const next = timers
        .filter((timer) => !timer.cancelled && timer.due <= until)
        .sort((a, b) => a.due - b.due)[0];
      if (next === undefined) {
        break;
      }
      now = Math.max(now, next.due);
      next.cancelled = true;
      next.run();
    }
    now = until;
    await settle();
  }
  async function opened(): Promise<void> {
    relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await advance(0);
    host.ready();
    await settle();
  }
  return { relay, host, link, starts, logs, advance, settle, opened, attempts: () => attempts };
}

describe("opening a terminal", () => {
  it("asks the supervisor, reaches the host, and says started once it is ready", async () => {
    const w = world({ hostAfterAttempts: 2 });
    w.relay.handle({ action: "open", terminalId: ID, rows: 30, cols: 100 });
    await w.advance(1_000);
    expect(w.starts).toEqual([{ port: 45_000, rows: 30, cols: 100 }]);
    expect(w.attempts()).toBe(3);
    expect(w.link.types()).toEqual([]);
    w.host.ready();
    await w.settle();
    expect(w.link.frames).toEqual([{ type: "terminal.started", terminalId: ID }]);
    expect(w.relay.snapshot()).toMatchObject({ terminalId: ID, phase: "running", viewer: null });
    // The open repeated is answered as it was, and starts nothing.
    w.relay.handle({ action: "open", terminalId: ID, rows: 30, cols: 100 });
    expect(w.link.types()).toEqual(["terminal.started", "terminal.started"]);
    expect(w.starts).toHaveLength(1);
  });

  it.each([
    [{ kind: "refused", denial: "no_such_agent" } as const, "refused"],
    [{ kind: "failed", detail: "spawn" } as const, "failed"],
    [{ kind: "unreachable" } as const, "unreachable"],
  ])("reports a supervisor answer of %o as %s", async (start, reason) => {
    const w = world({ start });
    w.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await w.advance(0);
    expect(w.link.frames).toEqual([{ type: "terminal.failed", terminalId: ID, reason }]);
    expect(w.relay.snapshot()).toBeNull();
  });

  it("fails when no port can be had, when the host never listens, or never says ready", async () => {
    const noPort = world({ pickPortFails: true });
    noPort.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await noPort.advance(0);
    expect(noPort.link.frames).toEqual([
      { type: "terminal.failed", terminalId: ID, reason: "failed" },
    ]);
    const silent = world({ hostAfterAttempts: HOST_CONNECT_ATTEMPTS });
    silent.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await silent.advance(60_000);
    expect(silent.link.frames).toEqual([
      { type: "terminal.failed", terminalId: ID, reason: "unreachable" },
    ]);
    const mute = world();
    mute.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await mute.advance(HOST_READY_TIMEOUT_MS + 1);
    expect(mute.link.frames).toEqual([
      { type: "terminal.failed", terminalId: ID, reason: "unreachable" },
    ]);
    expect(mute.host.destroyed).toBe(true);
  });

  it("fails a host that hangs up or sends garbage before it is ready", async () => {
    const hungUp = world();
    hungUp.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await hungUp.advance(0);
    hungUp.host.close();
    expect(hungUp.link.frames).toEqual([
      { type: "terminal.failed", terminalId: ID, reason: "unreachable" },
    ]);
    const garbage = world();
    garbage.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await garbage.advance(0);
    garbage.host.emit(encodeHostFrame(HOST_INPUT, Buffer.from("x")));
    expect(garbage.link.frames).toEqual([
      { type: "terminal.failed", terminalId: ID, reason: "failed" },
    ]);
  });

  it("opens one terminal at a time", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({ action: "open", terminalId: "term-2", rows: 24, cols: 80 });
    expect(w.link.frames.at(-1)).toEqual({
      type: "terminal.failed",
      terminalId: "term-2",
      reason: "already_open",
    });
  });
});

describe("output", () => {
  it("is kept while nobody is attached, and replayed from the start on the first attach", async () => {
    const w = world();
    await w.opened();
    w.host.output("$ ls\r\nREADME\r\n");
    await w.settle();
    expect(w.link.types()).toEqual(["terminal.started"]);
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 40,
      cols: 120,
      resumeFrom: null,
    });
    expect(w.link.frames.slice(1)).toEqual([
      { type: "terminal.reset", terminalId: ID, offset: 0 },
      {
        type: "terminal.output",
        terminalId: ID,
        offset: 0,
        data: Buffer.from("$ ls\r\nREADME\r\n").toString("base64"),
      },
    ]);
    // The attach told the host the browser's size.
    expect(w.host.kinds()).toContain(HOST_RESIZE);
  });

  it("resumes a browser from where it was, with no reset", async () => {
    const w = world();
    await w.opened();
    w.host.output("abcdef");
    await w.settle();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: 4,
    });
    expect(w.link.frames.slice(1)).toEqual([
      {
        type: "terminal.output",
        terminalId: ID,
        offset: 4,
        data: Buffer.from("ef").toString("base64"),
      },
    ]);
  });

  it("sends no more than the window past the last acknowledgement, and stops the host until acked", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    const big = Buffer.alloc(TERMINAL_LIMITS.windowBytes * 3, 0x61);
    for (let i = 0; i < big.length; i += 16 * 1024) {
      w.host.output(big.subarray(i, i + 16 * 1024));
    }
    await w.advance(5_000);
    expect(w.link.outputBytes()).toBe(TERMINAL_LIMITS.windowBytes);
    expect(w.host.paused).toBe(true);
    for (const frame of w.link.frames) {
      if (frame.type === "terminal.output") {
        expect(Buffer.from(frame.data, "base64").length).toBeLessThanOrEqual(
          TERMINAL_LIMITS.outputFrameBytes,
        );
      }
    }
    // An ack past what was sent counts only what was.
    w.relay.handle({ action: "ack", terminalId: ID, offset: 10 ** 9 });
    await w.advance(5_000);
    expect(w.link.outputBytes()).toBe(TERMINAL_LIMITS.windowBytes * 2);
    w.relay.handle({ action: "ack", terminalId: ID, offset: TERMINAL_LIMITS.windowBytes * 2 });
    await w.advance(5_000);
    expect(w.link.outputBytes()).toBe(big.length);
    expect(w.host.paused).toBe(false);
  });

  it("keeps to the frame rate: a burst, then the rest at the rate", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    for (let i = 0; i < 40; i += 1) {
      w.host.output("x");
      w.relay.handle({ action: "ack", terminalId: ID, offset: i });
    }
    const sent = () => w.link.types().filter((type) => type === "terminal.output").length;
    expect(sent()).toBe(TERMINAL_LIMITS.framesPerSecond);
    await w.advance(1_000);
    // What waited went in the frames the rate allowed, so nothing was lost.
    expect(w.link.outputBytes()).toBe(40);
    expect(sent()).toBeLessThanOrEqual(TERMINAL_LIMITS.framesPerSecond * 2);
  });

  it("waits while the link to the object is backed up", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    w.link.buffered = LINK_BUFFER_LIMIT + 1;
    w.host.output("held");
    await w.advance(200);
    expect(w.link.outputBytes()).toBe(0);
    w.link.buffered = 0;
    await w.advance(100);
    expect(w.link.outputBytes()).toBe(4);
  });

  it("reads a host with nobody attached no faster than the detached rate", async () => {
    const w = world();
    await w.opened();
    const chunk = Buffer.alloc(64 * 1024, 0x62);
    for (let read = 0; read <= DETACHED_READ_BYTES_PER_SECOND; read += chunk.length) {
      w.host.output(chunk);
    }
    expect(w.host.paused).toBe(true);
    await w.advance(1_000);
    expect(w.host.paused).toBe(false);
    // The ring kept only its bound.
    const snapshot = w.relay.snapshot();
    expect((snapshot?.ringEnd ?? 0) - (snapshot?.ringStart ?? 0)).toBe(
      TERMINAL_LIMITS.scrollbackBytes,
    );
  });
});

describe("viewers", () => {
  it("a detach from another viewer changes nothing; the attached one's detach lets the host run", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    w.relay.handle({ action: "detach", terminalId: ID, viewerId: "v0" });
    expect(w.relay.snapshot()?.viewer).toBe("v1");
    w.relay.handle({ action: "detach", terminalId: ID, viewerId: "v1" });
    expect(w.relay.snapshot()?.viewer).toBeNull();
    w.host.output("quiet");
    await w.settle();
    expect(w.link.types().filter((type) => type === "terminal.output")).toEqual([]);
  });

  it("loses its viewer when the link it attached on goes down", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    w.relay.linkDown(w.link);
    expect(w.relay.snapshot()?.viewer).toBeNull();
    w.relay.linkDown(new FakeLink());
  });

  it("says an unknown terminal ended, so the object closes it", async () => {
    const w = world();
    w.relay.handle({
      action: "attach",
      terminalId: "gone",
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    expect(w.link.frames).toEqual([
      { type: "terminal.exited", terminalId: "gone", exitCode: null, signal: null },
    ]);
  });
});

describe("input, resize, and close", () => {
  it("passes input and resizes to the host, and ignores them for any other terminal", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({ action: "input", terminalId: ID, data: "ls\r" });
    w.relay.handle({ action: "resize", terminalId: ID, rows: 50, cols: 132 });
    w.relay.handle({ action: "input", terminalId: "other", data: "rm -rf /\r" });
    w.relay.handle({ action: "resize", terminalId: "other", rows: 1, cols: 1 });
    w.relay.handle({ action: "ack", terminalId: "other", offset: 5 });
    w.relay.handle({ action: "detach", terminalId: "other", viewerId: "v" });
    w.relay.handle({ action: "close", terminalId: "other" });
    expect(w.host.written).toEqual([
      encodeHostFrame(HOST_INPUT, Buffer.from("ls\r")),
      encodeHostFrame(HOST_RESIZE, Buffer.from([0, 50, 0, 132])),
    ]);
  });

  it("drops input a shell is not reading, past the queue's bound", async () => {
    const w = world();
    await w.opened();
    w.host.queued = INPUT_QUEUE_LIMIT;
    w.relay.handle({ action: "input", terminalId: ID, data: "x" });
    w.relay.handle({ action: "input", terminalId: ID, data: "y" });
    expect(w.host.written).toEqual([]);
    expect(w.logs.filter((line) => line.includes("input dropped"))).toHaveLength(1);
    w.host.queued = 0;
    w.relay.handle({ action: "input", terminalId: ID, data: "z" });
    expect(w.host.kinds()).toEqual([HOST_INPUT]);
  });

  it("closes: CLOSE to the host, then exited with how the shell ended", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({ action: "close", terminalId: ID });
    w.relay.handle({ action: "close", terminalId: ID });
    expect(w.host.kinds()).toEqual([HOST_CLOSE]);
    w.host.exit(null, "SIGHUP");
    w.host.close();
    expect(w.link.frames.at(-1)).toEqual({
      type: "terminal.exited",
      terminalId: ID,
      exitCode: null,
      signal: "SIGHUP",
    });
    expect(w.relay.snapshot()).toBeNull();
    // After it, a new terminal may open.
    w.relay.handle({ action: "open", terminalId: "term-2", rows: 24, cols: 80 });
    await w.advance(0);
    expect(w.relay.snapshot()?.terminalId).toBe("term-2");
  });

  it("drops a host that does not end within the grace", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({ action: "close", terminalId: ID });
    await w.advance(HOST_CLOSE_GRACE_MS + 1);
    expect(w.host.destroyed).toBe(true);
    expect(w.link.frames.at(-1)).toMatchObject({ type: "terminal.exited", terminalId: ID });
  });

  it("closes a terminal still starting as soon as its host is reached", async () => {
    const w = world({ hostAfterAttempts: 1 });
    w.relay.handle({ action: "open", terminalId: ID, rows: 24, cols: 80 });
    await w.settle();
    w.relay.handle({ action: "close", terminalId: ID });
    await w.advance(150);
    expect(w.host.kinds()).toEqual([HOST_CLOSE]);
    w.host.ready();
    expect(w.link.types()).not.toContain("terminal.started");
    w.host.close();
    expect(w.link.frames.at(-1)).toMatchObject({ type: "terminal.exited", terminalId: ID });
  });

  it("reports an exit of the shell's own, and a host that sends garbage while running", async () => {
    const w = world();
    await w.opened();
    w.host.exit(3, null);
    w.host.close();
    expect(w.link.frames.at(-1)).toEqual({
      type: "terminal.exited",
      terminalId: ID,
      exitCode: 3,
      signal: null,
    });
    const g = world();
    await g.opened();
    g.host.emit(encodeHostFrame(0x7f));
    expect(g.link.frames.at(-1)).toMatchObject({ type: "terminal.exited", terminalId: ID });
    expect(g.host.destroyed).toBe(true);
  });

  it("closes the host on shutdown, and shutting down with none does nothing", async () => {
    const w = world();
    await w.relay.shutdown();
    await w.opened();
    await w.relay.shutdown();
    expect(w.host.kinds()).toEqual([HOST_CLOSE]);
    expect(w.host.ended).toBe(true);
    expect(w.relay.snapshot()).toBeNull();
  });

  it("never logs what passes through it", async () => {
    const w = world();
    await w.opened();
    w.relay.handle({
      action: "attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });
    w.host.output("SECRET_ON_SCREEN");
    w.relay.handle({ action: "input", terminalId: ID, data: "SECRET_TYPED" });
    w.host.queued = INPUT_QUEUE_LIMIT;
    w.relay.handle({ action: "input", terminalId: ID, data: "SECRET_TYPED" });
    expect(w.logs.join("\n")).not.toContain("SECRET");
  });
});
