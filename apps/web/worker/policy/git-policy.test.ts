import { describe, expect, it } from "vitest";
import {
  agentMayAsk,
  agentMayOpenPullRequest,
  agentPushRule,
  allowsCheckpointPush,
  allowsPullRequest,
  allowsPush,
  changedFields,
  DEFAULT_SESSION_POLICY,
  decideConfirmation,
  decideControl,
  decideProposal,
  decidePush,
  directionOf,
  lockedDown,
  MAX_PROPOSALS_PER_RUN,
  type OpenProposal,
  type ProposalContext,
  type PushFacts,
  type SessionPolicy,
} from "./git-policy";

const stored: SessionPolicy = DEFAULT_SESSION_POLICY;
const pushing: SessionPolicy = {
  ...stored,
  push: "auto",
  pullRequest: "auto_after_verification",
};

function context(overrides: Partial<ProposalContext> = {}): ProposalContext {
  return { stored, runRunning: true, messageIsUsers: true, admittedThisRun: 0, ...overrides };
}

describe("the default policy", () => {
  it("commits, and neither pushes nor opens a pull request", () => {
    expect(stored).toMatchObject({ commit: "auto", push: "manual", pullRequest: "manual" });
    expect(allowsPush(stored)).toBe(false);
    expect(allowsPullRequest(stored)).toBe(false);
  });

  it("still lets the object push its own checkpoint, until push is never", () => {
    expect(allowsCheckpointPush(stored)).toBe(true);
    expect(allowsCheckpointPush({ ...stored, push: "never" })).toBe(false);
  });

  it("opens a pull request only when it may also push", () => {
    expect(allowsPush(pushing)).toBe(true);
    expect(allowsPullRequest(pushing)).toBe(true);
    expect(allowsPullRequest({ ...pushing, push: "manual" })).toBe(false);
    expect(allowsPullRequest({ ...pushing, pullRequest: "manual" })).toBe(false);
  });
});

describe("directionOf", () => {
  it("is null when no Git field changed", () => {
    expect(directionOf(stored, { ...stored, version: 9 })).toBeNull();
  });

  it("names widening, narrowing, and mixed from the fields themselves", () => {
    expect(directionOf(stored, pushing)).toBe("widening");
    expect(directionOf(pushing, stored)).toBe("narrowing");
    expect(directionOf(stored, { ...stored, commit: "manual", push: "auto" })).toBe("mixed");
  });

  it("lists each changed field with the side it moved to", () => {
    expect(changedFields(stored, { ...stored, commit: "manual", push: "auto" })).toEqual([
      { field: "commit", from: "auto", to: "manual", widens: false },
      { field: "push", from: "manual", to: "auto", widens: true },
    ]);
  });
});

describe("decideProposal", () => {
  it("holds a permissive change and never applies it", () => {
    expect(decideProposal(context(), { from: stored, to: pushing })).toEqual({
      kind: "hold",
      direction: "widening",
      to: { ...pushing, version: 2 },
    });
  });

  it("applies a restrictive change at once", () => {
    const to = { ...stored, push: "never" as const };
    expect(decideProposal(context(), { from: stored, to })).toEqual({
      kind: "apply_now",
      to: { ...to, version: 2 },
    });
  });

  it("holds a mixed change whole", () => {
    const to = { ...stored, commit: "manual" as const, push: "auto" as const };
    expect(decideProposal(context(), { from: stored, to })).toMatchObject({
      kind: "hold",
      direction: "mixed",
    });
  });

  it("ignores a from the sandbox wrote to make a widening look like a narrowing", () => {
    const forgedFrom = { ...pushing, version: stored.version };
    expect(decideProposal(context(), { from: forgedFrom, to: pushing })).toMatchObject({
      kind: "hold",
      direction: "widening",
    });
  });

  it.each([
    ["run_not_running", context({ runRunning: false }), stored, pushing],
    ["unknown_message", context({ messageIsUsers: false }), stored, pushing],
    ["too_many_proposals", context({ admittedThisRun: MAX_PROPOSALS_PER_RUN }), stored, pushing],
    ["stale_version", context(), { ...stored, version: 7 }, pushing],
    ["outside_this_step", context(), stored, { ...pushing, planApproval: "wait_for_user" }],
    ["outside_this_step", context(), stored, { ...pushing, fileEdits: "blocked" }],
    ["no_change", context(), stored, stored],
  ] as const)("refuses with %s", (reason, given, from, to) => {
    expect(decideProposal(given, { from, to })).toEqual({ kind: "refuse", reason });
  });
});

