import { STATUS_LABELS } from "@oncue/client";
import { FIRST_RUN, reviewFixtureEvents, SECOND_RUN } from "@oncue/client/testing";
import {
  type CommittedEvent,
  foldEvents,
  type RunId,
  type RunOutcome,
  type TimelineItem,
} from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TimelineRow } from "@/features/session/Timeline";
import { TONE_TEXT_CLASS } from "@/features/status-tone";
import {
  ENDED_QUIETLY,
  FAILURE_STAGE_WORDS,
  OUTCOME_TONE,
  RunOutcomeRow,
  requiredEvidenceLine,
  saysNothing,
} from "./outcomes";

afterEach(cleanup);

function runItem(runId: string, transition: string): TimelineItem {
  return { sequence: 99, kind: "run", runId, transition } as unknown as TimelineItem;
}

/** A run that started and then ended with `type`, with the payload overrides given. */
function endedView(
  type: "run.failed" | "run.blocked" | "run.cancelled" | "run.completed",
  payload: Record<string, unknown> = {},
) {
  const events: CommittedEvent[] = [
    makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
    makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
    makeCommittedEvent(type, { payload } as never, { sessionSequence: 3 }) as CommittedEvent,
  ];
  return foldEvents(events);
}

describe("outcome renderers", () => {
  it("renders verified with its label, tone, and the required checks it passed", () => {
    const view = foldEvents(reviewFixtureEvents());
    render(<TimelineRow view={view} item={runItem(FIRST_RUN, "verified")} />);
    const row = screen.getByTestId("row-run");
    expect(row.getAttribute("data-outcome")).toBe("verified");
    const label = screen.getByText("Verified");
    // Plain text, and no icon: only a bad ending is coloured.
    expect(label.className).not.toContain(TONE_TEXT_CLASS.positive);
    expect(label.className).toContain("text-text");
    expect(row.querySelector("svg")).toBeNull();
    // The recommended lint check is not in the line; only required checks are.
    expect(screen.getByTestId("outcome-evidence").textContent).toBe(
      "· test passed, typecheck passed",
    );
    expect(row.textContent).not.toContain("Run verified");
  });

  it("lists the warnings for completed_with_warnings and names the skipped check", () => {
    const view = foldEvents(reviewFixtureEvents());
    render(<TimelineRow view={view} item={runItem(SECOND_RUN, "completed_with_warnings")} />);
    expect(screen.getByText("Completed with warnings").className).toContain(
      TONE_TEXT_CLASS.caution,
    );
    expect(screen.getByTestId("outcome-warnings").textContent).toContain(
      "typecheck was skipped at your request. Run it before merging.",
    );
    expect(screen.getByTestId("outcome-evidence").textContent).toBe(
      "· test passed, typecheck skipped",
    );
  });

  it("names the stage a failed run failed at", () => {
    const view = endedView("run.failed", {
      stage: "verification",
      error: { category: "check_failed", message: "test failed on a new failure" },
    });
    render(<TimelineRow view={view} item={runItem("run_1", "failed")} />);
    expect(screen.getByText("Failed").className).toContain(TONE_TEXT_CLASS.danger);
    expect(screen.getByTestId("outcome-failure-stage").textContent).toBe(
      "Failed during verification: test failed on a new failure",
    );
    expect(screen.queryByTestId("outcome-evidence")).toBeNull();
  });

  it("says what a blocked run waits on, for each kind", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: "question", question: "Which branch?" }, "Waiting on: Which branch?"],
      [{ kind: "decision", question: "Keep the API?" }, "Waiting on: Keep the API?"],
      [
        { kind: "access", resource: "the staging database" },
        "Waiting on access: the staging database",
      ],
      [
        {
          kind: "model_failure",
          failure: {
            category: "rate_limited",
            message: "Slow down.",
            retries: 2,
          },
        },
        "Waiting on the model: Slow down.",
      ],
    ];
    for (const [blockedOn, text] of cases) {
      const view = endedView("run.blocked", { blockedOn });
      render(<TimelineRow view={view} item={runItem("run_1", "blocked")} />);
      expect(screen.getByTestId("outcome-blocked-on").textContent).toBe(text);
      cleanup();
    }
  });

  it("shows nothing under the reply of a run that ended as asked and changed no file (record 14)", () => {
    const view = endedView("run.completed");
    render(<TimelineRow view={view} item={runItem("run_1", "completed")} />);
    const row = screen.getByTestId("row-run");
    // The run's end is still said, to a screen reader only.
    expect(row.className).toBe("sr-only");
    expect(row.textContent).toBe(ENDED_QUIETLY);
    expect(row.getAttribute("data-outcome")).toBe("completed");
    expect(screen.queryByText("Done")).toBeNull();
    expect(screen.queryByText(/No files changed/)).toBeNull();
    expect(screen.queryByTestId("outcome-not-checked")).toBeNull();
    expect(screen.queryByTestId("outcome-evidence")).toBeNull();
  });

  // What the agent ran in its own shell is its tool calls; only a changed file gives the row a line.
  it("counts an ending as saying nothing exactly when it changed no file", () => {
    const ending = (part: object) =>
      ({ outcome: "completed", summary: {}, ...part }) as unknown as Parameters<
        typeof saysNothing
      >[0];
    expect(saysNothing(ending({}))).toBe(true);
    expect(saysNothing(ending({ changes: "files" }))).toBe(false);
    expect(saysNothing(ending({ changes: "unmeasured" }))).toBe(false);
    expect(saysNothing(ending({ summary: { agentChecks: { calls: 1 } } }))).toBe(true);
    expect(saysNothing(ending({ changes: "files", summary: { agentChecks: { calls: 1 } } }))).toBe(
      false,
    );
  });

  it("says a run that changed files was not checked by OnCue, without a word above it", () => {
    for (const [changes, text] of [
      ["files", "Not checked by OnCue."],
      ["unmeasured", "OnCue could not measure what changed, and has not checked it."],
    ] as const) {
      const view = endedView("run.completed", { changes });
      render(<TimelineRow view={view} item={runItem("run_1", "completed")} />);
      // No "Done" above it: what OnCue did not check is the whole row.
      expect(screen.queryByText("Done")).toBeNull();
      expect(screen.getByTestId("row-run").className).not.toBe("sr-only");
      expect(screen.getByTestId("outcome-not-checked").textContent).toBe(text);
      cleanup();
    }
  });

  // A stored event can still carry the agent's own checks; the row does not read them.
  it("draws nothing about the agent's own checks on a Done row whose summary carries them", () => {
    const summary = {
      whatChanged: "Changed it.",
      why: "Asked.",
      verificationPerformed: "None.",
      limitations: [],
      nextStep: null,
      agentChecks: {
        calls: 1,
        commands: [
          { category: "test", command: "pnpm test", runs: 1, last: "failed", lastExitCode: 1 },
        ],
        notRun: [],
        harness: "OpenCode",
        exitReport: "code",
      },
    };
    const changed = endedView("run.completed", { changes: "files", summary });
    render(<TimelineRow view={changed} item={runItem("run_1", "completed")} />);
    const row = screen.getByTestId("row-run");
    expect(screen.queryByTestId("outcome-agent-checks")).toBeNull();
    expect(row.textContent).not.toContain("Run by the agent");
    expect(row.textContent).not.toContain("pnpm test");
    expect(screen.getByTestId("outcome-not-checked").textContent).toBe("Not checked by OnCue.");
    cleanup();

    // With no file changed, those checks alone do not give the row a line.
    const unchanged = endedView("run.completed", { summary });
    render(<TimelineRow view={unchanged} item={runItem("run_1", "completed")} />);
    const quiet = screen.getByTestId("row-run");
    expect(quiet.className).toBe("sr-only");
    expect(quiet.textContent).toBe(ENDED_QUIETLY);
    expect(screen.queryByTestId("outcome-agent-checks")).toBeNull();
  });

  it("renders cancelled in a neutral tone with nothing beneath", () => {
    const view = endedView("run.cancelled");
    render(<TimelineRow view={view} item={runItem("run_1", "cancelled")} />);
    expect(screen.getByText("Cancelled").className).toContain("text-text");
    expect(screen.getByTestId("row-run").textContent).toBe("Cancelled");
  });

  it("shows not finished, not running, in the evidence line for a check its cancelled run left unfinished", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent("verification.started", {}, { sessionSequence: 3 }),
      makeCommittedEvent("run.cancelled", {}, { sessionSequence: 4 }),
    ]);
    render(<TimelineRow view={view} item={runItem("run_1", "cancelled")} />);
    expect(screen.getByTestId("outcome-evidence").textContent).toBe("· unit tests not finished");
    cleanup();

    const active = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent("verification.started", {}, { sessionSequence: 3 }),
    ]);
    expect(requiredEvidenceLine(active, "run_1" as RunId)).toBe("unit tests running");
  });

  it("keeps every other run transition as it was", () => {
    render(<TimelineRow view={foldEvents([])} item={runItem("run_1", "started")} />);
    expect(screen.getByTestId("row-run").textContent).toBe("Run started");
  });

  it("has a label and a tone for all six outcomes, and words for every failure stage", () => {
    const outcomes: RunOutcome[] = [
      "verified",
      "completed_with_warnings",
      "completed",
      "blocked",
      "failed",
      "cancelled",
    ];
    for (const outcome of outcomes) {
      expect(STATUS_LABELS[outcome].length).toBeGreaterThan(0);
      expect(TONE_TEXT_CLASS[OUTCOME_TONE[outcome]]).toBeTruthy();
    }
    expect(Object.keys(FAILURE_STAGE_WORDS)).toHaveLength(6);
  });

  it("opens the Tests view on the run from its evidence line", () => {
    const view = foldEvents(reviewFixtureEvents());
    const onReview = vi.fn();
    render(<TimelineRow view={view} item={runItem(FIRST_RUN, "verified")} onReview={onReview} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Open the checks for this run: test passed, typecheck passed",
      }),
    );
    expect(onReview).toHaveBeenCalledWith({ tab: "tests", scope: "turn", runId: FIRST_RUN });
  });

  it("renders the label alone when the view has no ending for the run", () => {
    render(<RunOutcomeRow view={foldEvents([])} runId={"run_9" as RunId} outcome="failed" />);
    expect(screen.getByTestId("row-run").textContent).toBe("Failed");
  });

  it("builds no evidence line for a run without required checks", () => {
    expect(requiredEvidenceLine(foldEvents([]), "run_1" as RunId)).toBeNull();
  });
});
