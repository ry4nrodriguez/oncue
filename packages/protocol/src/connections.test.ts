import { describe, expect, it } from "vitest";
import {
  BRIDGE_CONNECTION_PREFIX,
  CONNECTION_LIMITS,
  CONNECTION_REQUEST_PREFIX,
  encodeBridgeConnection,
  encodeConnectionRequest,
  isConnectionRef,
  parseBridgeConnection,
  parseConnectionChoices,
  parseConnectionRequest,
} from "./connections";

describe("connection frame prefixes", () => {
  it("every encoded frame starts with its prefix, so the object can route it unread", () => {
    expect(
      encodeConnectionRequest({ ref: "r1", tool: "connection_call", arguments: {} }).startsWith(
        CONNECTION_REQUEST_PREFIX,
      ),
    ).toBe(true);
    expect(
      encodeBridgeConnection({ ref: "r1", text: "x", isError: false }).startsWith(
        BRIDGE_CONNECTION_PREFIX,
      ),
    ).toBe(true);
  });
});

describe("connection references", () => {
  it.each([
    ["r1", true],
    ["a".repeat(64), true],
    ["a".repeat(65), false],
    ["", false],
    ["has space", false],
    [7, false],
  ])("%s is a reference: %s", (value, expected) => {
    expect(isConnectionRef(value)).toBe(expected);
  });
});

describe("parsing a bridge's request", () => {
  it("reads a request and measures its arguments", () => {
    const args = { connection: "tc_a", tool: "search", arguments: { query: "x" } };
    const frame = parseConnectionRequest(
      encodeConnectionRequest({ ref: "r1", tool: "connection_call", arguments: args }),
    );
    expect(frame).toEqual({
      type: "connection.request",
      ref: "r1",
      tool: "connection_call",
      arguments: args,
      argumentChars: JSON.stringify(args).length,
    });
  });

  it("treats missing arguments as an empty object", () => {
    expect(
      parseConnectionRequest('{"type":"connection.request","ref":"r","tool":"connection_tools"}'),
    ).toMatchObject({ arguments: {}, argumentChars: 2 });
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["another type", '{"type":"bridge.connection","ref":"r","tool":"connection_call"}'],
    ["a bad reference", '{"type":"connection.request","ref":"a b","tool":"connection_call"}'],
    ["an unknown tool", '{"type":"connection.request","ref":"r","tool":"shell"}'],
  ])("refuses %s", (_name, raw) => {
    expect(parseConnectionRequest(raw)).toBeNull();
  });

  it("refuses a frame over the size limit before parsing it", () => {
    const raw = encodeConnectionRequest({
      ref: "r",
      tool: "connection_call",
      arguments: { pad: "x".repeat(CONNECTION_LIMITS.maxArgumentChars + 600) },
    });
    expect(parseConnectionRequest(raw)).toBeNull();
  });

  it("refuses arguments over the limit even when the frame fits", () => {
    // Escaped characters grow when measured again, so the frame fits but the arguments do not.
    const raw = `{"type":"connection.request","ref":"r","tool":"connection_call","arguments":{"p":"${"x".repeat(
      CONNECTION_LIMITS.maxArgumentChars,
    )}"}}`;
    expect(parseConnectionRequest(raw)).toBeNull();
  });
});

describe("parsing the object's answer", () => {
  it("reads an answer", () => {
    const raw = encodeBridgeConnection({ ref: "r1", text: "hello", isError: true });
    expect(parseBridgeConnection(raw)).toEqual({
      type: "bridge.connection",
      ref: "r1",
      text: "hello",
      isError: true,
    });
  });

  it("cuts a long answer when encoding it", () => {
    const raw = encodeBridgeConnection({
      ref: "r1",
      text: "x".repeat(CONNECTION_LIMITS.maxAnswerChars + 10),
      isError: false,
    });
    expect(parseBridgeConnection(raw)?.text).toHaveLength(CONNECTION_LIMITS.maxAnswerChars);
  });

  it.each([
    ["not JSON", "x"],
    ["another type", '{"type":"connection.request","ref":"r","text":"","isError":false}'],
    ["a bad reference", '{"type":"bridge.connection","ref":"","text":"","isError":false}'],
    [
      "text that is not a string",
      '{"type":"bridge.connection","ref":"r","text":1,"isError":false}',
    ],
    ["no error flag", '{"type":"bridge.connection","ref":"r","text":""}'],
    [
      "text over the limit",
      `{"type":"bridge.connection","ref":"r","text":"${"x".repeat(CONNECTION_LIMITS.maxAnswerChars + 1)}","isError":false}`,
    ],
    [
      "a frame over the size limit",
      `{"type":"bridge.connection","ref":"r","text":"${"\\n".repeat(CONNECTION_LIMITS.maxAnswerChars + 300)}","isError":false}`,
    ],
  ])("refuses %s", (_name, raw) => {
    expect(parseBridgeConnection(raw)).toBeNull();
  });
});

describe("parsing a session's choice of connections", () => {
  it("reads choices, and an empty list", () => {
    expect(
      parseConnectionChoices([
        { connectionId: "tc_a", access: "read" },
        { connectionId: "tc_b", access: "read_write" },
      ]),
    ).toEqual([
      { connectionId: "tc_a", access: "read" },
      { connectionId: "tc_b", access: "read_write" },
    ]);
    expect(parseConnectionChoices([])).toEqual([]);
  });

  it.each([
    ["not a list", { connectionId: "tc_a" }],
    [
      "too many",
      Array.from({ length: CONNECTION_LIMITS.maxChosen + 1 }, (_, i) => ({
        connectionId: `tc_${i}`,
        access: "read",
      })),
    ],
    ["an entry that is not an object", ["tc_a"]],
    ["a null entry", [null]],
    ["a list entry", [[]]],
    ["an id that is not a string", [{ connectionId: 1, access: "read" }]],
    ["an id of the wrong shape", [{ connectionId: "conn_a", access: "read" }]],
    [
      "a repeated id",
      [
        { connectionId: "tc_a", access: "read" },
        { connectionId: "tc_a", access: "read_write" },
      ],
    ],
    ["an unknown access", [{ connectionId: "tc_a", access: "write" }]],
  ])("refuses %s", (_name, value) => {
    expect(parseConnectionChoices(value)).toBeNull();
  });
});
