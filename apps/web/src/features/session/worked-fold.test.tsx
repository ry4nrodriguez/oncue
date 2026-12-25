import { foldTurns, formatWholeElapsed, groupTimeline, type WorkUnit } from "@oncue/client";
import { applyLiveEvent, foldEvents, type RunId, type SessionView } from "@oncue/protocol";
import { makeCommittedEvent, makeEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Timeline } from "./Timeline";
import { currentStep, workedMs } from "./WorkedFold";

afterEach(cleanup);

// `Timeline` composes use-stick-to-bottom, which needs ResizeObserver; jsdom has none.
beforeAll(() => {
  if (!("ResizeObserver" in globalThis)) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds)).toISOString();

/** A second message from the person, as the run it queues. */
function secondMessage(sequence: number, seconds: number) {
  return makeCommittedEvent(
    "run.queued",
    {
      runId: "run_2" as RunId,
      eventId: "evt_q2" as never,
      occurredAt: at(seconds) as never,
      payload: {
        commandId: "cmd_2" as never,
        instruction: { messageId: "msg_user_2" as never, text: "are you there?", attachments: [] },
        continuesRunId: "run_1" as RunId,
      },
    },
    { sessionSequence: sequence },
  );
}

function works(view: SessionView): readonly WorkUnit[] {
  return foldTurns(view, groupTimeline(view, view.timeline)).filter(
    (unit): unit is WorkUnit => unit.kind === "work",
  );
}

/** One run that started a sandbox, ran a command, answered, and ended; then a second message on the same sandbox. */
function twoTurns() {
  return foldEvents([
    makeCommittedEvent("run.queued", { occurredAt: at(0) as never }, { sessionSequence: 1 }),
    makeCommittedEvent(
      "sandbox.provisioning",
      { occurredAt: at(1) as never, payload: { provider: "modal" } },
      { sessionSequence: 2 },
    ),
    makeCommittedEvent("runtime.connected", { occurredAt: at(4) as never }, { sessionSequence: 3 }),
    makeCommittedEvent("runtime.ready", { occurredAt: at(5) as never }, { sessionSequence: 4 }),
    makeCommittedEvent("run.started", { occurredAt: at(5) as never }, { sessionSequence: 5 }),
    makeCommittedEvent("tool.requested", {}, { sessionSequence: 6 }),
    makeCommittedEvent("tool.started", {}, { sessionSequence: 7 }),
    makeCommittedEvent("tool.completed", {}, { sessionSequence: 8 }),
    makeCommittedEvent(
      "message.started",
      { payload: { messageId: "msg_a" } },
      { sessionSequence: 9 },
    ),
    makeCommittedEvent(
      "message.completed",
      { payload: { messageId: "msg_a", parts: [{ type: "text", text: "All done." }] } },
      { sessionSequence: 10 },
    ),
    makeCommittedEvent("run.completed", { occurredAt: at(48) as never }, { sessionSequence: 11 }),
    secondMessage(12, 100),
    makeCommittedEvent(
      "runtime.disconnected",
      {
        occurredAt: at(101) as never,
        payload: { reason: "connection_lost", expectReconnect: true, detail: "socket closed" },
      },
      { sessionSequence: 13 },
    ),
    makeCommittedEvent(
      "runtime.connected",
      { occurredAt: at(102) as never },
      { sessionSequence: 14 },
    ),
    makeCommittedEvent(
      "runtime.disconnected",
      {
        occurredAt: at(103) as never,
        payload: { reason: "connection_lost", expectReconnect: true, detail: "socket closed" },
      },
      { sessionSequence: 15 },
    ),
    makeCommittedEvent(
      "runtime.connected",
      { occurredAt: at(104) as never },
      { sessionSequence: 16 },
    ),
  ]);
}

