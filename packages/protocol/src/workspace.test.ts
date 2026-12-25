import { describe, expect, it } from "vitest";
import { KEEPALIVE_REPLY } from "./keepalive";
import { encodeWorkspaceFrame, parseWorkspaceFrame, type WorkspaceFrame } from "./workspace";

describe("the workspace socket's frames", () => {
  it("reads back each frame it writes", () => {
    const frames: WorkspaceFrame[] = [
      { type: "workspace.connected" },
      { type: "workspace.list_changed", pace: "now" },
      { type: "workspace.list_changed", pace: "soon" },
    ];
    for (const frame of frames) {
      expect(parseWorkspaceFrame(encodeWorkspaceFrame(frame))).toEqual(frame);
    }
  });

  it("reads a change of an unknown pace as the slower one, and drops its other fields", () => {
    expect(
      parseWorkspaceFrame('{"type":"workspace.list_changed","pace":"later","sessionId":"s"}'),
    ).toEqual({ type: "workspace.list_changed", pace: "soon" });
  });

  it("answers null for anything else", () => {
    for (const raw of [new ArrayBuffer(2), "", "{", "null", "7", "{}", KEEPALIVE_REPLY]) {
      expect(parseWorkspaceFrame(raw)).toBeNull();
    }
  });
});
