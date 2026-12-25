import { MAX_QUOTES, QUOTE_BLOCK_START, type Quote } from "@oncue/client";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { quotesReducer, sendQuoted, useQuotes } from "./use-quotes";

const one: Quote = { id: "q1", text: "Run the migration first.", note: "why?" };

describe("the quotes the composer holds", () => {
  it("adds, edits, removes and clears, and stops at the most one message carries", () => {
    const { result } = renderHook(() => useQuotes());
    act(() => result.current.add("first", "a"));
    act(() => result.current.add("second", ""));
    expect(result.current.list.map((quote) => quote.text)).toEqual(["first", "second"]);
    const [first, second] = result.current.list;
    act(() => result.current.update(first?.id ?? "", "edited"));
    expect(result.current.list[0]?.note).toBe("edited");
    act(() => result.current.remove(second?.id ?? ""));
    expect(result.current.list).toHaveLength(1);
    act(() => result.current.clear());
    expect(result.current.list).toEqual([]);
    for (let index = 0; index < MAX_QUOTES + 2; index += 1) {
      act(() => result.current.add(`quote ${index}`, ""));
    }
    expect(result.current.list).toHaveLength(MAX_QUOTES);
    expect(result.current.full).toBe(true);
  });

  it("lets go only of what a send carried", () => {
    const later: Quote = { id: "q2", text: "later", note: "" };
    expect(quotesReducer([one, later], { type: "sent", ids: ["q1"] })).toEqual([later]);
    expect(quotesReducer([one], { type: "add", quote: one })).toEqual([one]);
  });
});

describe("sending with quotes", () => {
  it("sends the text as it is with none", async () => {
    const send = vi.fn(() => true as const);
    const sent = vi.fn();
    await sendQuoted({
      quotes: { current: () => [], sent },
      text: "hi",
      maxChars: 100,
      send,
      onTooLong: vi.fn(),
    });
    expect(send).toHaveBeenCalledWith("hi");
    expect(sent).not.toHaveBeenCalled();
  });

  it("adds the block, and lets the quotes go once the message was accepted", async () => {
    const sent = vi.fn();
    const send = vi.fn(async (_text: string) => true as const);
    await sendQuoted({
      quotes: { current: () => [one], sent },
      text: "A question.",
      maxChars: 10_000,
      send,
      onTooLong: vi.fn(),
    });
    expect(send.mock.calls[0]?.[0]).toContain(QUOTE_BLOCK_START);
    expect(send.mock.calls[0]?.[0]).toContain('1. "Run the migration first.": why?');
    expect(sent).toHaveBeenCalledWith(["q1"]);
  });

  it("keeps them for the next try when the send is refused, unanswered or too long", async () => {
    const sent = vi.fn();
    const onTooLong = vi.fn();
    for (const answer of [false, "unanswered"] as const) {
      await sendQuoted({
        quotes: { current: () => [one], sent },
        text: "x",
        maxChars: 10_000,
        send: () => answer,
        onTooLong,
      });
    }
    const send = vi.fn(() => true as const);
    expect(
      await sendQuoted({
        quotes: { current: () => [one], sent },
        text: "x",
        maxChars: 20,
        send,
        onTooLong,
      }),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(onTooLong).toHaveBeenCalledTimes(1);
    expect(sent).not.toHaveBeenCalled();
  });
});
