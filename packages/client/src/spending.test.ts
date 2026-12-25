import type { RunId, RunView } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { spendRaiseCommand } from "./command-builders";
import { dollars, SPENDING_WORDS, spendingPause, spendWarning } from "./spending";

const RUN_ID = "run_1" as RunId;

function run(
  state: RunView["state"],
  reason: string | null,
): Pick<RunView, "runId" | "state" | "pause"> {
  return {
    runId: RUN_ID,
    state,
    pause:
      reason === null
        ? null
        : ({
            reason,
            detail: "Model spend reached about $2.04",
            checkpointId: null,
          } as RunView["pause"]),
  };
}

describe("the spending card", () => {
  it("is for the run paused at the limit, and not for any other pause", () => {
    expect(spendingPause(run("paused", "spending_limit"))).toEqual({
      runId: RUN_ID,
      detail: "Model spend reached about $2.04",
    });
    expect(spendingPause(run("paused", "user_requested"))).toBeNull();
    // A resumed run keeps its last pause, but there is nothing left to decide.
    expect(spendingPause(run("provisioning", "spending_limit"))).toBeNull();
    expect(spendingPause(run("running", null))).toBeNull();
    expect(spendingPause(null)).toBeNull();
  });

  it("names the fixed amount on its button", () => {
    expect(SPENDING_WORDS.continue).toBe("Continue with $1.00 more");
    expect(dollars(250)).toBe("$2.50");
  });

  it("sends only the run and the paused state, never an amount", () => {
    expect(spendRaiseCommand(RUN_ID, "cmd_1")).toEqual({
      type: "spend.raise",
      commandId: "cmd_1",
      runId: "run_1",
      expected: { scope: "run", state: "paused" },
      payload: {},
    });
  });
});

describe("the spending notice", () => {
  it("shows while the latest statement is the warning, and not after a pause or a raise", () => {
    expect(spendWarning(null)).toBeNull();
    const spend = { state: "warned", spentCents: 120, warnCents: 100, limitCents: 200 } as const;
    expect(spendWarning(spend)).toBe(
      "Model spend passed $1.00 this session. The run pauses at $2.00.",
    );
    expect(spendWarning({ ...spend, state: "paused" })).toBeNull();
    expect(spendWarning({ ...spend, state: "raised" })).toBeNull();
  });
});
