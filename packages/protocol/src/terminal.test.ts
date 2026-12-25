import { describe, expect, it } from "vitest";
import {
  BRIDGE_TERMINAL_FRAME_PREFIX,
  type BridgeTerminalFrame,
  type ClientTerminalFrame,
  encodeTerminalFrame,
  encodeToBridgeTerminal,
  isTerminalId,
  MAX_OUTPUT_DATA_CHARS,
  parseBridgeTerminalFrame,
  parseClientTerminalFrame,
  parseToBridgeTerminal,
  parseToClientTerminalFrame,
  TERMINAL_FRAME_PREFIX,
  TERMINAL_LIMITS,
  type ToBridgeTerminal,
  type ToClientTerminalFrame,
} from "./terminal";
import { makeCommittedEvent } from "./testing";
import { applyEvent, emptyView, terminalOpen } from "./view";

const ID = "3f6a1c2e-0b4d-4f7a-9e1c-2d3b4a5c6d7e";
// "hello\r\n"
const DATA = "aGVsbG8NCg==";

describe("terminal frames", () => {
  const bridgeFrames: BridgeTerminalFrame[] = [
    { type: "terminal.started", terminalId: ID },
    { type: "terminal.failed", terminalId: ID, reason: "unreachable" },
    { type: "terminal.exited", terminalId: ID, exitCode: 0, signal: null },
    { type: "terminal.exited", terminalId: ID, exitCode: null, signal: "SIGHUP" },
    { type: "terminal.output", terminalId: ID, offset: 12, data: DATA },
    { type: "terminal.reset", terminalId: ID, offset: 0 },
  ];

  it("round-trips every bridge frame, type first", () => {
    for (const frame of bridgeFrames) {
      const wire = encodeTerminalFrame(frame);
      expect(wire.startsWith(TERMINAL_FRAME_PREFIX)).toBe(true);
      expect(parseBridgeTerminalFrame(wire)).toEqual(frame);
    }
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["no id", JSON.stringify({ type: "terminal.started" })],
    ["a bad id", JSON.stringify({ type: "terminal.started", terminalId: "../x" })],
    ["an unknown type", JSON.stringify({ type: "terminal.exec", terminalId: ID })],
    [
      "an unknown failure",
      JSON.stringify({ type: "terminal.failed", terminalId: ID, reason: "x" }),
    ],
    [
      "a negative exit code",
      JSON.stringify({ type: "terminal.exited", terminalId: ID, exitCode: -1, signal: null }),
    ],
    [
      "a signal that is not one",
      JSON.stringify({ type: "terminal.exited", terminalId: ID, exitCode: null, signal: "$(id)" }),
    ],
    [
      "output that is not base64",
      JSON.stringify({ type: "terminal.output", terminalId: ID, offset: 0, data: "no spaces!" }),
    ],
    [
      "empty output",
      JSON.stringify({ type: "terminal.output", terminalId: ID, offset: 0, data: "" }),
    ],
    [
      "output past one frame",
      JSON.stringify({
        type: "terminal.output",
        terminalId: ID,
        offset: 0,
        data: "A".repeat(MAX_OUTPUT_DATA_CHARS + 4),
      }),
    ],
    [
      "a fractional offset",
      JSON.stringify({ type: "terminal.output", terminalId: ID, offset: 1.5, data: DATA }),
    ],
    ["a missing offset", JSON.stringify({ type: "terminal.reset", terminalId: ID })],
  ])("refuses a bridge frame with %s", (_name, raw) => {
    expect(parseBridgeTerminalFrame(raw)).toBeNull();
  });

  it("accepts a full output frame and refuses anything longer than one", () => {
    // One full frame of 0x07 bytes, base64.
    const full = `${"BwcH".repeat(Math.floor(TERMINAL_LIMITS.outputFrameBytes / 3))}Bwc=`;
    expect(full.length).toBeLessThanOrEqual(MAX_OUTPUT_DATA_CHARS);
    expect(
      parseBridgeTerminalFrame(
        encodeTerminalFrame({ type: "terminal.output", terminalId: ID, offset: 0, data: full }),
      ),
    ).not.toBeNull();
    expect(parseBridgeTerminalFrame(" ".repeat(MAX_OUTPUT_DATA_CHARS + 600))).toBeNull();
  });

  const clientFrames: ClientTerminalFrame[] = [
    {
      type: "terminal.attach",
      terminalId: ID,
      viewerId: "v1",
      rows: 24,
      cols: 80,
      resumeFrom: null,
    },
    { type: "terminal.attach", terminalId: ID, viewerId: "v1", rows: 24, cols: 80, resumeFrom: 9 },
    { type: "terminal.detach", terminalId: ID, viewerId: "v1" },
    { type: "terminal.input", terminalId: ID, data: "ls\r" },
    { type: "terminal.resize", terminalId: ID, rows: 500, cols: 1000 },
    { type: "terminal.ack", terminalId: ID, offset: 4096 },
  ];

  it("round-trips every browser frame", () => {
    for (const frame of clientFrames) {
      const wire = encodeTerminalFrame(frame);
      expect(wire.startsWith(TERMINAL_FRAME_PREFIX)).toBe(true);
      expect(parseClientTerminalFrame(wire)).toEqual(frame);
    }
  });

  it.each([
    ["a size of zero", { type: "terminal.resize", terminalId: ID, rows: 0, cols: 80 }],
    ["too many columns", { type: "terminal.resize", terminalId: ID, rows: 24, cols: 1001 }],
    ["too many rows", { type: "terminal.resize", terminalId: ID, rows: 501, cols: 80 }],
    ["a fractional size", { type: "terminal.resize", terminalId: ID, rows: 2.5, cols: 80 }],
    ["empty input", { type: "terminal.input", terminalId: ID, data: "" }],
    ["input past one frame", { type: "terminal.input", terminalId: ID, data: "x".repeat(4097) }],
    ["input that is not text", { type: "terminal.input", terminalId: ID, data: 7 }],
    ["a bad viewer", { type: "terminal.detach", terminalId: ID, viewerId: "a b" }],
    [
      "an attach with a bad viewer",
      { type: "terminal.attach", terminalId: ID, viewerId: "", rows: 1, cols: 1, resumeFrom: null },
    ],
    [
      "an attach with a bad place",
      { type: "terminal.attach", terminalId: ID, viewerId: "v", rows: 1, cols: 1, resumeFrom: -1 },
    ],
    [
      "an attach with no size",
      { type: "terminal.attach", terminalId: ID, viewerId: "v", resumeFrom: null },
    ],
    ["a negative ack", { type: "terminal.ack", terminalId: ID, offset: -1 }],
    [
      "a frame meant for the bridge",
      { type: "terminal.output", terminalId: ID, offset: 0, data: DATA },
    ],
    ["no id", { type: "terminal.ack", offset: 1 }],
  ])("refuses a browser frame with %s", (_name, frame) => {
    expect(parseClientTerminalFrame(JSON.stringify(frame))).toBeNull();
  });

  it("refuses a browser frame larger than any input frame could be", () => {
    expect(parseClientTerminalFrame(" ".repeat(TERMINAL_LIMITS.inputChars * 6 + 600))).toBeNull();
  });

  it("parses what the object sends a browser", () => {
    const frames: ToClientTerminalFrame[] = [
      { type: "terminal.output", terminalId: ID, offset: 0, data: DATA },
      { type: "terminal.reset", terminalId: ID, offset: 3 },
      { type: "terminal.detached", terminalId: ID, reason: "attached_elsewhere" },
    ];
    for (const frame of frames) {
      expect(parseToClientTerminalFrame(encodeTerminalFrame(frame))).toEqual(frame);
    }
    expect(
      parseToClientTerminalFrame(
        JSON.stringify({ type: "terminal.detached", terminalId: ID, reason: "boom" }),
      ),
    ).toBeNull();
    expect(
      parseToClientTerminalFrame(JSON.stringify({ type: "terminal.started", terminalId: ID })),
    ).toBeNull();
    expect(parseToClientTerminalFrame("null")).toBeNull();
  });

  it("round-trips every message to the bridge", () => {
    const messages: ToBridgeTerminal[] = [
      { action: "open", terminalId: ID, rows: 24, cols: 80 },
      { action: "attach", terminalId: ID, viewerId: "v", rows: 24, cols: 80, resumeFrom: null },
      { action: "attach", terminalId: ID, viewerId: "v", rows: 24, cols: 80, resumeFrom: 77 },
      { action: "detach", terminalId: ID, viewerId: "v" },
      { action: "input", terminalId: ID, data: "\u0003" },
      { action: "resize", terminalId: ID, rows: 30, cols: 100 },
      { action: "ack", terminalId: ID, offset: 10 },
      { action: "close", terminalId: ID },
    ];
    for (const message of messages) {
      const wire = encodeToBridgeTerminal(message);
      expect(wire.startsWith(BRIDGE_TERMINAL_FRAME_PREFIX)).toBe(true);
      expect(parseToBridgeTerminal(JSON.parse(wire))).toEqual(message);
    }
  });

  it.each([
    ["nothing", null],
    ["another frame", { type: "bridge.policy", terminalId: ID }],
    ["an unknown action", { type: "bridge.terminal", action: "exec", terminalId: ID }],
    ["no id", { type: "bridge.terminal", action: "close" }],
    ["an open with no size", { type: "bridge.terminal", action: "open", terminalId: ID }],
    [
      "an attach with a bad viewer",
      {
        type: "bridge.terminal",
        action: "attach",
        terminalId: ID,
        viewerId: 1,
        rows: 1,
        cols: 1,
        resumeFrom: null,
      },
    ],
    [
      "an attach with a bad place",
      {
        type: "bridge.terminal",
        action: "attach",
        terminalId: ID,
        viewerId: "v",
        rows: 1,
        cols: 1,
        resumeFrom: "0",
      },
    ],
    ["a bad detach", { type: "bridge.terminal", action: "detach", terminalId: ID }],
    ["empty input", { type: "bridge.terminal", action: "input", terminalId: ID, data: "" }],
    [
      "a bad resize",
      { type: "bridge.terminal", action: "resize", terminalId: ID, rows: 0, cols: 1 },
    ],
    ["a bad ack", { type: "bridge.terminal", action: "ack", terminalId: ID, offset: null }],
  ])("the bridge refuses %s", (_name, value) => {
    expect(parseToBridgeTerminal(value)).toBeNull();
  });

  it("knows a terminal id", () => {
    expect(isTerminalId(ID)).toBe(true);
    expect(isTerminalId("")).toBe(false);
    expect(isTerminalId("a/b")).toBe(false);
    expect(isTerminalId(3)).toBe(false);
  });
});

