import { isTerminal, LIMITS, RUN_STATES, type RunState } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  type ApprovalSweepCause,
  allowanceKeyOf,
  approvalEnding,
  type ParkedAnswer,
  parkedAnswerMessage,
  resentOutcome,
  withdrawalTaken,
} from "./approval-waits";

const CAUSES: readonly (ApprovalSweepCause | null)[] = [
  null,
  "bridge_paused",
  "sandbox_replaced",
  "generation_ended",
];

/** What every run state does with an open card, for every reason the object sweeps. */
function expected(
  runState: RunState | null,
  currentGeneration: boolean,
  cause: ApprovalSweepCause | null,
): "run_paused" | null {
  if (runState === null || isTerminal("run", runState)) {
    return "run_paused";
  }
  if (runState === "paused") {
    return cause === "bridge_paused" ? "run_paused" : null;
  }
  if (runState === "interrupted") {
    return cause === "sandbox_replaced" ? "run_paused" : null;
  }
  if (runState === "waiting_for_approval") {
    return currentGeneration && cause !== "generation_ended" ? null : "run_paused";
  }
  return "run_paused";
}

describe("approvalEnding", () => {
  const cases = [...RUN_STATES, null].flatMap((runState) =>
    [true, false].flatMap((currentGeneration) =>
      CAUSES.map((cause) => [runState, currentGeneration, cause] as const),
    ),
  );

  it.each(cases)("a run %s (current generation %s), swept for %s", (runState, current, cause) => {
    expect(approvalEnding({ runState, currentGeneration: current }, cause)).toBe(
      expected(runState, current, cause),
    );
  });

  it("keeps the card of a run the idle stop parked, or whose sandbox was lost", () => {
    expect(approvalEnding({ runState: "paused", currentGeneration: false }, null)).toBeNull();
    expect(approvalEnding({ runState: "interrupted", currentGeneration: true }, null)).toBeNull();
  });

  it("ends it when the bridge paused the run, since the held call went with the turn", () => {
    expect(approvalEnding({ runState: "paused", currentGeneration: true }, "bridge_paused")).toBe(
      "run_paused",
    );
  });

  it("ends it when a stop revokes a generation whose run still waits, which is ending and not parked", () => {
    expect(
      approvalEnding(
        { runState: "waiting_for_approval", currentGeneration: true },
        "generation_ended",
      ),
    ).toBe("run_paused");
  });

  it("ends it with a run that ended or is gone", () => {
    expect(approvalEnding({ runState: "completed", currentGeneration: true }, null)).toBe(
      "run_paused",
    );
    expect(approvalEnding({ runState: null, currentGeneration: true }, null)).toBe("run_paused");
  });
});

describe("withdrawalTaken", () => {
  it("takes a withdrawal only for an open card of this generation whose run still waits", () => {
    expect(
      withdrawalTaken({
        cardOpen: true,
        currentGeneration: true,
        runState: "waiting_for_approval",
      }),
    ).toBe(true);
  });

  it.each([
    { cardOpen: false, currentGeneration: true, runState: "waiting_for_approval" as const },
    { cardOpen: true, currentGeneration: false, runState: "waiting_for_approval" as const },
    { cardOpen: true, currentGeneration: true, runState: "paused" as const },
    { cardOpen: true, currentGeneration: true, runState: "running" as const },
    { cardOpen: true, currentGeneration: true, runState: null },
  ])("refuses %o", (input) => {
    expect(withdrawalTaken(input)).toBe(false);
  });
});

describe("resentOutcome", () => {
  it.each([
    { state: "requested" as const, secret: false, outcome: null },
    { state: "requested" as const, secret: true, outcome: null },
    { state: "approved" as const, secret: false, outcome: "allowed" },
    // A secret's approval travels as its grant, never in words.
    { state: "approved" as const, secret: true, outcome: null },
    { state: "rejected" as const, secret: false, outcome: "denied" },
    { state: "rejected" as const, secret: true, outcome: "denied" },
    { state: "expired" as const, secret: false, outcome: "expired" },
    { state: "expired" as const, secret: true, outcome: "expired" },
  ])(
    "tells a reconnecting bridge of a $state card (secret: $secret): $outcome",
    ({ state, secret, outcome }) => {
      expect(resentOutcome({ state, secret })).toBe(outcome);
    },
  );
});

