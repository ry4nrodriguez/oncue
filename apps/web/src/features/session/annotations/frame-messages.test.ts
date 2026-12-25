import { annotation } from "@oncue/client/testing";
import { describe, expect, it, vi } from "vitest";
import {
  ANNOTATE_MARK,
  ANNOTATION_LIMITS,
  frameMessageOf,
  fromPreviewFrame,
  postToFrame,
  syncMessage,
} from "./frame-messages";

const mark = { mark: ANNOTATE_MARK };

describe("frameMessageOf", () => {
  it("reads the picker's four messages", () => {
    expect(frameMessageOf({ ...mark, type: "ready" })).toEqual({ type: "ready" });
    expect(frameMessageOf({ ...mark, type: "add", annotation: annotation() })).toEqual({
      type: "add",
      annotation: annotation(),
    });
    expect(
      frameMessageOf({ ...mark, type: "add", annotation: { ...annotation(), extra: "dropped" } }),
    ).toEqual({ type: "add", annotation: annotation() });
    expect(
      frameMessageOf({ ...mark, type: "add", annotation: annotation({ source: null }) }),
    ).toEqual({ type: "add", annotation: annotation({ source: null }) });
    expect(frameMessageOf({ ...mark, type: "update", id: "a1", note: "n" })).toEqual({
      type: "update",
      id: "a1",
      note: "n",
    });
    expect(frameMessageOf({ ...mark, type: "remove", id: "a1" })).toEqual({
      type: "remove",
      id: "a1",
    });
  });

  it("refuses anything without the mark, of another type, or out of bounds", () => {
    const long = (n: number) => "x".repeat(n + 1);
    const badAnnotations: unknown[] = [
      null,
      "a",
      { ...annotation(), rect: null },
      { ...annotation(), viewport: [] },
      annotation({ id: "" }),
      annotation({ id: "has space" }),
      annotation({ id: long(ANNOTATION_LIMITS.idChars) }),
      annotation({ note: "  " }),
      annotation({ note: long(ANNOTATION_LIMITS.noteChars) }),
      annotation({ tag: long(ANNOTATION_LIMITS.tagChars) }),
      annotation({ text: long(ANNOTATION_LIMITS.textChars) }),
      annotation({ selector: long(ANNOTATION_LIMITS.selectorChars) }),
      annotation({ path: long(ANNOTATION_LIMITS.pathChars) }),
      annotation({ source: long(ANNOTATION_LIMITS.sourceChars) }),
      { ...annotation(), source: 5 },
      { ...annotation(), tag: 5 },
      annotation({ rect: { x: Number.NaN, y: 0, width: 1, height: 1 } }),
      annotation({ rect: { x: 0, y: Number.POSITIVE_INFINITY, width: 1, height: 1 } }),
      { ...annotation(), rect: { x: 0, y: 0, width: "1", height: 1 } },
      { ...annotation(), rect: { x: 0, y: 0, width: 1 } },
      { ...annotation(), viewport: { width: 1 } },
      { ...annotation(), viewport: { height: 1 } },
      { ...annotation(), point: { x: 1 } },
      { ...annotation(), point: null },
      { ...annotation(), page: { x: 1, y: "2" } },
    ];
    for (const one of badAnnotations) {
      expect(frameMessageOf({ ...mark, type: "add", annotation: one }), JSON.stringify(one)).toBe(
        null,
      );
    }
    const bad: unknown[] = [
      null,
      "ready",
      [],
      { type: "ready" },
      { mark: "other", type: "ready" },
      { ...mark, type: "close" },
      { ...mark, type: "update", id: "a1", note: "" },
      { ...mark, type: "update", id: 1, note: "n" },
      { ...mark, type: "remove", id: "a/1" },
    ];
    for (const data of bad) {
      expect(frameMessageOf(data), JSON.stringify(data)).toBeNull();
    }
  });
});

describe("fromPreviewFrame", () => {
  const frame = { name: "frame" } as unknown as Window;
  const other = { name: "other" } as unknown as Window;
  const origin = "https://abc.modal.host";

  it("hears only this frame's window on the ticket's origin", () => {
    expect(fromPreviewFrame({ source: frame, origin }, frame, origin)).toBe(true);
    expect(fromPreviewFrame({ source: other, origin }, frame, origin)).toBe(false);
    expect(
      fromPreviewFrame({ source: frame, origin: "https://evil.modal.host" }, frame, origin),
    ).toBe(false);
    expect(fromPreviewFrame({ source: null, origin }, null, origin)).toBe(false);
    expect(fromPreviewFrame({ source: frame, origin: "null" }, frame, origin)).toBe(false);
  });
});

describe("what the page tells the frame", () => {
  it("numbers the list in order", () => {
    expect(syncMessage([annotation(), annotation({ id: "a2", note: "two" })])).toEqual({
      type: "sync",
      annotations: [
        {
          id: "a1",
          number: 1,
          note: "make this bold",
          path: "/docs/",
          selector: ".nav > a:nth-child(2)",
          point: { x: 3, y: 4 },
          page: { x: 4, y: 6 },
        },
        {
          id: "a2",
          number: 2,
          note: "two",
          path: "/docs/",
          selector: ".nav > a:nth-child(2)",
          point: { x: 3, y: 4 },
          page: { x: 4, y: 6 },
        },
      ],
    });
  });

  it("posts only to the preview's origin, and to nothing without a frame", () => {
    const postMessage = vi.fn();
    postToFrame({ postMessage } as unknown as Window, "https://abc.modal.host", {
      type: "mode",
      on: true,
    });
    expect(postMessage).toHaveBeenCalledWith(
      { mark: ANNOTATE_MARK, type: "mode", on: true },
      "https://abc.modal.host",
    );
    expect(() =>
      postToFrame(null, "https://abc.modal.host", { type: "edit", id: "a" }),
    ).not.toThrow();
  });
});