describe("a turn's fold", () => {
  it("files each sandbox step under the message it happened after", () => {
    const view = twoTurns();
    const [first, second] = works(view);
    expect(first?.sandbox.flatMap((part) => part.steps.map((step) => step.step))).toEqual([
      "provisioning",
      "connected",
      "ready",
    ]);
    // The same sandbox, later: its newer steps belong to the second message.
    expect(second?.sandbox.flatMap((part) => part.steps.map((step) => step.step))).toEqual([
      "reconnecting",
      "connected",
      "reconnecting",
      "connected",
    ]);
    expect(first?.sandbox[0]?.latest).toBe(false);
    expect(second?.sandbox[0]?.latest).toBe(true);

    render(<Timeline view={view} sessionId="sess_1" />);
    // No sandbox row stands on the timeline: each is inside its turn's fold.
    const rows = screen.getAllByTestId("row-sandbox");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.closest("[data-testid='row-worked']")).not.toBeNull();
    }
  });

  it("says how long a finished turn took, from the message to the run's end", () => {
    const view = twoTurns();
    const [first] = works(view);
    expect(first).toBeDefined();
    if (first === undefined) {
      return;
    }
    expect(workedMs(view, first, Date.parse(at(500)))).toBe(48_000);

    render(<Timeline view={view} sessionId="sess_1" />);
    const folds = screen.getAllByTestId("row-worked");
    expect(within(folds[0] as HTMLElement).getByTestId("worked-label").textContent).toBe(
      "Worked for 48s",
    );
    expect(within(folds[0] as HTMLElement).queryByTestId("worked-current")).toBeNull();
  });

  it("points its trigger at the rows it opens, closed and open", () => {
    render(<Timeline view={twoTurns()} sessionId="sess_1" />);
    for (const trigger of screen.getAllByTestId("worked-trigger")) {
      for (const state of ["closed", "open"]) {
        const controls = trigger.getAttribute("aria-controls");
        expect(controls, state).not.toBeNull();
        const rows = document.getElementById(controls ?? "");
        expect(rows?.getAttribute("data-testid"), state).toBe("worked-rows");
        expect(rows?.closest("[data-testid='row-worked']")).toBe(
          trigger.closest("[data-testid='row-worked']"),
        );
        if (state === "closed") {
          fireEvent.click(trigger);
        }
      }
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    }
  });

  it("lists a sandbox's essential steps, and the rest behind one control", () => {
    render(<Timeline view={twoTurns()} sessionId="sess_1" />);
    for (const fold of screen.getAllByTestId("worked-trigger")) {
      fireEvent.click(fold);
    }
    const [first, second] = screen.getAllByTestId("row-sandbox");
    const steps = (row: HTMLElement | undefined) =>
      [...(row?.querySelectorAll("[data-testid='action-steps'] li") ?? [])].map(
        (line) => line.textContent ?? "",
      );
    // Opening a sandbox row shows its panel.
    fireEvent.click(within(first as HTMLElement).getAllByRole("button")[0] as HTMLElement);
    fireEvent.click(within(second as HTMLElement).getAllByRole("button")[0] as HTMLElement);

    // Named for where the sandbox stood, not for a connection that dropped and came back.
    expect(first?.querySelector("button")?.textContent).toBe("Sandbox ready in 4s");
    // With only dropped connections in the turn, it says how they ended.
    expect(second?.querySelector("button")?.textContent).toBe("Connected to opencode 1.0.0");
    // Started and ready; the bridge's connection is a detail.
    expect(steps(first)).toHaveLength(2);
    expect(steps(first)[0]).toContain("Starting a sandbox");
    expect(steps(first)[1]).toContain("is ready");
    // Two lost connections, each followed by a reconnect, read as one line.
    expect(steps(second)).toHaveLength(1);
    expect(steps(second)[0]).toContain("2 times, reconnecting each time");
    // No mark on a step's line: the row's own mark says whose steps these are.
    expect(first?.querySelector("[data-testid='action-steps'] svg")).toBeNull();

    fireEvent.click(within(first as HTMLElement).getByTestId("sandbox-steps-toggle"));
    expect(steps(first)).toHaveLength(3);
    expect(within(first as HTMLElement).getByTestId("sandbox-steps-toggle").textContent).toBe(
      "Show fewer steps",
    );
  });

  it("stands the last thing the agent said under the fold when the run ended on a command", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent(
        "message.started",
        { payload: { messageId: "msg_a" } },
        { sessionSequence: 3 },
      ),
      makeCommittedEvent(
        "message.completed",
        { payload: { messageId: "msg_a", parts: [{ type: "text", text: "First I will look." }] } },
        { sessionSequence: 4 },
      ),
      makeCommittedEvent(
        "tool.requested",
        { payload: { toolCallId: "tc_1" } },
        { sessionSequence: 5 },
      ),
      makeCommittedEvent(
        "tool.completed",
        { payload: { toolCallId: "tc_1" } },
        { sessionSequence: 6 },
      ),
      makeCommittedEvent(
        "message.started",
        { payload: { messageId: "msg_b" } },
        { sessionSequence: 7 },
      ),
      makeCommittedEvent(
        "message.completed",
        {
          payload: { messageId: "msg_b", parts: [{ type: "text", text: "Here is the summary." }] },
        },
        { sessionSequence: 8 },
      ),
      makeCommittedEvent(
        "tool.requested",
        { payload: { toolCallId: "tc_2" } },
        { sessionSequence: 9 },
      ),
      makeCommittedEvent(
        "tool.completed",
        { payload: { toolCallId: "tc_2" } },
        { sessionSequence: 10 },
      ),
      makeCommittedEvent("run.completed", {}, { sessionSequence: 11 }),
    ]);
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<Timeline view={view} sessionId="sess_1" />);

    const fold = screen.getByTestId("row-worked");
    const said = screen.getAllByTestId("row-message-assistant");
    const inFold = (row: HTMLElement) => fold.contains(row);
    expect(said.map((row) => [row.textContent, inFold(row)])).toEqual([
      ["First I will look.", true],
      ["Here is the summary.", false],
    ]);
    // The copy control copies the reply the reader sees, not what was said along the way.
    fireEvent.click(screen.getByTestId("copy-response"));
    expect(writeText).toHaveBeenCalledWith("Here is the summary.");
    vi.unstubAllGlobals();
  });

  it("draws no dropdown for a turn that only answers: a plain line until the first words, then nothing", () => {
    const asked = [
      makeCommittedEvent("run.queued", { occurredAt: at(0) as never }, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", { occurredAt: at(1) as never }, { sessionSequence: 2 }),
    ];
    const writing = [...asked, makeCommittedEvent("message.started", {}, { sessionSequence: 3 })];
    const answered = [
      ...writing,
      makeCommittedEvent(
        "message.completed",
        { payload: { parts: [{ type: "text", text: "Yes, I'm here." }] } },
        { sessionSequence: 4 },
      ),
      makeCommittedEvent("run.completed", { occurredAt: at(4) as never }, { sessionSequence: 5 }),
    ];

    // Waiting for the first words: one plain line, in motion, with nothing to open.
    const { rerender } = render(<Timeline view={foldEvents(asked)} sessionId="sess_1" />);
    expect(screen.getByTestId("worked-label").textContent).toMatch(/^Working for \d+[smh]/);
    expect(screen.getByTestId("worked-current").textContent).toContain("Thinking");
    expect(screen.queryByTestId("worked-trigger")).toBeNull();

    // The words are the sign of life once they arrive.
    const streaming = applyLiveEvent(
      foldEvents(writing),
      makeEvent("message.delta", { payload: { part: { type: "text", text: "Yes" } } }),
    );
    rerender(<Timeline view={streaming} sessionId="sess_1" />);
    expect(screen.getByTestId("row-message-assistant").textContent).toContain("Yes");
    expect(screen.queryByTestId("worked-line")).toBeNull();

    // Over, with nothing done: no "Worked for" at all, and no row for the run starting.
    rerender(<Timeline view={foldEvents(answered)} sessionId="sess_1" />);
    expect(screen.queryByTestId("row-worked")).toBeNull();
    expect(screen.queryByText("Run started")).toBeNull();
    expect(screen.getByTestId("row-message-assistant").textContent).toContain("Yes, I'm here.");
  });

  it("counts in whole seconds, minutes and hours, never tenths", () => {
    expect(formatWholeElapsed(9_100)).toBe("9s");
    expect(formatWholeElapsed(999)).toBe("0s");
    expect(formatWholeElapsed(63_900)).toBe("1m 3s");
    expect(formatWholeElapsed(7_500_000)).toBe("2h 5m");
  });

  it("names the step in hand: the sandbox on its way up, then writing, else thinking", () => {
    const starting = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "sandbox.provisioning",
        { payload: { provider: "modal" } },
        { sessionSequence: 2 },
      ),
    ]);
    const [fold] = works(starting);
    expect(fold?.live).toBe(true);
    expect(fold === undefined ? "" : currentStep(starting, fold)).toBe("Starting a sandbox");

    const ready = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "sandbox.attached",
        { payload: { provider: "modal" } },
        { sessionSequence: 2 },
      ),
      makeCommittedEvent("runtime.connected", {}, { sessionSequence: 3 }),
      makeCommittedEvent("runtime.ready", {}, { sessionSequence: 4 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 5 }),
    ]);
    const [thinking] = works(ready);
    expect(thinking === undefined ? "" : currentStep(ready, thinking)).toBe("Thinking");
    expect(thinking === undefined ? "" : currentStep(ready, { ...thinking, answering: true })).toBe(
      "Writing",
    );
  });
});
