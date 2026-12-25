import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnnotationBar } from "./AnnotationBar";
import { AnnotationChip } from "./AnnotationChip";

afterEach(cleanup);

const items = [
  { key: "a1", number: 1, tag: "div", note: "make this bold" },
  { key: "a2", number: 2, tag: "button", note: "<script>alert(1)</script>" },
];

describe("AnnotationChip", () => {
  it("shows nothing for no annotations", () => {
    const { container } = render(<AnnotationChip items={[]} testId="chip" />);
    expect(container.innerHTML).toBe("");
  });

  it("counts, and lists each one with its tag and note on hover", async () => {
    render(<AnnotationChip items={items.slice(0, 1)} testId="chip" />);
    expect(screen.getByTestId("chip-label").textContent).toContain("1 annotation");
    expect(screen.queryByTestId("chip-card")).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId("chip"));
    const card = screen.getByTestId("chip-card");
    expect(card.textContent).toContain("div");
    expect(card.textContent).toContain("make this bold");
    fireEvent.mouseLeave(screen.getByTestId("chip"));
    await waitFor(() => expect(screen.queryByTestId("chip-card")).toBeNull());
  });

  it("keeps the card while the pointer crosses to it, and shows plain numbers", () => {
    vi.useFakeTimers();
    try {
      render(<AnnotationChip items={items} testId="chip" onEdit={vi.fn()} onRemove={vi.fn()} />);
      const chip = screen.getByTestId("chip");
      fireEvent.mouseEnter(chip);
      // The card sits inside the hovered wrapper with no gap the pointer can fall into.
      expect(chip.contains(screen.getByTestId("chip-card"))).toBe(true);
      fireEvent.mouseLeave(chip);
      expect(screen.queryByTestId("chip-card")).not.toBeNull();
      fireEvent.mouseEnter(chip);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByTestId("chip-card")).not.toBeNull();
      const number = screen.getAllByTestId("chip-item")[0]?.firstElementChild;
      expect(number?.textContent).toBe("1");
      expect(number?.className).not.toMatch(/bg-|rounded/);
      fireEvent.mouseLeave(chip);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByTestId("chip-card")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens on keyboard focus, keeps its buttons reachable, and closes on Escape or leaving", () => {
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    const onClear = vi.fn();
    render(
      <>
        <AnnotationChip
          items={items}
          testId="chip"
          onEdit={onEdit}
          onRemove={onRemove}
          onClear={onClear}
        />
        <button type="button">outside</button>
      </>,
    );
    const label = screen.getByTestId("chip-label");
    expect(label.textContent).toContain("2 annotations");
    fireEvent.focus(label);
    expect(label.getAttribute("aria-expanded")).toBe("true");
    const edit = screen.getByRole("button", { name: "Edit annotation 2" });
    // Moving focus within the chip keeps the card open.
    fireEvent.blur(label, { relatedTarget: edit });
    expect(screen.getByTestId("chip-card")).not.toBeNull();
    fireEvent.click(edit);
    expect(onEdit).toHaveBeenCalledWith("a2");
    fireEvent.click(screen.getByRole("button", { name: "Remove annotation 1" }));
    expect(onRemove).toHaveBeenCalledWith("a1");
    // The page's text is text, never markup.
    expect(screen.getByTestId("chip-card").querySelector("script")).toBeNull();
    expect(screen.getByTestId("chip-card").textContent).toContain("<script>alert(1)</script>");
    fireEvent.keyDown(edit, { key: "Escape" });
    expect(screen.queryByTestId("chip-card")).toBeNull();
    fireEvent.keyDown(label, { key: "Escape" });
    fireEvent.click(label);
    expect(screen.getByTestId("chip-card")).not.toBeNull();
    fireEvent.blur(label, { relatedTarget: screen.getByRole("button", { name: "outside" }) });
    expect(screen.queryByTestId("chip-card")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove all annotations" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("is read-only on a sent message", () => {
    render(<AnnotationChip items={items} testId="chip" side="bottom" />);
    fireEvent.mouseEnter(screen.getByTestId("chip"));
    expect(screen.getAllByTestId("chip-item")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Edit annotation/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  });
});

describe("AnnotationChip holding quotes", () => {
  const quotes = [
    { key: "q1", number: 1, excerpt: "Run the migration first.", note: "why first?" },
    { key: "q2", number: 2, excerpt: "the cache", note: "" },
  ];

  it("looks like the annotations chip without the brand colour, and shows each excerpt", () => {
    render(<AnnotationChip kind="quote" items={quotes} testId="chip" />);
    const label = screen.getByTestId("chip-label");
    expect(label.textContent).toContain("2 quotes");
    const icon = label.querySelector("svg");
    expect(icon?.getAttribute("class")).toContain("text-text");
    expect(icon?.getAttribute("class")).not.toContain("text-accent");
    fireEvent.mouseEnter(screen.getByTestId("chip"));
    expect(screen.getByRole("region", { name: "Quotes" })).not.toBeNull();
    expect(screen.getAllByTestId("chip-excerpt").map((one) => one.textContent)).toEqual([
      "Run the migration first.",
      "the cache",
    ]);
    expect(screen.getAllByTestId("chip-item")[0]?.textContent).toContain("why first?");
  });

  it("edits a note in the card, and removes one or all", () => {
    const onEditNote = vi.fn();
    const onRemove = vi.fn();
    const onClear = vi.fn();
    render(
      <AnnotationChip
        kind="quote"
        items={quotes}
        testId="chip"
        onEditNote={onEditNote}
        onRemove={onRemove}
        onClear={onClear}
      />,
    );
    fireEvent.mouseEnter(screen.getByTestId("chip"));
    fireEvent.click(screen.getByRole("button", { name: "Edit quote 1" }));
    const field = screen.getByTestId<HTMLInputElement>("chip-note-field");
    expect(field.value).toBe("why first?");
    // A note being typed keeps the card when the pointer leaves.
    fireEvent.mouseLeave(screen.getByTestId("chip"));
    fireEvent.change(field, { target: { value: " why not last? " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onEditNote).toHaveBeenCalledWith("q1", "why not last?");
    expect(screen.queryByTestId("chip-note-field")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit quote 2" }));
    fireEvent.keyDown(screen.getByTestId("chip-note-field"), { key: "Escape" });
    expect(onEditNote).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("chip-card")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove quote 2" }));
    expect(onRemove).toHaveBeenCalledWith("q2");
    fireEvent.click(screen.getByRole("button", { name: "Remove all quotes" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});

describe("AnnotationBar", () => {
  it("counts and offers remove all, send and leave", () => {
    const onClear = vi.fn();
    const onSend = vi.fn();
    const onClose = vi.fn();
    render(<AnnotationBar count={3} onClear={onClear} onSend={onSend} onClose={onClose} />);
    expect(screen.getByRole("toolbar", { name: "Annotations" }).textContent).toContain(
      "Annotating · 3",
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove all annotations" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave annotation mode" }));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