describe("the view's terminal", () => {
  function attached(generation: number) {
    let view = applyEvent(
      emptyView(),
      makeCommittedEvent(
        "sandbox.provisioning",
        { sandboxGeneration: generation },
        { sessionSequence: 1 },
      ),
    );
    view = applyEvent(
      view,
      makeCommittedEvent(
        "sandbox.attached",
        { sandboxGeneration: generation },
        { sessionSequence: 2 },
      ),
    );
    return view;
  }

  it("is open from terminal.opened until terminal.closed, and only on the running generation", () => {
    let view = attached(2);
    expect(view.terminal).toBeNull();
    expect(terminalOpen(view)).toBe(false);
    view = applyEvent(
      view,
      makeCommittedEvent(
        "terminal.opened",
        {
          sandboxGeneration: 2,
          payload: { terminalId: "term_1", rows: 30, cols: 100 },
        },
        { sessionSequence: 3 },
      ),
    );
    expect(view.terminal).toMatchObject({
      terminalId: "term_1",
      generation: 2,
      rows: 30,
      cols: 100,
    });
    expect(terminalOpen(view)).toBe(
      view.sandbox.state === "attached" || view.sandbox.state === "active",
    );
    // A close for another terminal changes nothing.
    view = applyEvent(
      view,
      makeCommittedEvent(
        "terminal.closed",
        {
          sandboxGeneration: 2,
          payload: { terminalId: "term_0", reason: "user", exitCode: null, signal: null },
        },
        { sessionSequence: 4 },
      ),
    );
    expect(view.terminal?.closed).toBeNull();
    view = applyEvent(
      view,
      makeCommittedEvent(
        "terminal.closed",
        {
          sandboxGeneration: 2,
          payload: { terminalId: "term_1", reason: "exited", exitCode: 3, signal: null },
        },
        { sessionSequence: 5 },
      ),
    );
    expect(view.terminal?.closed).toMatchObject({ reason: "exited", exitCode: 3 });
    expect(terminalOpen(view)).toBe(false);
  });

  it("is not open on another generation than the sandbox's", () => {
    let view = attached(3);
    view = applyEvent(
      view,
      makeCommittedEvent(
        "terminal.opened",
        {
          sandboxGeneration: 2,
          payload: { terminalId: "term_1", rows: 24, cols: 80 },
        },
        { sessionSequence: 3 },
      ),
    );
    expect(terminalOpen(view)).toBe(false);
  });
});
