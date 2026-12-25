import { BLOCK_START, DEFAULT_ANNOTATION_MESSAGE } from "@oncue/client";
import { annotation } from "@oncue/client/testing";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  annotationsReducer,
  INITIAL_ANNOTATIONS,
  sendAnnotated,
  useAnnotations,
} from "./use-annotations";

describe("annotationsReducer", () => {
  it("adds, edits, removes and clears, and ignores what it does not hold", () => {
    let state = annotationsReducer(INITIAL_ANNOTATIONS, { type: "add", annotation: annotation() });
    state = annotationsReducer(state, { type: "add", annotation: annotation({ id: "a2" }) });
    expect(state.list.map((one) => one.id)).toEqual(["a1", "a2"]);
    // A repeated report adds nothing.
    expect(annotationsReducer(state, { type: "add", annotation: annotation() })).toBe(state);
    state = annotationsReducer(state, { type: "update", id: "a2", note: "changed" });
    expect(state.list[1]?.note).toBe("changed");
    expect(state.list[0]?.note).toBe("make this bold");
    expect(annotationsReducer(state, { type: "update", id: "nope", note: "x" })).toBe(state);
    expect(annotationsReducer(state, { type: "remove", id: "nope" })).toBe(state);
    state = annotationsReducer(state, { type: "remove", id: "a1" });
    expect(state.list.map((one) => one.id)).toEqual(["a2"]);
    state = annotationsReducer(state, { type: "clear" });
    expect(state.list).toEqual([]);
    expect(annotationsReducer(state, { type: "clear" })).toBe(state);
  });

  it("holds at most twenty", () => {
    let state = INITIAL_ANNOTATIONS;
    for (let index = 0; index < 25; index += 1) {
      state = annotationsReducer(state, {
        type: "add",
        annotation: annotation({ id: `a${index}` }),
      });
    }
    expect(state.list).toHaveLength(20);
  });

  it("turns the mode on and off, and an edit ask turns it on", () => {
    let state = annotationsReducer(INITIAL_ANNOTATIONS, { type: "mode", on: true });
    expect(state.mode).toBe(true);
    expect(annotationsReducer(state, { type: "mode", on: true })).toBe(state);
    state = annotationsReducer(state, { type: "mode", on: false });
    state = annotationsReducer(state, { type: "edit", id: "a1" });
    expect(state).toMatchObject({ mode: true, edit: { id: "a1", seq: 1 } });
    state = annotationsReducer(state, { type: "edit", id: "a1" });
    expect(state.edit).toEqual({ id: "a1", seq: 2 });
  });

  it("lets go only of what was sent", () => {
    let state = annotationsReducer(INITIAL_ANNOTATIONS, { type: "add", annotation: annotation() });
    state = annotationsReducer(state, { type: "add", annotation: annotation({ id: "late" }) });
    state = annotationsReducer(state, { type: "sent", ids: ["a1"] });
    expect(state.list.map((one) => one.id)).toEqual(["late"]);
  });
});

describe("sending with annotations", () => {
  function held(list = [annotation(), annotation({ id: "a2", note: "second" })]) {
    return { current: () => list, sent: vi.fn() };
  }

  it("sends the text alone when there are none", async () => {
    const send = vi.fn((_text: string) => true);
    const annotations = held([]);
    expect(
      await sendAnnotated({ annotations, text: "hi", maxChars: 100, send, onTooLong: vi.fn() }),
    ).toBe(true);
    expect(send).toHaveBeenCalledWith("hi");
    expect(annotations.sent).not.toHaveBeenCalled();
  });

  it("appends the block and lets the annotations go once the message is accepted", async () => {
    const send = vi.fn(async (_text: string) => true as const);
    const annotations = held();
    await sendAnnotated({ annotations, text: "Tidy", maxChars: 10_000, send, onTooLong: vi.fn() });
    const text = send.mock.calls[0]?.[0] as string;
    expect(text.startsWith(`Tidy\n\n${BLOCK_START}`)).toBe(true);
    expect(annotations.sent).toHaveBeenCalledWith(["a1", "a2"]);
  });

  it("sends a default sentence when the box is empty", async () => {
    const send = vi.fn((_text: string) => true);
    await sendAnnotated({
      annotations: held(),
      text: "",
      maxChars: 10_000,
      send,
      onTooLong: vi.fn(),
    });
    expect(String(send.mock.calls[0]?.[0]).startsWith(DEFAULT_ANNOTATION_MESSAGE)).toBe(true);
  });

  it("keeps them when the send is refused or unanswered", async () => {
    for (const answer of [false, "unanswered"] as const) {
      const annotations = held();
      const result = await sendAnnotated({
        annotations,
        text: "x",
        maxChars: 10_000,
        send: () => answer,
        onTooLong: vi.fn(),
      });
      expect(result).toBe(answer);
      expect(annotations.sent).not.toHaveBeenCalled();
    }
  });

  it("sends nothing, and says so, when the whole would be too long", async () => {
    const send = vi.fn((_text: string) => true);
    const onTooLong = vi.fn();
    const annotations = held();
    expect(await sendAnnotated({ annotations, text: "x", maxChars: 50, send, onTooLong })).toBe(
      false,
    );
    expect(send).not.toHaveBeenCalled();
    expect(onTooLong).toHaveBeenCalledTimes(1);
    expect(annotations.sent).not.toHaveBeenCalled();
  });
});

describe("useAnnotations", () => {
  it("holds the session screen's annotations through add, edit, delete, clear and send", async () => {
    const { result } = renderHook(() => useAnnotations());
    act(() => {
      result.current.setMode(true);
      result.current.add(annotation());
      result.current.add(annotation({ id: "a2" }));
      result.current.update("a2", "edited");
    });
    expect(result.current.mode).toBe(true);
    expect(result.current.list.map((one) => one.note)).toEqual(["make this bold", "edited"]);
    expect(result.current.current()).toBe(result.current.list);
    act(() => result.current.requestEdit("a1"));
    expect(result.current.edit).toEqual({ id: "a1", seq: 1 });
    act(() => result.current.remove("a1"));
    expect(result.current.list.map((one) => one.id)).toEqual(["a2"]);

    // A failed send keeps them; an accepted one clears them.
    await act(async () => {
      await sendAnnotated({
        annotations: result.current,
        text: "x",
        maxChars: 10_000,
        send: () => false,
        onTooLong: vi.fn(),
      });
    });
    expect(result.current.list).toHaveLength(1);
    await act(async () => {
      await sendAnnotated({
        annotations: result.current,
        text: "x",
        maxChars: 10_000,
        send: () => true,
        onTooLong: vi.fn(),
      });
    });
    expect(result.current.list).toEqual([]);

    act(() => {
      result.current.add(annotation({ id: "a3" }));
      result.current.clear();
    });
    expect(result.current.list).toEqual([]);
  });
});
