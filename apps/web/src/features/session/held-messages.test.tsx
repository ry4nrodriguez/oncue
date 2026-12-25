import type { HeldMessageView } from "@oncue/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeldMessages, type QueueActionCall } from "./HeldMessages";

const held = (messageId: string, text = `Words of ${messageId}`): HeldMessageView =>
  ({
    messageId,
    text,
    attachments: [],
    heldAt: "2026-12-03T00:00:00.000Z",
  }) as unknown as HeldMessageView;

function rowOf(messageId: string): HTMLElement {
  const row = screen
    .getAllByTestId("held-message")
    .find((element) => element.dataset.messageId === messageId);
  if (row === undefined) {
    throw new Error(`no row for ${messageId}`);
  }
  return row;
}

describe("HeldMessages", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows nothing when nothing waits", () => {
    render(<HeldMessages sessionId="s" messages={[]} act={vi.fn()} />);
    expect(screen.queryByTestId("held-messages")).toBeNull();
  });

  it("lists the waiting messages oldest first, with a count", () => {
    render(<HeldMessages sessionId="s" messages={[held("m1"), held("m2")]} act={vi.fn()} />);
    expect(screen.getByText("2 messages wait for the next run")).toBeTruthy();
    expect(screen.getAllByTestId("held-message-text").map((p) => p.textContent)).toEqual([
      "Words of m1",
      "Words of m2",
    ]);
  });

  it("removes and sends now through the route, naming the message", async () => {
    const act = vi.fn<QueueActionCall>().mockResolvedValue({ kind: "done" });
    render(<HeldMessages sessionId="s" messages={[held("m1"), held("m2")]} act={act} />);
    fireEvent.click(within(rowOf("m2")).getByLabelText("Remove"));
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith("m2", "remove", undefined));
    fireEvent.click(within(rowOf("m1")).getByLabelText("Send now"));
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith("m1", "send_now", undefined));
    expect(screen.queryByTestId("held-failure")).toBeNull();
  });

  it("edits in place, refuses blank words, and closes the editor once saved", async () => {
    const act = vi.fn<QueueActionCall>().mockResolvedValue({ kind: "done" });
    render(<HeldMessages sessionId="s" messages={[held("m1")]} act={act} />);
    fireEvent.click(screen.getByLabelText("Edit"));
    const field = screen.getByLabelText<HTMLTextAreaElement>("Edit the waiting message");
    expect(field.value).toBe("Words of m1");
    fireEvent.change(field, { target: { value: "   " } });
    expect(screen.getByText<HTMLButtonElement>("Save").disabled).toBe(true);
    fireEvent.change(field, { target: { value: "Better words" } });
    fireEvent.click(screen.getByText("Save"));
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith("m1", "edit", "Better words"));
    await vi.waitFor(() => expect(screen.queryByLabelText("Edit the waiting message")).toBeNull());
  });

  it("keeps the editor open and says why when an edit is refused", async () => {
    const act = vi.fn<QueueActionCall>().mockResolvedValue({ kind: "refused", reason: "released" });
    render(<HeldMessages sessionId="s" messages={[held("m1")]} act={act} />);
    fireEvent.click(screen.getByLabelText("Edit"));
    fireEvent.change(screen.getByLabelText("Edit the waiting message"), {
      target: { value: "Too late" },
    });
    fireEvent.click(screen.getByText("Save"));
    await vi.waitFor(() =>
      expect(screen.getByTestId("held-failure").textContent).toMatch(/already started a run/),
    );
    expect(screen.getByLabelText("Edit the waiting message")).toBeTruthy();
  });

  it("cancels an edit without calling the route", () => {
    const act = vi.fn<QueueActionCall>();
    render(<HeldMessages sessionId="s" messages={[held("m1")]} act={act} />);
    fireEvent.click(screen.getByLabelText("Edit"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.queryByLabelText("Edit the waiting message")).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });

  it("says Send now answers an open question", () => {
    render(<HeldMessages sessionId="s" messages={[held("m1")]} questionOpen act={vi.fn()} />);
    expect(screen.getByTestId("held-question-note").textContent).toMatch(/open question/);
    expect(screen.getByLabelText("Send now").getAttribute("title")).toMatch(/open question/);
  });

  it("offers only Remove on an archived session", () => {
    render(
      <HeldMessages sessionId="s" messages={[held("m1")]} archived questionOpen act={vi.fn()} />,
    );
    expect(screen.queryByLabelText("Edit")).toBeNull();
    expect(screen.queryByLabelText("Send now")).toBeNull();
    expect(screen.getByLabelText("Remove")).toBeTruthy();
    expect(screen.queryByTestId("held-question-note")).toBeNull();
  });

  it("says when the control plane cannot be reached", async () => {
    const act = vi.fn<QueueActionCall>().mockResolvedValue({ kind: "unreachable" });
    render(<HeldMessages sessionId="s" messages={[held("m1")]} act={act} />);
    fireEvent.click(screen.getByLabelText("Remove"));
    await vi.waitFor(() =>
      expect(screen.getByTestId("held-failure").textContent).toMatch(/could not be reached/),
    );
  });
});
