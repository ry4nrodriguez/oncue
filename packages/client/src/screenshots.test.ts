import { type CommittedEvent, foldEvents } from "@oncue/protocol";
import { makeCommittedEvent, screenshotEvents } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  artifactImagePath,
  captionText,
  isPicture,
  pictureCaption,
  pictureCaptions,
  UNCAPTIONED_PICTURE,
} from "./screenshots";

function viewOf(...events: readonly CommittedEvent[]) {
  return foldEvents([makeCommittedEvent("run.started", {}, { sessionSequence: 1 }), ...events]);
}

describe("a picture from the agent's browser", () => {
  it("is a stored JPEG screenshot and nothing else", () => {
    const view = viewOf(...screenshotEvents(2));
    expect(isPicture(view.artifacts.get("shot_1" as never))).toBe(true);
    expect(isPicture(undefined)).toBe(false);
    const stored = view.artifacts.get("shot_1" as never);
    if (stored === undefined) {
      throw new Error("no artifact");
    }
    expect(isPicture({ ...stored, state: "uploading" })).toBe(false);
    expect(isPicture({ ...stored, kind: "file" })).toBe(false);
    expect(isPicture({ ...stored, contentType: "image/svg+xml" })).toBe(false);
  });

  it("is captioned by the call whose answer names it, under any harness's prefix", () => {
    const view = viewOf(
      ...screenshotEvents(2),
      ...screenshotEvents(6, {
        artifactId: "shot_2",
        runtimeName: "mcp__oncue__browser_screenshot",
        caption: "  Cart\nafter  checkout  ",
      }),
      ...screenshotEvents(10, { artifactId: "shot_3", runtimeName: "browser_screenshot" }),
    );
    expect(pictureCaptions(view)).toEqual(
      new Map([
        ["shot_1", "Login form after a wrong password"],
        ["shot_2", "Cart after checkout"],
        ["shot_3", "Login form after a wrong password"],
      ]),
    );
    expect(pictureCaption(view, "shot_2")).toBe("Cart after checkout");
    expect(pictureCaption(view, "shot_9")).toBe(UNCAPTIONED_PICTURE);
  });

  it("takes no caption from a call that is not the screenshot tool or names no stored picture", () => {
    const view = viewOf(
      // Another tool whose answer happens to start like a picture's.
      ...screenshotEvents(2, { runtimeName: "bash", caption: "spoofed" }),
      // A screenshot call naming an artifact that is not a picture.
      ...screenshotEvents(6, {
        artifactId: "shot_2",
        answer: "Screenshot saved as artifact art_1.",
      }),
      // A screenshot call whose answer names nothing.
      ...screenshotEvents(10, { artifactId: "shot_3", answer: "The picture was not saved." }),
      makeCommittedEvent("artifact.created", {}, { sessionSequence: 14 }),
    );
    expect(pictureCaptions(view)).toEqual(new Map());
  });

  it("takes no caption from a call whose answer is not inline", () => {
    const [requested, , uploading, created] = screenshotEvents(2);
    const view = viewOf(
      requested as CommittedEvent,
      makeCommittedEvent(
        "tool.completed",
        {
          payload: {
            toolCallId: "call_shot_1",
            durationMs: 1,
            exitCode: null,
            result: { kind: "none", summary: "Screenshot saved as artifact shot_1." },
          },
        },
        { sessionSequence: 3 },
      ),
      uploading as CommittedEvent,
      created as CommittedEvent,
    );
    expect(pictureCaption(view, "shot_1")).toBe(UNCAPTIONED_PICTURE);
  });

  it("shows a caption as one bounded line, and the plain word for none", () => {
    expect(captionText({ caption: "x".repeat(500) })).toHaveLength(200);
    expect(captionText({ caption: "   " })).toBe(UNCAPTIONED_PICTURE);
    expect(captionText({ caption: 7 })).toBe(UNCAPTIONED_PICTURE);
    expect(captionText({})).toBe(UNCAPTIONED_PICTURE);
    expect(captionText(null)).toBe(UNCAPTIONED_PICTURE);
    expect(captionText("caption")).toBe(UNCAPTIONED_PICTURE);
  });

  it("is fetched from the inline image route, its ids encoded", () => {
    expect(artifactImagePath("sess_1", "shot_1")).toBe(
      "/api/sessions/sess_1/artifacts/shot_1/image",
    );
    expect(artifactImagePath("a/b", "c?d")).toBe("/api/sessions/a%2Fb/artifacts/c%3Fd/image");
  });
});