describe("decideConfirmation", () => {
  const open: OpenProposal = {
    proposalId: "proposal-1",
    baseVersion: 1,
    to: { ...pushing, version: 2 },
  };
  const click = { proposalId: "proposal-1", policyVersion: 1, accept: true };

  it("applies the exact held policy", () => {
    expect(decideConfirmation(stored, open, click)).toEqual({ kind: "apply", to: open.to });
  });

  it("declines without changing anything", () => {
    expect(decideConfirmation(stored, open, { ...click, accept: false })).toEqual({
      kind: "decline",
    });
  });

  it("refuses a click with nothing open", () => {
    expect(decideConfirmation(stored, null, click)).toEqual({
      kind: "refuse",
      reason: "no_open_proposal",
    });
  });

  it("refuses a click on a superseded card", () => {
    expect(decideConfirmation(stored, open, { ...click, proposalId: "proposal-0" })).toEqual({
      kind: "refuse",
      reason: "superseded",
    });
  });

  it("refuses when the card's version or the policy moved", () => {
    expect(decideConfirmation(stored, open, { ...click, policyVersion: 0 })).toEqual({
      kind: "refuse",
      reason: "stale_version",
    });
    expect(
      decideConfirmation({ ...stored, version: 2 }, open, { ...click, policyVersion: 2 }),
    ).toEqual({
      kind: "refuse",
      reason: "stale_version",
    });
  });
});

describe("decideControl", () => {
  const change = { commit: "auto", push: "auto", pullRequest: "manual" } as const;

  it("writes the policy directly, widening included", () => {
    expect(decideControl(stored, change, 1)).toEqual({
      kind: "apply",
      to: { ...stored, ...change, version: 2 },
    });
  });

  it("refuses a stale version and a change that changes nothing", () => {
    expect(decideControl(stored, change, 4)).toEqual({ kind: "refuse", reason: "stale_version" });
    expect(decideControl(stored, stored, 1)).toEqual({ kind: "refuse", reason: "no_change" });
  });

  it("writes whether the agent may ask, which is a change by itself", () => {
    const quiet = {
      commit: "auto",
      push: "manual",
      pullRequest: "manual",
      agentPush: "off",
    } as const;
    const applied = decideControl(stored, quiet, 1);
    expect(applied).toEqual({ kind: "apply", to: { ...stored, agentPush: "off", version: 2 } });
    // Turning it back on widens; saying "ask" on a policy that never said otherwise changes nothing.
    const off: SessionPolicy = { ...stored, agentPush: "off" };
    expect(directionOf(off, { ...off, agentPush: "ask" })).toBe("widening");
    expect(directionOf(stored, off)).toBe("narrowing");
    expect(decideControl(stored, { ...quiet, agentPush: "ask" }, 1)).toEqual({
      kind: "refuse",
      reason: "no_change",
    });
    // A change that does not name it keeps what is stored.
    expect(decideControl(off, { commit: "auto", push: "auto", pullRequest: "manual" }, 1)).toEqual({
      kind: "apply",
      to: { ...off, push: "auto", version: 2 },
    });
  });
});

