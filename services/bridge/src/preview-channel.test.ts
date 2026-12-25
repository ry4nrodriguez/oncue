import { PREVIEW_LIMITS, parseBridgePreviewFrame, type ToBridgePreview } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { createPreviewAccess, sha256Hex } from "./preview-access";
import { createPreviewChannel, type PreviewLink } from "./preview-channel";

const TICKET: ToBridgePreview = {
  action: "ticket",
  generation: 2,
  ticketHash: sha256Hex("t"),
  mode: "frame",
  path: "/",
  ttlMs: 60_000,
  frameAncestor: "https://oncue.example",
};

function setup() {
  let now = 0;
  const access = createPreviewAccess({ generation: 2, nowMs: () => now });
  const channel = createPreviewChannel({ access, nowMs: () => now });
  const sent: string[] = [];
  const link: PreviewLink = { send: (text) => sent.push(text) };
  return {
    access,
    channel,
    sent,
    link,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("the preview channel", () => {
  it("answers a held ticket and a refused one on the link it came on", () => {
    const { channel, sent, link, access } = setup();
    channel.linkUp(link);
    channel.handle(TICKET);
    channel.handle({ ...TICKET, generation: 3 });
    expect(sent.map((text) => parseBridgePreviewFrame(text))).toEqual([
      { type: "preview.ticket", ticketHash: TICKET.ticketHash, outcome: "held" },
      {
        type: "preview.ticket",
        ticketHash: TICKET.ticketHash,
        outcome: "refused",
        reason: "wrong_generation",
      },
    ]);
    expect(access.redeem("t")).not.toBeNull();
  });

  it("still holds a ticket while no link is up, and answers nothing", () => {
    const { channel, sent, access } = setup();
    channel.handle(TICKET);
    expect(sent).toEqual([]);
    expect(access.sizes().tickets).toBe(1);
  });

  it("reports use at most once an interval, and only while a link is up", () => {
    const { channel, sent, link, advance } = setup();
    channel.noteActivity();
    expect(sent).toEqual([]);
    channel.linkUp(link);
    channel.noteActivity();
    channel.noteActivity();
    expect(sent).toEqual(['{"type":"preview.activity"}']);
    advance(PREVIEW_LIMITS.activityIntervalMs - 1);
    channel.noteActivity();
    expect(sent).toHaveLength(1);
    advance(1);
    channel.noteActivity();
    expect(sent).toHaveLength(2);
  });

  it("drops a link only when it is the current one", () => {
    const { channel, sent, link } = setup();
    const other: PreviewLink = { send: () => {} };
    channel.linkUp(link);
    channel.linkDown(other);
    channel.noteActivity();
    expect(sent).toHaveLength(1);
    channel.linkDown(link);
    channel.handle(TICKET);
    expect(sent).toHaveLength(1);
  });
});
