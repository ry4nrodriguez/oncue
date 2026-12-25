import type { AnswerHandler, CommandOutcome } from "@oncue/client";
import { spendingPause } from "@oncue/client";
import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TimelineRow } from "@/features/session/Timeline";
import { SpendingCard, type SpendingChoice, SpendingNotice } from "./SpendingCard";

afterEach(cleanup);

const DETAIL =
  "Model spend reached about $2.04 this session, at its $2.00 limit. Modal's compute is not counted.";

const paused = foldEvents([
  makeCommittedEvent("run.started", { eventId: "evt_s_1" }, { sessionSequence: 1 }),
  makeCommittedEvent(
    "run.paused",
    {
      eventId: "evt_s_2",
      payload: { reason: "spending_limit", detail: DETAIL, checkpointId: null },
    },
    { sessionSequence: 2 },
  ),
]);

/** The card's pause, which this fold always has. */
function pauseOf(view: typeof paused) {
  const pause = spendingPause(view.run);
  if (pause === null) {
    throw new Error("the fold has no spending pause");
  }
  return pause;
}

describe("the spending card", () => {
  it("states the object's sentence and offers to continue with $1 more or stop", async () => {
    const pause = pauseOf(paused);
    const onChoose = vi.fn<AnswerHandler<SpendingChoice>>(
      (): CommandOutcome => ({ kind: "acknowledged" }),
    );
    render(<SpendingCard pause={pause} onChoose={onChoose} />);
    expect(screen.getByTestId("spending-title").textContent).toBe("Spending limit reached");
    expect(screen.getByTestId("spending-detail").textContent).toBe(DETAIL);
    expect(screen.getByTestId("spending-continue").textContent).toContain(
      "Continue with $1.00 more",
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("spending-continue"));
    });
    expect(onChoose).toHaveBeenCalledWith("continue");
  });

  it("stops the run on Stop, and says why when the object refuses", async () => {
    const onChoose = vi.fn<AnswerHandler<SpendingChoice>>(
      (): CommandOutcome => ({
        kind: "rejected",
        reason: "wrong_state",
        detail: "the spending limit did not pause this run",
      }),
    );
    render(<SpendingCard pause={pauseOf(paused)} onChoose={onChoose} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("spending-stop"));
    });
    expect(onChoose).toHaveBeenCalledWith("stop");
    expect(screen.getByTestId("spending-problem").textContent).not.toBe("");
  });

  it("offers nothing to press without a handler", () => {
    render(<SpendingCard pause={pauseOf(paused)} />);
    expect(screen.queryByTestId("spending-continue")).toBeNull();
  });

  it("names the pause on the timeline", () => {
    const item = paused.timeline.find(
      (entry) => entry.kind === "run" && entry.transition === "paused",
    );
    if (item === undefined) {
      throw new Error("the fold has no paused row");
    }
    render(<TimelineRow view={paused} item={item} />);
    expect(screen.getByTestId("row-run").textContent).toContain("Paused at the spending limit");
  });

  it("shows the warning as a quiet notice that says Modal is not counted", () => {
    render(
      <SpendingNotice text="Model spend passed $1.00 this session. The run pauses at $2.00." />,
    );
    const notice = screen.getByTestId("spending-notice");
    expect(notice.textContent).toBe(
      "Model spend passed $1.00 this session. The run pauses at $2.00.",
    );
    expect(notice.getAttribute("title")).toContain("Modal");
  });
});