describe("allowanceKeyOf", () => {
  const DIGEST = "d".repeat(64);

  it("keys a file or command ask by the bridge's digest and the tool kind that asked", () => {
    expect(
      allowanceKeyOf({
        category: "outside_project",
        resource: "/etc/hosts",
        toolKind: "file_read",
        digest: DIGEST,
      }),
    ).toEqual({ category: "outside_project", key: DIGEST, toolKind: "file_read" });
    expect(
      allowanceKeyOf({
        category: "outside_project",
        resource: "x",
        toolKind: null,
        digest: DIGEST,
      }),
    ).toEqual({ category: "outside_project", key: DIGEST, toolKind: "" });
  });

  it("has no key without a digest, so an older bridge's redo asks again", () => {
    expect(
      allowanceKeyOf({
        category: "outside_project",
        resource: "x",
        toolKind: "bash",
        digest: null,
      }),
    ).toBeNull();
  });

  it("needs none for a repeated action, whose new conversation has no repeats", () => {
    expect(
      allowanceKeyOf({
        category: "repeated_action",
        resource: "x",
        toolKind: null,
        digest: DIGEST,
      }),
    ).toBeNull();
  });

  it("keys a subagent start by the subagent's name, so the next start of that name passes", () => {
    expect(
      allowanceKeyOf({
        category: "start_subagent",
        resource: "explore subagent: find the router",
        toolKind: null,
        digest: DIGEST,
      }),
    ).toEqual({ category: "start_subagent", key: "explore", toolKind: "" });
    expect(
      allowanceKeyOf({
        category: "start_subagent",
        resource: "explore subagent",
        toolKind: null,
        digest: null,
      }),
    ).toEqual({ category: "start_subagent", key: "explore", toolKind: "" });
  });

  it("has no key for a subagent start that names no subagent OnCue knows", () => {
    expect(
      allowanceKeyOf({
        category: "start_subagent",
        resource: "rogue subagent: x",
        toolKind: null,
        digest: null,
      }),
    ).toBeNull();
  });
});

describe("parkedAnswerMessage", () => {
  const base: ParkedAnswer = {
    kind: "permission",
    category: "outside_project",
    title: "Read /etc/hosts, outside the project",
    resource: "/etc/hosts",
    decision: "approved",
    scope: "once",
  };

  it("quotes the request and says to make the allowed call again in the same words", () => {
    const text = parkedAnswerMessage(base);
    expect(text).toContain("The sandbox stopped while you waited");
    expect(text).toContain("> Read /etc/hosts, outside the project");
    expect(text).toContain("They allowed it once.");
    expect(text).toContain("make it again in the same words; it will not ask again.");
  });

  it.each([
    ["session", "allowed it for the rest of this session"],
    ["always", "allowed it in every session"],
  ] as const)("names a %s scope", (scope, words) => {
    expect(parkedAnswerMessage({ ...base, scope })).toContain(words);
  });

  it("says a denial is not to be worked around", () => {
    const text = parkedAnswerMessage({ ...base, decision: "rejected" });
    expect(text).toContain("They denied it. Do not try to reach it another way.");
    expect(text).not.toContain("allowed");
  });

  it("tells a subagent start to start again, and a repeated action to retry if needed", () => {
    expect(parkedAnswerMessage({ ...base, category: "start_subagent" })).toContain(
      "Start that subagent again; this start will not ask.",
    );
    expect(parkedAnswerMessage({ ...base, category: "repeated_action" })).toContain(
      "Make the call again if you still need it.",
    );
  });

  it("tells an approved secret where to learn its file, by asking again", () => {
    const text = parkedAnswerMessage({
      ...base,
      kind: "secret",
      category: null,
      title: "Supply STRIPE_TEST_KEY",
      resource: "STRIPE_TEST_KEY",
    });
    expect(text).toContain("STRIPE_TEST_KEY is in place in this sandbox");
    expect(text).toContain("call secret_request for it again");
  });

  it("clips a long title and stays within a message's bound", () => {
    const text = parkedAnswerMessage({ ...base, title: "t".repeat(LIMITS.bodyTextChars * 2) });
    expect(text.length).toBeLessThanOrEqual(LIMITS.bodyTextChars);
    expect(text).not.toContain("t".repeat(1001));
    const long = parkedAnswerMessage({
      ...base,
      kind: "secret",
      resource: "S".repeat(LIMITS.bodyTextChars),
    });
    expect(long.length).toBe(LIMITS.bodyTextChars);
    expect(long.endsWith(" [cut]")).toBe(true);
  });
});