describe("lockedDown", () => {
  it("turns every remote action off, one version on", () => {
    expect(lockedDown(pushing)).toEqual({
      ...pushing,
      push: "never",
      pullRequest: "never",
      version: 2,
    });
    expect(lockedDown({ ...stored, push: "never" })).toMatchObject({ pullRequest: "never" });
  });

  it("is null when there is nothing left to turn off", () => {
    expect(lockedDown({ ...stored, push: "never", pullRequest: "never" })).toBeNull();
  });
});

// Record 07: the Push button, the agent's `git_push`, and what each may do.
describe("decidePush", () => {
  const facts = (overrides: Partial<PushFacts> = {}): PushFacts => ({
    source: "user",
    hasRepository: true,
    policy: DEFAULT_SESSION_POLICY,
    agentRule: null,
    runId: "run_1",
    runOpen: false,
    stopping: false,
    bridgeAttached: true,
    savedOffBranch: false,
    pushOpen: false,
    alreadyPushed: false,
    cover: "covered",
    checksFirst: false,
    pushAnyway: false,
    ...overrides,
  });

  it("pushes covered code on the user's click, by the user's instruction", () => {
    expect(decidePush(facts())).toEqual({
      kind: "push",
      rule: "user_instruction",
      via: "bridge",
    });
    expect(decidePush(facts({ cover: "unchecked" }))).toEqual({
      kind: "push",
      rule: "user_instruction",
      via: "bridge",
    });
  });

  it.each<[string, Partial<PushFacts>, string]>([
    ["no repository", { hasRepository: false }, "no_repository"],
    ["pushing turned off", { policy: { ...DEFAULT_SESSION_POLICY, push: "never" } }, "pushing_off"],
    ["an agent with no allowance", { source: "agent", agentRule: null }, "not_allowed"],
    ["no run yet", { runId: null }, "nothing_to_push"],
    ["a run still open", { runOpen: true }, "run_running"],
    ["a stop under way", { stopping: true }, "stopping"],
    ["no sandbox", { bridgeAttached: false }, "no_sandbox"],
    ["a push already out", { pushOpen: true }, "push_in_progress"],
    ["this run already pushed", { alreadyPushed: true }, "nothing_to_push"],
    ["failed checks", { cover: "failed" }, "checks_failed"],
    ["held checks", { cover: "held" }, "checks_held"],
    [
      "an agent's Push anyway on failed checks",
      { source: "agent", agentRule: "session_allowance", cover: "failed", pushAnyway: true },
      "checks_failed",
    ],
    [
      "an agent's Push anyway on held checks",
      { source: "agent", agentRule: "message_allowance", cover: "held", pushAnyway: true },
      "checks_held",
    ],
  ])("refuses %s", (_name, overrides, reason) => {
    expect(decidePush(facts(overrides))).toEqual({ kind: "refuse", reason });
  });

  it("pushes failed or held code only on the user's Push anyway", () => {
    expect(decidePush(facts({ cover: "failed", pushAnyway: true }))).toEqual({
      kind: "push",
      rule: "user_instruction",
      via: "bridge",
    });
    expect(decidePush(facts({ cover: "held", pushAnyway: true }))).toEqual({
      kind: "push",
      rule: "user_instruction",
      via: "bridge",
    });
  });

  it("runs the checks first for unchecked code when the user asked for that", () => {
    expect(decidePush(facts({ cover: "unchecked", checksFirst: true }))).toEqual({
      kind: "checks_first",
    });
    expect(decidePush(facts({ cover: "covered", checksFirst: true }))).toEqual({
      kind: "push",
      rule: "user_instruction",
      via: "bridge",
    });
  });

  it("pushes a stopped sandbox's hidden-ref checkpoint from the control plane, only on the user's click (record 07)", () => {
    const stopped = { bridgeAttached: false, savedOffBranch: true, stopping: true } as const;
    expect(decidePush(facts(stopped))).toEqual({
      kind: "push",
      rule: "user_instruction",
      via: "control_plane",
    });
    // The agent's ask never reaches a stopped sandbox's work.
    expect(
      decidePush(facts({ ...stopped, source: "agent", agentRule: "session_allowance" })),
    ).toEqual({ kind: "refuse", reason: "no_sandbox" });
    // Checks before pushing need a sandbox.
    expect(decidePush(facts({ ...stopped, cover: "unchecked", checksFirst: true }))).toEqual({
      kind: "refuse",
      reason: "no_sandbox",
    });
    expect(decidePush(facts({ ...stopped, pushOpen: true }))).toEqual({
      kind: "refuse",
      reason: "push_in_progress",
    });
  });

  it("names the agent's allowance as the rule its push went under", () => {
    expect(decidePush(facts({ source: "agent", agentRule: "session_allowance" }))).toEqual({
      kind: "push",
      rule: "session_allowance",
      via: "bridge",
    });
    expect(decidePush(facts({ source: "agent", agentRule: "message_allowance" }))).toEqual({
      kind: "push",
      rule: "message_allowance",
      via: "bridge",
    });
  });
});

