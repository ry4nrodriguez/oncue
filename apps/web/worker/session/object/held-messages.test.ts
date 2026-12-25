import { RUN_STATES, type RunState } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { planSendNow } from "./held-messages";

describe("planSendNow", () => {
  const expected: Record<RunState, ReturnType<typeof planSendNow>> = {
    created: "run_starting",
    queued: "run_starting",
    provisioning: "run_starting",
    ready: "run_starting",
    running: "steer",
    waiting_for_approval: "steer",
    paused: "run_paused",
    interrupted: "run_paused",
    verified: "start",
    completed_with_warnings: "start",
    completed: "start",
    blocked: "start",
    failed: "start",
    cancelled: "start",
  };
  it.each(RUN_STATES)("while the run is %s", (state) => {
    expect(planSendNow(state)).toBe(expected[state]);
  });
  it("starts a run when the session has none", () => {
    expect(planSendNow(null)).toBe("start");
  });
});
