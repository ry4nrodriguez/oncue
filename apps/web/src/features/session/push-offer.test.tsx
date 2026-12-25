import { pushOfferOf } from "@oncue/client";
import { type CommittedEvent, foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PushOfferCard } from "./PushOfferCard";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

/** A run that asked to push and ended, then whatever followed. */
function viewWith(
  ask: Record<string, unknown> | null,
  after: (next: () => { sessionSequence: number }) => readonly CommittedEvent[] = () => [],
  ended = true,
  sandboxUp = false,
  changes: "files" | "unmeasured" | null = null,
) {
  const at = (second: number) => `2026-09-02T10:00:${String(second).padStart(2, "0")}.000Z`;
  let sequence = 0;
  const next = () => {
    sequence += 1;
    return { sessionSequence: sequence };
  };
  const events: CommittedEvent[] = [
    makeCommittedEvent("run.queued", { occurredAt: at(1) }, next()),
    makeCommittedEvent("run.started", { occurredAt: at(2) }, next()),
  ];
  if (sandboxUp) {
    events.push(
      makeCommittedEvent("sandbox.provisioning", { occurredAt: at(2) }, next()),
      makeCommittedEvent("sandbox.attached", { occurredAt: at(2) }, next()),
    );
  }
  if (ask !== null) {
    events.push(
      makeCommittedEvent("git.push.asked", { occurredAt: at(3), payload: ask } as never, next()),
    );
  }
  if (ended) {
    events.push(
      makeCommittedEvent(
        "run.completed",
        { occurredAt: at(4), ...(changes === null ? {} : { payload: { changes } }) } as never,
        next(),
      ),
    );
  }
  return foldEvents([...events, ...after(next)]);
}

describe("PushOfferCard", () => {
  it("asks one question and nothing else, and sends the person's own push on Yes", async () => {
    const view = viewWith({ openPullRequest: true }, () => [], true, true);
    const offer = pushOfferOf(view);
    if (offer === null) {
      throw new Error("the fixture made no offer");
    }
    const onAccept = vi.fn(async () => ({ kind: "accepted" }) as never);
    render(<PushOfferCard view={view} offer={offer} existingBranch={false} onAccept={onAccept} />);

    const card = screen.getByTestId("push-offer");
    expect(card.textContent).toContain("Push this work and open a draft pull request?");
    // The box is the question and its two answers; how the checks stand is the rail's to say.
    expect(screen.queryByTestId("push-offer-checks")).toBeNull();
    expect(card.textContent).not.toContain("checks");

    fireEvent.click(screen.getByTestId("push-offer-yes"));
    await waitFor(() => expect(onAccept).toHaveBeenCalledExactlyOnceWith(true, false));
  });

  it("shrinks to one line on Not now, and stays that way for this run", () => {
    const view = viewWith({ openPullRequest: false });
    const offer = pushOfferOf(view);
    if (offer === null) {
      throw new Error("the fixture made no offer");
    }
    const onAccept = vi.fn();
    const { unmount } = render(
      <PushOfferCard view={view} offer={offer} existingBranch={false} onAccept={onAccept} />,
    );
    expect(screen.getByTestId("push-offer").textContent).toContain("Push this work to the branch?");

    fireEvent.click(screen.getByTestId("push-offer-no"));
    expect(screen.queryByTestId("push-offer")).toBeNull();
    expect(screen.getByTestId("push-offer-dismissed").textContent).toContain("Not pushed.");
    expect(onAccept).not.toHaveBeenCalled();

    // A reload of the page keeps the answer.
    unmount();
    render(<PushOfferCard view={view} offer={offer} existingBranch={false} onAccept={onAccept} />);
    expect(screen.queryByTestId("push-offer")).toBeNull();
  });

  it("says why Yes cannot push yet, with the button off", () => {
    // No sandbox is attached in this fixture, so there is nothing to push from.
    const view = viewWith({ openPullRequest: false });
    const offer = pushOfferOf(view);
    if (offer === null) {
      throw new Error("the fixture made no offer");
    }
    render(<PushOfferCard view={view} offer={offer} existingBranch={false} onAccept={vi.fn()} />);
    expect((screen.getByTestId("push-offer-yes") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("push-offer-off").textContent).toContain("sandbox has stopped");
  });
});
