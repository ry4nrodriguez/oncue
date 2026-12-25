import { describe, expect, it } from "vitest";
import {
  attachPlan,
  BadHostFrame,
  encodeHostFrame,
  HOST_CLOSE,
  HOST_DATA,
  HOST_EXIT,
  HOST_INPUT,
  HOST_READY,
  HostFrameReader,
  MAX_HOST_PAYLOAD,
  resizePayload,
  ScrollbackRing,
  TokenBucket,
} from "./terminal";

const json = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("the host's frames", () => {
  it("reads data, ready, and exit, whole or split anywhere", () => {
    const wire = Buffer.concat([
      encodeHostFrame(HOST_READY, json({ pid: 42 })),
      encodeHostFrame(HOST_DATA, Buffer.from("hi")),
      encodeHostFrame(HOST_EXIT, json({ exitCode: 3, signal: null })),
      encodeHostFrame(HOST_EXIT, json({ exitCode: null, signal: "SIGHUP" })),
    ]);
    for (const cut of [1, 3, 5, 9, wire.length - 1]) {
      const reader = new HostFrameReader();
      const frames = [...reader.push(wire.subarray(0, cut)), ...reader.push(wire.subarray(cut))];
      expect(frames).toEqual([
        { kind: "ready", pid: 42 },
        { kind: "data", bytes: Buffer.from("hi") },
        { kind: "exit", exitCode: 3, signal: null },
        { kind: "exit", exitCode: null, signal: "SIGHUP" },
      ]);
    }
  });

  it.each([
    ["a kind the host does not send", encodeHostFrame(HOST_INPUT, Buffer.from("x"))],
    ["a close", encodeHostFrame(HOST_CLOSE)],
    [
      "a length past the bound",
      (() => {
        const header = Buffer.alloc(5);
        header.writeUInt8(HOST_DATA, 0);
        header.writeUInt32BE(MAX_HOST_PAYLOAD + 1, 1);
        return header;
      })(),
    ],
    ["a ready that is not JSON", encodeHostFrame(HOST_READY, Buffer.from("{"))],
    ["a ready without a pid", encodeHostFrame(HOST_READY, json({}))],
    ["a ready with pid 0", encodeHostFrame(HOST_READY, json({ pid: 0 }))],
    ["a ready that is a list", encodeHostFrame(HOST_READY, json([1]))],
    [
      "an exit with a negative code",
      encodeHostFrame(HOST_EXIT, json({ exitCode: -1, signal: null })),
    ],
    [
      "an exit with a made-up signal",
      encodeHostFrame(HOST_EXIT, json({ exitCode: null, signal: "rm -rf" })),
    ],
  ])("refuses %s", (_name, wire) => {
    expect(() => new HostFrameReader().push(wire)).toThrow(BadHostFrame);
  });

  it("encodes a resize as two big-endian numbers", () => {
    expect([...resizePayload(40, 120)]).toEqual([0, 40, 0, 120]);
  });
});

describe("the scrollback ring", () => {
  it("keeps the newest bytes by offset and drops the oldest past its limit", () => {
    const ring = new ScrollbackRing(10);
    ring.append(Buffer.from(""));
    ring.append(Buffer.from("abcdef"));
    expect([ring.start, ring.end]).toEqual([0, 6]);
    ring.append(Buffer.from("ghij"));
    ring.append(Buffer.from("kl"));
    expect([ring.start, ring.end]).toEqual([2, 12]);
    expect(ring.slice(2, 100).toString()).toBe("cdefghijkl");
    expect(ring.slice(5, 4).toString()).toBe("fghi");
    expect(ring.slice(1, 4).length).toBe(0);
    expect(ring.slice(12, 4).length).toBe(0);
    expect(ring.slice(4, 0).length).toBe(0);
    ring.append(Buffer.from("0123456789xyz"));
    expect([ring.start, ring.end]).toEqual([15, 25]);
    expect(ring.slice(15, 100).toString()).toBe("3456789xyz");
  });

  it("resumes a place it still holds, and otherwise resets after a newline near the end", () => {
    const ring = new ScrollbackRing(1024);
    ring.append(Buffer.from("one\ntwo\nthree\n"));
    expect(attachPlan(ring, 4, 100)).toEqual({ reset: false, from: 4 });
    expect(attachPlan(ring, ring.end, 100)).toEqual({ reset: false, from: ring.end });
    // A fresh browser of a terminal that has dropped nothing starts at 0.
    expect(attachPlan(ring, null, 100)).toEqual({ reset: true, from: 0 });
    // Past the replay bound it starts after the next newline.
    expect(attachPlan(ring, null, 8)).toEqual({ reset: true, from: 8 });
    const long = new ScrollbackRing(8);
    long.append(Buffer.from("abcdefgh\nij"));
    expect(attachPlan(long, 0, 100)).toEqual({ reset: true, from: 4 + 5 });
    const noNewline = new ScrollbackRing(4);
    noNewline.append(Buffer.from("abcdefgh"));
    expect(attachPlan(noNewline, null, 100)).toEqual({ reset: true, from: 4 });
  });
});

describe("the token bucket", () => {
  it("starts full, refills at its rate up to capacity, and says how long to wait", () => {
    const bucket = new TokenBucket(16, 16, 0);
    expect(bucket.available(0)).toBe(16);
    bucket.take(16, 0);
    expect(bucket.available(0)).toBe(0);
    expect(bucket.waitMs(1, 0)).toBe(63);
    expect(bucket.available(500)).toBe(8);
    expect(bucket.waitMs(1, 500)).toBe(0);
    expect(bucket.available(10_000)).toBe(16);
    // A clock that went back refills nothing.
    expect(bucket.available(5_000)).toBe(16);
  });
});
