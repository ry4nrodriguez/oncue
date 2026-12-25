import { describe, expect, it } from "vitest";
import { MAX_HELD_MESSAGES } from "./commands";
import {
  buildQueueStateFrame,
  type HeldMessageView,
  parseQueueEdit,
  parseQueueFrame,
  QUEUE_FRAME_PREFIX,
} from "./queue";

const held = (messageId: string): HeldMessageView =>
  ({
    messageId,
    text: `Words of ${messageId}`,
    attachments: [],
    heldAt: "2026-12-03T00:00:00.000Z",
  }) as unknown as HeldMessageView;

describe("the queue frame", () => {
  it("starts with its prefix and parses back to the list it was built from", () => {
    const frame = buildQueueStateFrame([held("msg_1"), held("msg_2")]);
    expect(frame.startsWith(QUEUE_FRAME_PREFIX)).toBe(true);
    expect(parseQueueFrame(frame)).toEqual({
      type: "queue.state",
      messages: [held("msg_1"), held("msg_2")],
    });
  });

  it("parses an empty list", () => {
    expect(parseQueueFrame(buildQueueStateFrame([]))).toEqual({
      type: "queue.state",
      messages: [],
    });
  });

  it.each([
    ["an event", '{"type":"run.queued"}'],
    ["broken JSON", '{"type":"queue.state",'],
    ["another queue frame", '{"type":"queue.other","messages":[]}'],
    ["a message missing its text", '{"type":"queue.state","messages":[{"messageId":"m"}]}'],
    [
      "more messages than may wait",
      buildQueueStateFrame(
        Array.from({ length: MAX_HELD_MESSAGES + 1 }, (_, index) => held(`msg_${index}`)),
      ),
    ],
  ])("refuses %s", (_what, raw) => {
    expect(parseQueueFrame(raw)).toBeNull();
  });
});

describe("an edit's body", () => {
  it("reads the new text", () => {
    expect(parseQueueEdit({ text: "New words" })).toEqual({ text: "New words" });
  });
  it.each([
    [null],
    [{}],
    [{ text: 3 }],
    [{ text: "ok", extra: true }],
    [{ text: "x".repeat(40_000) }],
  ])("refuses %j", (raw) => {
    expect(parseQueueEdit(raw)).toBeNull();
  });
});
