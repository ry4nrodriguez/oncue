import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SelectionQuote } from "./SelectionQuote";

/** jsdom lays nothing out, so a range measures as a fixed box. */
const BOX = {
  top: 300,
  bottom: 320,
  left: 100,
  width: 200,
  height: 20,
  right: 300,
  x: 100,
  y: 300,
};

beforeEach(() => {
  Range.prototype.getBoundingClientRect = () => ({ ...BOX, toJSON: () => BOX }) as DOMRect;
});
afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
});

function page(props: Partial<Parameters<typeof SelectionQuote>[0]> = {}) {
  const onAskInSideChat = vi.fn();
  const onQuote = vi.fn();
  render(
    <>
      <SelectionQuote onAskInSideChat={onAskInSideChat} onQuote={onQuote} {...props} />
      <div data-quote-scope>
        <div data-quotable data-testid="reply">
          <p>Run the migration before the deploy.</p>
        </div>
        <div data-testid="mine">My own words.</div>
      </div>
      <div data-quotable data-testid="elsewhere">
        A subagent's reply.
      </div>
    </>,
  );
  return { onAskInSideChat, onQuote };
}

/** Selects an element's text with the pointer, as a drag that ends would. */
function select(testId: string) {
  const range = document.createRange();
  range.selectNodeContents(screen.getByTestId(testId));
  act(() => {
    fireEvent.pointerDown(document.body);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  // Nothing shows while the pointer is still down.
  expect(screen.queryByTestId("selection-bar")).toBeNull();
  act(() => {
    fireEvent.pointerUp(document.body);
  });
}

describe("selecting text in a reply", () => {
  it("offers Ask in side chat and Quote above a selection in a reply", () => {
    const { onAskInSideChat } = page();
    select("reply");
    const bar = screen.getByTestId("selection-bar");
    expect(bar.style.top).toBe(`${BOX.top - 8}px`);
    fireEvent.click(screen.getByTestId("selection-ask"));
    expect(onAskInSideChat).toHaveBeenCalledWith("Run the migration before the deploy.");
    expect(screen.queryByTestId("selection-bar")).toBeNull();
    expect(document.getSelection()?.isCollapsed).toBe(true);
  });

  it("offers nothing for text outside a reply, or a reply outside the conversation", () => {
    page();
    select("mine");
    expect(screen.queryByTestId("selection-bar")).toBeNull();
    select("elsewhere");
    expect(screen.queryByTestId("selection-bar")).toBeNull();
  });

  it("grows into a card with an excerpt, and Enter adds the quote with its note", () => {
    const { onQuote } = page();
    select("reply");
    fireEvent.click(screen.getByTestId("selection-quote"));
    const card = screen.getByTestId("quote-card");
    expect(card.style.width).toBe("320px");
    expect(screen.getByTestId("quote-card-excerpt").textContent).toBe(
      "Run the migration before the deploy.",
    );
    const note = screen.getByTestId("quote-card-note");
    expect(document.activeElement).toBe(note);
    // Focus moving into the field changes the selection; the card stays.
    act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    fireEvent.change(note, { target: { value: "  why before?  " } });
    fireEvent.keyDown(note, { key: "Enter" });
    expect(onQuote).toHaveBeenCalledWith("Run the migration before the deploy.", "why before?");
    expect(screen.queryByTestId("quote-card")).toBeNull();
  });

  it("puts the card away on Escape or a click elsewhere, adding nothing", () => {
    const { onQuote } = page();
    select("reply");
    fireEvent.click(screen.getByTestId("selection-quote"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("quote-card")).toBeNull();
    select("reply");
    fireEvent.click(screen.getByTestId("selection-quote"));
    act(() => {
      fireEvent.pointerDown(screen.getByTestId("mine"));
    });
    expect(screen.queryByTestId("quote-card")).toBeNull();
    expect(onQuote).not.toHaveBeenCalled();
  });

  it("does not offer Quote once the message carries as many as it can", () => {
    page({ canQuote: false });
    select("reply");
    expect(screen.getByTestId<HTMLButtonElement>("selection-quote").disabled).toBe(true);
  });
});
