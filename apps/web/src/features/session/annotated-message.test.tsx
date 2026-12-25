import { BLOCK_START, QUOTE_BLOCK_START, withAnnotations, withQuotes } from "@oncue/client";
import { annotation } from "@oncue/client/testing";
import type { MessageView } from "@oncue/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MessageRow } from "./Timeline";

afterEach(cleanup);

/** A sent message as the view holds it: only the fields the row reads. */
function userMessage(text: string): MessageView {
  return {
    role: "user",
    streaming: false,
    parts: [{ type: "text", text }],
  } as unknown as MessageView;
}

describe("a sent message with preview annotations", () => {
  it("shows the person's words and a chip, not the block", () => {
    const text = withAnnotations("Tidy the nav.", [
      annotation(),
      annotation({ id: "a2", tag: "div", note: "remove this" }),
    ]);
    render(<MessageRow message={userMessage(text)} />);
    const row = screen.getByTestId("row-message-user");
    expect(row.textContent).toContain("Tidy the nav.");
    expect(row.textContent).not.toContain(BLOCK_START);
    expect(row.textContent).not.toContain("nth-child");
    expect(screen.getByTestId("message-annotations-label").textContent).toContain("2 annotations");
    // The chip sits above the words, on the bubble's side, with its card under that edge.
    const chip = screen.getByTestId("message-annotations");
    const words = screen.getByText("Tidy the nav.");
    expect(chip.compareDocumentPosition(words) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(chip.dataset.align).toBe("end");
    expect(chip.className).toContain("self-end");
    fireEvent.mouseEnter(chip);
    expect(screen.getByTestId("message-annotations-card").parentElement?.className).toContain(
      "right-0",
    );
    const items = screen.getAllByTestId("message-annotations-item");
    expect(items.map((item) => item.textContent)).toEqual(["1amake this bold", "2divremove this"]);
    // Read-only: nothing to edit or remove.
    expect(screen.queryByRole("button", { name: /Edit annotation|Remove/ })).toBeNull();
  });

  it("shows a message that merely mentions the block's words as it is", () => {
    const text = `Why does "${BLOCK_START}" appear in my notes?`;
    render(<MessageRow message={userMessage(text)} />);
    expect(screen.getByTestId("row-message-user").textContent).toContain(BLOCK_START);
    expect(screen.queryByTestId("message-annotations")).toBeNull();
  });
});

describe("a sent message with quotes", () => {
  it("shows the person's words and a quotes chip, beside an annotations chip", () => {
    const quoted = withQuotes("Is this right?", [
      { id: "q1", text: "Run the migration first.", note: "why first?" },
    ]);
    render(<MessageRow message={userMessage(withAnnotations(quoted, [annotation()]))} />);
    const row = screen.getByTestId("row-message-user");
    expect(row.textContent).toContain("Is this right?");
    expect(row.textContent).not.toContain(QUOTE_BLOCK_START);
    expect(row.textContent).not.toContain(BLOCK_START);
    expect(screen.getByTestId("message-quotes-label").textContent).toContain("1 quote");
    expect(screen.getByTestId("message-annotations-label").textContent).toContain("1 annotation");
    fireEvent.mouseEnter(screen.getByTestId("message-quotes"));
    expect(screen.getByTestId("message-quotes-excerpt").textContent).toBe(
      "Run the migration first.",
    );
    expect(screen.queryByRole("button", { name: /Edit quote|Remove/ })).toBeNull();
  });

  it("marks a finished reply as quotable, and not a message of the person's", () => {
    render(
      <MessageRow
        message={
          {
            role: "assistant",
            streaming: false,
            parts: [{ type: "text", text: "Done." }],
          } as unknown as MessageView
        }
      />,
    );
    expect(screen.getByTestId("row-message-assistant").hasAttribute("data-quotable")).toBe(true);
    cleanup();
    render(<MessageRow message={userMessage("Mine.")} />);
    expect(screen.getByTestId("row-message-user").hasAttribute("data-quotable")).toBe(false);
  });
});
