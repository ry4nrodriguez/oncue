import { RUN_STATES, type RunState } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { canHoldForNextRun, heldSummary, offersAfterThis } from "./held-messages";

const run = (state: RunState, ended = false) => ({
  state,
  ending: ended ? ({ outcome: "completed" } as never) : null,
});

describe("canHoldForNextRun and offersAfterThis", () => {
  const holds: RunState[] = ["queued", "provisioning", "ready", "running", "waiting_for_approval"];
  const both: RunState[] = ["running", "waiting_for_approval"];

  it.each(RUN_STATES)("for a %s run", (state) => {
    expect(canHoldForNextRun(run(state))).toBe(holds.includes(state));
    expect(offersAfterThis(run(state))).toBe(both.includes(state));
  });

  it("holds nothing once the run has ended, or with no run", () => {
    expect(canHoldForNextRun(run("running", true))).toBe(false);
    expect(offersAfterThis(run("running", true))).toBe(false);
    expect(canHoldForNextRun(null)).toBe(false);
    expect(offersAfterThis(null)).toBe(false);
  });
});

describe("heldSummary", () => {
  it("counts in words", () => {
    expect(heldSummary(1)).toBe("1 message waits for the next run");
    expect(heldSummary(3)).toBe("3 messages wait for the next run");
  });
});
