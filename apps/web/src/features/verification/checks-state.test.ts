import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import { CHECKS_STATE_WORDS, checksStateOf, checksStateText } from "./checks-state";

describe("checksStateOf: OnCue's checks on the newest code", () => {
  const queued = (runId: string, trigger: string, sequence: number) =>
    makeCommittedEvent("run.queued", { runId, payload: { trigger } } as never, {
      sessionSequence: sequence,
    });
  const ended = (type: string, runId: string, sequence: number, payload = {}) =>
    makeCommittedEvent(type as never, { runId, payload } as never, { sessionSequence: sequence });

  it("is none in a session that never ran checks", () => {
    const view = foldEvents([queued("run_1", "initial", 1), ended("run.completed", "run_1", 2)]);
    expect(checksStateOf(view).kind).toBe("none");
  });

  it("is current after a checks run, past a Done that changed nothing", () => {
    const view = foldEvents([
      queued("run_1", "checks_requested", 1),
      ended("run.verified", "run_1", 2),
      queued("run_2", "follow_up", 3),
      ended("run.completed", "run_2", 4),
    ]);
    expect(checksStateOf(view)).toEqual({ kind: "current", outcome: "verified" });
  });

  it("is stale once a Done run changed files after the checks", () => {
    const view = foldEvents([
      queued("run_1", "checks_requested", 1),
      ended("run.completed_with_warnings", "run_1", 2),
      queued("run_2", "follow_up", 3),
      ended("run.completed", "run_2", 4, { changes: "files" }),
    ]);
    expect(checksStateOf(view).kind).toBe("stale");
  });

  it("is failed on a checks run that failed, and running while one is open", () => {
    const failed = foldEvents([
      queued("run_1", "checks_requested", 1),
      ended("run.failed", "run_1", 2),
    ]);
    expect(checksStateOf(failed).kind).toBe("failed");
    const stale = foldEvents([
      queued("run_1", "checks_requested", 1),
      ended("run.failed", "run_1", 2),
      queued("run_2", "follow_up", 3),
      ended("run.completed", "run_2", 4, { changes: "unmeasured" }),
    ]);
    expect(checksStateOf(stale).kind).toBe("stale");
    const running = foldEvents([queued("run_1", "checks_requested", 1)]);
    expect(checksStateOf(running).kind).toBe("running");
    const prompted = foldEvents([
      queued("run_1", "checks_requested", 1),
      ended("run.verified", "run_1", 2),
      queued("run_2", "follow_up", 3),
    ]);
    expect(checksStateOf(prompted).kind).toBe("current");
    expect(CHECKS_STATE_WORDS.running).toBe("Running now");
  });
});

describe("checksStateText: the state as one line", () => {
  it("says each state in the rail's words", () => {
    expect(checksStateText({ kind: "none" })).toBe("Not run yet in this session");
    expect(checksStateText({ kind: "current", outcome: "verified" })).toBe(
      "Passed on the latest change",
    );
    expect(checksStateText({ kind: "failed" })).toBe("Failed on the latest change");
    expect(checksStateText({ kind: "stale" })).toBe("Out of date: the code changed since they ran");
    expect(checksStateText({ kind: "running" })).toBe("Running now");
  });

  // A skipped or advisory check is not a clean pass, so the line does not read as one.
  it("says a pass with warnings apart from a clean pass", () => {
    expect(checksStateText({ kind: "current", outcome: "completed_with_warnings" })).toBe(
      "Passed with warnings on the latest change",
    );
  });
});
