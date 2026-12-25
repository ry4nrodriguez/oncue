import { describe, expect, it } from "vitest";
import { isEventType } from "./catalog";
import { isCommandType } from "./commands";
import { KEEPALIVE_REPLY, KEEPALIVE_REQUEST } from "./keepalive";
import { PREVIEW_FRAME_PREFIX } from "./preview";
import { TERMINAL_FRAME_PREFIX } from "./terminal";

describe("the keepalive texts", () => {
  it("are neither an event, a command, nor a relayed frame", () => {
    for (const text of [KEEPALIVE_REQUEST, KEEPALIVE_REPLY]) {
      const type = (JSON.parse(text) as { type: string }).type;
      expect(isEventType(type)).toBe(false);
      expect(isCommandType(type)).toBe(false);
      expect(text.startsWith(TERMINAL_FRAME_PREFIX)).toBe(false);
      expect(text.startsWith(PREVIEW_FRAME_PREFIX)).toBe(false);
    }
    expect(KEEPALIVE_REQUEST).not.toBe(KEEPALIVE_REPLY);
  });
});
