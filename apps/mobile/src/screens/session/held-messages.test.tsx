/**
 * The waiting messages above the composer: the list in its order, Edit in
 * place, Remove, Send now, and what the person is told when an action did
 * not happen. The route itself is tested in `api/actions.test.ts`.
 */
import { describe, expect, it, jest } from "@jest/globals";
import type { HeldMessageView } from "@oncue/protocol";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { HeldMessages, type QueueActionCall } from "./HeldMessages";

const held = (messageId: string): HeldMessageView =>
  ({
    messageId,
    text: `Words of ${messageId}`,
    attachments: [],
    heldAt: "2026-12-03T00:00:00.000Z",
  }) as unknown as HeldMessageView;

function done(): jest.Mock<QueueActionCall> {
  return jest.fn<QueueActionCall>().mockResolvedValue({ kind: "done" });
}

describe("HeldMessages", () => {
  it("shows nothing when nothing waits", async () => {
    await render(<HeldMessages messages={[]} act={done()} />);
    expect(screen.queryByTestId("held-messages")).toBeNull();
  });

  it("lists the messages oldest first, with a count", async () => {
    await render(<HeldMessages messages={[held("m1"), held("m2")]} act={done()} />);
    expect(screen.getByText("2 messages wait for the next run")).toBeTruthy();
    expect(
      screen.getAllByTestId("held-message-text").map((node) => node.props.children[0]),
    ).toEqual(["Words of m1", "Words of m2"]);
  });

  it("removes and sends now, naming the message", async () => {
    const act = done();
    await render(<HeldMessages messages={[held("m1"), held("m2")]} act={act} />);
    const rows = screen.getAllByTestId("held-message");
    await fireEvent.press(within(rows[1] as never).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(act).toHaveBeenCalledWith("m2", "remove", undefined));
    await fireEvent.press(within(rows[0] as never).getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(act).toHaveBeenCalledWith("m1", "send_now", undefined));
  });

  it("edits in place, keeps Save off for blank words, and closes once saved", async () => {
    const act = done();
    await render(<HeldMessages messages={[held("m1")]} act={act} />);
    await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByLabelText("Edit the waiting message");
    expect(editor.props.value).toBe("Words of m1");
    await fireEvent.changeText(editor, "  ");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    expect(act).not.toHaveBeenCalled();
    await fireEvent.changeText(editor, "Better words");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(act).toHaveBeenCalledWith("m1", "edit", "Better words"));
    await waitFor(() => expect(screen.queryByLabelText("Edit the waiting message")).toBeNull());
  });

  it("cancels an edit without calling the route", async () => {
    const act = done();
    await render(<HeldMessages messages={[held("m1")]} act={act} />);
    await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Edit the waiting message")).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });

  it("says why an action was refused", async () => {
    const act = jest
      .fn<QueueActionCall>()
      .mockResolvedValue({ kind: "refused", reason: "run_starting" });
    await render(<HeldMessages messages={[held("m1")]} act={act} />);
    await fireEvent.press(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/still starting/)).toBeTruthy());
  });

  it("says Send now answers an open question, and offers only Remove when archived", async () => {
    const { rerender } = await render(
      <HeldMessages messages={[held("m1")]} act={done()} questionOpen />,
    );
    expect(screen.getByTestId("held-question-note")).toBeTruthy();
    await rerender(<HeldMessages messages={[held("m1")]} act={done()} questionOpen archived />);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.queryByTestId("held-question-note")).toBeNull();
  });
});
