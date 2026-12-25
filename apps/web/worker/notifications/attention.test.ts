import { RUN_STATES, type RunState } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { attentionOf, markOf, sameMark, shouldNotify } from "./attention";

const EXPECTED: Record<RunState, string> = {
  created: "none",
  queued: "none",
  provisioning: "none",
  ready: "none",
  running: "none",
  waiting_for_approval: "needs_you:approval",
  paused: "needs_you:paused",
  interrupted: "needs_you:interrupted",
  blocked: "needs_you:blocked",
  failed: "needs_you:failed",
  verified: "finished:verified",
  completed_with_warnings: "finished:completed_with_warnings",
  completed: "finished:completed",
  cancelled: "none",
};

function label(state: RunState, waiting: boolean): string {
  const attention = attentionOf(waiting, { runId: "run_1", state });
  if (attention.kind === "none") {
    return "none";
  }
  return attention.kind === "needs_you"
    ? `needs_you:${attention.reason}`
    : `finished:${attention.state}`;
}

describe("attentionOf", () => {
  it.each(RUN_STATES.map((state) => [state]))("classifies a run that is %s", (state) => {
    expect(label(state, false)).toBe(EXPECTED[state]);
  });

  it("says an open card needs the user whatever the run is doing", () => {
    for (const state of RUN_STATES) {
      expect(label(state, true)).toBe("needs_you:waiting");
    }
    expect(attentionOf(true, null)).toEqual({ kind: "needs_you", reason: "waiting", runId: null });
  });

  it("says nothing before the first run", () => {
    expect(attentionOf(false, null)).toEqual({ kind: "none" });
  });
});

describe("shouldNotify", () => {
  const none = markOf({ kind: "none" });
  const needsYou = markOf({ kind: "needs_you", reason: "waiting", runId: "run_1" });
  const finishedOne = markOf({ kind: "finished", state: "verified", runId: "run_1" });

  it("tells the user when a session starts needing them, once", () => {
    const next = { kind: "needs_you", reason: "paused", runId: "run_1" } as const;
    expect(shouldNotify(none, next)).toBe(true);
    expect(shouldNotify(finishedOne, next)).toBe(true);
    expect(shouldNotify(needsYou, next)).toBe(false);
  });

  it("tells the user once per finished run", () => {
    const next = { kind: "finished", state: "completed", runId: "run_2" } as const;
    expect(shouldNotify(none, next)).toBe(true);
    expect(shouldNotify(needsYou, next)).toBe(true);
    expect(shouldNotify(finishedOne, next)).toBe(true);
    expect(shouldNotify(markOf(next), next)).toBe(false);
  });

  it("never tells the user that nothing is happening", () => {
    expect(shouldNotify(needsYou, { kind: "none" })).toBe(false);
  });

  it("records a session's first class without telling anyone", () => {
    expect(shouldNotify(null, { kind: "needs_you", reason: "failed", runId: "run_1" })).toBe(false);
    expect(shouldNotify(null, { kind: "finished", state: "verified", runId: "run_1" })).toBe(false);
  });

  it("compares marks by class and run", () => {
    expect(sameMark(needsYou, { kind: "needs_you", runId: "run_1" })).toBe(true);
    expect(sameMark(needsYou, { kind: "needs_you", runId: "run_2" })).toBe(false);
    expect(sameMark(needsYou, none)).toBe(false);
    expect(none.runId).toBeNull();
  });
});
