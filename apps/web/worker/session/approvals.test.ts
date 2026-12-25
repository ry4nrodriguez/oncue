import { APPROVAL_NO_DEADLINE, approvalHasDeadline } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  type ApprovalClaim,
  cardFor,
  isCountedRefusal,
  judgeRequest,
  MAX_APPROVALS_PER_RUN,
  type RequestContext,
  settleSavedCheck,
} from "./approvals";

function claim(overrides: Partial<ApprovalClaim> = {}): ApprovalClaim {
  return { category: "development_secret", resource: "STRIPE_TEST_KEY", ...overrides };
}

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    runRunning: true,
    openApprovalExists: false,
    admittedThisRun: 0,
    declaredOptional: ["STRIPE_TEST_KEY", "SENTRY_DSN"],
    suppliedThisGeneration: [],
    deniedThisRun: [],
    ...overrides,
  };
}

describe("judging a sandbox's request", () => {
  it("passes a well-formed request for a declared optional secret on to the saved check", () => {
    expect(judgeRequest(context(), claim())).toEqual({
      kind: "candidate",
      name: "STRIPE_TEST_KEY",
    });
  });

  it.each(["external_connection", "network_expansion", "external_action"] as const)(
    "refuses the %s category, which this version does not offer",
    (category) => {
      expect(judgeRequest(context(), claim({ category }))).toEqual({
        kind: "refuse",
        reason: "not_offered",
      });
    },
  );

  it("refuses the `other` category, which names no action", () => {
    expect(judgeRequest(context(), claim({ category: "other" }))).toEqual({
      kind: "refuse",
      reason: "not_offered",
    });
  });

  it("refuses a name that is not well formed before it looks at anything else", () => {
    expect(
      judgeRequest(
        context({ declaredOptional: ["not a name"] }),
        claim({ resource: "not a name" }),
      ),
    ).toEqual({ kind: "refuse", reason: "malformed_name" });
  });

  it("refuses a request outside a running run", () => {
    expect(judgeRequest(context({ runRunning: false }), claim())).toEqual({
      kind: "refuse",
      reason: "run_not_running",
    });
  });

  it("refuses a second request while one is open, whatever the run's state says", () => {
    expect(judgeRequest(context({ openApprovalExists: true, runRunning: false }), claim())).toEqual(
      { kind: "refuse", reason: "approval_open" },
    );
    expect(judgeRequest(context({ openApprovalExists: true }), claim())).toEqual({
      kind: "refuse",
      reason: "approval_open",
    });
  });

  it("admits the fifth of a run and refuses the sixth", () => {
    expect(
      judgeRequest(context({ admittedThisRun: MAX_APPROVALS_PER_RUN - 1 }), claim()).kind,
    ).toBe("candidate");
    expect(judgeRequest(context({ admittedThisRun: MAX_APPROVALS_PER_RUN }), claim())).toEqual({
      kind: "refuse",
      reason: "too_many_requests",
    });
  });

  it("refuses a name the pinned declaration does not list as optional", () => {
    expect(judgeRequest(context(), claim({ resource: "DEPLOY_KEY" }))).toEqual({
      kind: "refuse",
      reason: "not_declared",
    });
  });

  it("refuses a name already supplied to this generation", () => {
    expect(judgeRequest(context({ suppliedThisGeneration: ["STRIPE_TEST_KEY"] }), claim())).toEqual(
      { kind: "refuse", reason: "already_supplied" },
    );
  });

  it("refuses a name already denied in this run", () => {
    expect(judgeRequest(context({ deniedThisRun: ["STRIPE_TEST_KEY"] }), claim())).toEqual({
      kind: "refuse",
      reason: "already_denied",
    });
  });

  it("refuses a candidate with no saved value", () => {
    expect(settleSavedCheck("STRIPE_TEST_KEY", false)).toEqual({
      kind: "refuse",
      reason: "not_saved",
    });
    expect(settleSavedCheck("STRIPE_TEST_KEY", true)).toEqual({
      kind: "admit",
      name: "STRIPE_TEST_KEY",
    });
  });

  it("counts the refusals only a hostile or broken bridge produces", () => {
    expect(isCountedRefusal("not_offered")).toBe(true);
    expect(isCountedRefusal("malformed_name")).toBe(true);
    // A run that is not running may be a forged run id.
    expect(isCountedRefusal("run_not_running")).toBe(true);
    // Reaching it costs reads in D1, so it is bounded like the rest.
    expect(isCountedRefusal("not_saved")).toBe(true);
    // An honest model can ask twice.
    expect(isCountedRefusal("approval_open")).toBe(false);
    expect(isCountedRefusal("already_supplied")).toBe(false);
    expect(isCountedRefusal("already_denied")).toBe(false);
    // An honest agent can ask past the cap, or for a name the project does not declare.
    expect(isCountedRefusal("too_many_requests")).toBe(false);
    expect(isCountedRefusal("not_declared")).toBe(false);
  });
});

describe("the card's fields", () => {
  it("are the object's words, built from the name alone, with no deadline", () => {
    expect(cardFor({ name: "STRIPE_TEST_KEY" })).toEqual({
      title: "Supply STRIPE_TEST_KEY",
      intendedAction:
        "Give this session the saved development secret STRIPE_TEST_KEY. The repository's code can read it, and the model provider may see it.",
      category: "development_secret",
      risk: "medium",
      resource: "STRIPE_TEST_KEY",
      requestedScope: "This session's sandbox, and every later one of this session",
      expiresAt: APPROVAL_NO_DEADLINE,
    });
  });

  it("write the one date clients read as no deadline, which is still a valid timestamp", () => {
    const { expiresAt } = cardFor({ name: "A" });
    expect(approvalHasDeadline(expiresAt)).toBe(false);
    expect(new Date(expiresAt).toISOString()).toBe(expiresAt);
    // A card from before cards waited carries a real deadline.
    expect(approvalHasDeadline("2026-09-21T12:10:00.000Z")).toBe(true);
  });
});
