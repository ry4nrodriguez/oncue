import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnnotationChip } from "./annotations/AnnotationChip";
import { Composer } from "./Composer";

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const chip = (
  <AnnotationChip
    testId="composer-annotations"
    items={[{ key: "a1", number: 1, tag: "div", note: "make this bold" }]}
    onClear={() => undefined}
  />
);

describe("the composer with preview annotations", () => {
  it("shows the chip above the message", () => {
    render(<Composer sessionId="sess_1" aboveField={chip} />);
    expect(screen.getByTestId("composer-annotations-label").textContent).toContain("1 annotation");
  });

  it("sends with an empty box only when something else goes with it", async () => {
    const onSubmit = vi.fn(async (_text: string) => true as const);
    const { rerender } = render(<Composer sessionId="sess_1" onSubmit={onSubmit} />);
    const send = screen.getByLabelText<HTMLButtonElement>("Send message");
    expect(send.disabled).toBe(true);
    rerender(<Composer sessionId="sess_1" onSubmit={onSubmit} aboveField={chip} allowEmpty />);
    expect(send.disabled).toBe(false);
    // Ready to send is the theme's own contrast; the brand colour is the stop button's.
    expect(send.className).toContain("bg-text");
    expect(send.className).not.toContain("bg-accent");
    fireEvent.click(send);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toBe("");
  });

  it("lets a control outside it send what is in the box", async () => {
    const onSubmit = vi.fn(async (_text: string) => true as const);
    const submitRef: { current: (() => void) | null } = { current: null };
    const { unmount } = render(
      <Composer sessionId="sess_1" onSubmit={onSubmit} allowEmpty submitRef={submitRef} />,
    );
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Tidy the nav" } });
    await act(async () => {
      submitRef.current?.();
    });
    expect(onSubmit.mock.calls[0]?.[0]).toBe("Tidy the nav");
    await vi.waitFor(() =>
      expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(""),
    );
    unmount();
    expect(submitRef.current).toBeNull();
  });
});