describe("the agent's allowance", () => {
  const policy = (
    push: SessionPolicy["push"],
    pullRequest: SessionPolicy["pullRequest"] = "manual",
  ): SessionPolicy => ({ ...DEFAULT_SESSION_POLICY, push, pullRequest });

  it("comes from the session's setting first, then the message's toggle, and never under push: never", () => {
    expect(agentPushRule(policy("auto"), null)).toBe("session_allowance");
    expect(agentPushRule(policy("auto"), { pullRequest: false })).toBe("session_allowance");
    expect(agentPushRule(policy("manual"), { pullRequest: false })).toBe("message_allowance");
    expect(agentPushRule(policy("manual"), null)).toBeNull();
    expect(agentPushRule(policy("never"), { pullRequest: true })).toBeNull();
  });

  it("is off altogether once the person kept pushing to themselves", () => {
    const onlyMe: SessionPolicy = { ...policy("manual"), agentPush: "off" };
    expect(agentMayAsk(onlyMe)).toBe(false);
    expect(agentPushRule(onlyMe, { pullRequest: true })).toBeNull();
    expect(agentMayOpenPullRequest(onlyMe, { pullRequest: true })).toBe(false);
    // A policy stored before the choice existed lets the agent ask.
    expect(agentMayAsk(policy("manual"))).toBe(true);
    expect(agentMayAsk(policy("never"))).toBe(false);
  });

  it("needs the person's own message on a branch that already existed, whatever the setting", () => {
    const itself = policy("auto", "auto_after_verification");
    expect(agentPushRule(itself, null, true)).toBeNull();
    expect(agentMayOpenPullRequest(itself, null, true)).toBe(false);
    expect(agentPushRule(itself, { pullRequest: true }, true)).toBe("message_allowance");
    expect(agentMayOpenPullRequest(itself, { pullRequest: true }, true)).toBe(true);
    // A branch the session made is the agent's to push under the setting.
    expect(agentPushRule(itself, null, false)).toBe("session_allowance");
  });

  it("opens a pull request only when the setting or the toggle says so, and never when either is off", () => {
    expect(agentMayOpenPullRequest(policy("auto", "auto_after_verification"), null)).toBe(true);
    expect(agentMayOpenPullRequest(policy("auto"), null)).toBe(false);
    expect(agentMayOpenPullRequest(policy("manual"), { pullRequest: true })).toBe(true);
    expect(agentMayOpenPullRequest(policy("manual"), { pullRequest: false })).toBe(false);
    expect(agentMayOpenPullRequest(policy("manual"), null)).toBe(false);
    expect(agentMayOpenPullRequest(policy("never"), { pullRequest: true })).toBe(false);
    expect(agentMayOpenPullRequest(policy("manual", "never"), { pullRequest: true })).toBe(false);
  });
});
