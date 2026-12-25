import { CONNECTION_LIMITS, parseConnectionRequest } from "@oncue/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConnectionLink, createConnectionChannel } from "./connection-channel";

function harness(timeoutMs?: number) {
  let next = 0;
  const channel = createConnectionChannel({
    newRef: () => `ref-${++next}`,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const sent: string[] = [];
  const link: ConnectionLink = { send: (text) => sent.push(text) };
  return { channel, sent, link };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the bridge's connection channel", () => {
  it("sends one request and settles with the object's answer for the same reference", async () => {
    const { channel, sent, link } = harness();
    channel.linkUp(link);
    const answer = channel.request("connection_call", { connection: "tc_a" });
    expect(sent.map((raw) => parseConnectionRequest(raw))).toEqual([
      {
        type: "connection.request",
        ref: "ref-1",
        tool: "connection_call",
        arguments: { connection: "tc_a" },
        argumentChars: JSON.stringify({ connection: "tc_a" }).length,
      },
    ]);
    // An answer for another reference, or a second one for this, changes nothing.
    channel.handle({ type: "bridge.connection", ref: "ref-9", text: "no", isError: true });
    channel.handle({ type: "bridge.connection", ref: "ref-1", text: "read", isError: false });
    channel.handle({ type: "bridge.connection", ref: "ref-1", text: "again", isError: true });
    await expect(answer).resolves.toEqual({ text: "read", isError: false });
  });

  it("sends missing arguments as an empty object", () => {
    const { channel, sent, link } = harness();
    channel.linkUp(link);
    void channel.request("connection_tools", undefined);
    expect(parseConnectionRequest(sent[0] as string)?.arguments).toEqual({});
  });

  it("answers at once when no link is up", async () => {
    const { channel, sent } = harness();
    await expect(channel.request("connection_tools", {})).resolves.toMatchObject({
      text: expect.stringContaining("not connected"),
      isError: true,
    });
    expect(sent).toEqual([]);
  });

  it("refuses more open calls than the limit, and arguments over the size limit", async () => {
    const { channel, sent, link } = harness();
    channel.linkUp(link);
    for (let i = 0; i < CONNECTION_LIMITS.maxInFlight; i++) {
      void channel.request("connection_call", {});
    }
    await expect(channel.request("connection_call", {})).resolves.toMatchObject({
      text: expect.stringContaining("at most"),
    });
    expect(sent).toHaveLength(CONNECTION_LIMITS.maxInFlight);
    const other = harness();
    other.channel.linkUp(other.link);
    await expect(
      other.channel.request("connection_call", {
        pad: "x".repeat(CONNECTION_LIMITS.maxArgumentChars),
      }),
    ).resolves.toMatchObject({ text: expect.stringContaining("over"), isError: true });
    expect(other.sent).toEqual([]);
  });

  it("answers every open call when its link drops, and ignores another link going down", async () => {
    const { channel, link } = harness();
    channel.linkUp(link);
    const answer = channel.request("connection_call", {});
    channel.linkDown({ send: () => undefined });
    channel.linkDown(link);
    await expect(answer).resolves.toMatchObject({
      text: expect.stringContaining("dropped"),
      isError: true,
    });
    await expect(channel.request("connection_call", {})).resolves.toMatchObject({
      text: expect.stringContaining("not connected"),
    });
  });

  it("answers a call the object never answers, after the deadline", async () => {
    vi.useFakeTimers();
    const { channel, link } = harness();
    channel.linkUp(link);
    const answer = channel.request("connection_call", {});
    vi.advanceTimersByTime(CONNECTION_LIMITS.answerTimeoutMs);
    await expect(answer).resolves.toMatchObject({
      text: expect.stringContaining("did not answer in time"),
    });
    const shorter = harness(10);
    shorter.channel.linkUp(shorter.link);
    const quick = shorter.channel.request("connection_tools", {});
    vi.advanceTimersByTime(10);
    await expect(quick).resolves.toMatchObject({ isError: true });
  });
});
