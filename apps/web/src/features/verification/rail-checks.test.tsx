import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChecksBeforePushSwitch, RailChecksState } from "./RailChecks";

afterEach(() => {
  cleanup();
});

function view(beforePublish: boolean | null) {
  return foldEvents([
    makeCommittedEvent("run.queued", { payload: { trigger: "checks_requested" } } as never, {
      sessionSequence: 1,
    }),
    makeCommittedEvent("run.verified", {}, { sessionSequence: 2 }),
    ...(beforePublish === null
      ? []
      : [
          makeCommittedEvent(
            "verification.settings_updated",
            { payload: { beforePublish, decidedBy: "user_1", commandId: "cmd_1" } } as never,
            { sessionSequence: 3 },
          ),
        ]),
  ]);
}

describe("the rail's checks (record 14)", () => {
  it("says how OnCue's checks stand and that checks before pushing are off by default", () => {
    render(
      <>
        <RailChecksState view={view(null)} />
        <ChecksBeforePushSwitch view={view(null)} />
      </>,
    );
    expect(screen.getByTestId("rail-checks-state").textContent).toBe("Passed on the latest change");
    const toggle = screen.getByRole<HTMLInputElement>("switch", {
      name: "Require passing checks before a push",
    });
    expect(toggle).toBe(screen.getByTestId("rail-checks-before-publish"));
    expect(toggle.checked).toBe(false);
    // Read-only where no command can be sent.
    expect(toggle.disabled).toBe(true);
  });

  it("sends the opposite of the stored choice, and says why when it is refused", async () => {
    const onSet = vi.fn(
      async () => ({ kind: "rejected", reason: "wrong_state", detail: "x" }) as never,
    );
    render(<ChecksBeforePushSwitch view={view(true)} onSetChecksBeforePublish={onSet} />);
    const toggle = screen.getByTestId("rail-checks-before-publish") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(onSet).toHaveBeenCalledWith(false));
    await vi.waitFor(() => expect(screen.getByTestId("rail-checks-problem")).toBeTruthy());
  });
});
