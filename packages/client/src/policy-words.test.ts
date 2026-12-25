import { testSessionPolicy } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  agentLevelOf,
  allowSentence,
  changeLines,
  policyForLevel,
  updateTitle,
} from "./policy-words";

const stored = testSessionPolicy();
const pushing = testSessionPolicy({
  version: 2,
  push: "auto",
  pullRequest: "auto_after_verification",
});

describe("policy words", () => {
  it("names every field that moves, from and to, and nothing that does not", () => {
    expect(changeLines(stored, pushing)).toEqual([
      { field: "push", label: "Agent pushes by itself", from: "off", to: "on" },
      {
        field: "pullRequest",
        label: "Agent opens a draft pull request by itself",
        from: "off",
        to: "on",
      },
    ]);
    expect(changeLines(stored, { ...stored, commit: "manual", push: "never" })).toEqual([
      { field: "commit", label: "Commit", from: "on", to: "only when asked" },
      {
        field: "push",
        label: "Agent pushes by itself",
        from: "off",
        to: "never, checkpoints included",
      },
    ]);
    expect(changeLines(stored, { ...stored, version: 9 })).toEqual([]);
  });

  it("names the agent's offer to push as a field of its own, on until turned off", () => {
    expect(changeLines(stored, { ...stored, agentPush: "off" })).toEqual([
      { field: "agentPush", label: "Agent offers to push", from: "on", to: "off" },
    ]);
    expect(changeLines({ ...stored, agentPush: "off" }, { ...stored, agentPush: "ask" })).toEqual([
      { field: "agentPush", label: "Agent offers to push", from: "off", to: "on" },
    ]);
    // A policy stored before the field existed already offers, so naming it moves nothing.
    expect(changeLines(stored, { ...stored, agentPush: "ask" })).toEqual([]);
  });

  it("asks a widening in one sentence, with the repository when there is one", () => {
    expect(allowSentence(stored, pushing, "acme/widgets")).toBe(
      "Allow the agent to push by itself and the agent to open a draft PR by itself on acme/widgets?",
    );
    expect(allowSentence(stored, { ...stored, push: "auto" }, null)).toBe(
      "Allow the agent to push by itself?",
    );
    expect(allowSentence({ ...stored, agentPush: "off" }, stored, null)).toBe(
      "Allow the agent to offer a push?",
    );
  });

  it("reads a stored policy as one of three levels, and writes each level back", () => {
    expect(agentLevelOf(stored)).toBe("ask");
    expect(agentLevelOf({ ...stored, agentPush: "ask" })).toBe("ask");
    expect(agentLevelOf({ ...stored, agentPush: "off" })).toBe("only_me");
    expect(agentLevelOf(pushing)).toBe("itself");
    // Pushing by itself is the level, whatever the offer was set to before.
    expect(agentLevelOf({ ...pushing, agentPush: "off" })).toBe("itself");

    const manual = { ...stored, commit: "manual" as const };
    expect(policyForLevel("ask", manual)).toEqual({
      commit: "manual",
      push: "manual",
      pullRequest: "manual",
      agentPush: "ask",
    });
    expect(policyForLevel("itself", manual)).toEqual({
      commit: "manual",
      push: "auto",
      pullRequest: "auto_after_verification",
      agentPush: "ask",
    });
    expect(policyForLevel("only_me", manual)).toEqual({
      commit: "manual",
      push: "manual",
      pullRequest: "manual",
      agentPush: "off",
    });
    // Pull requests turned off altogether stay off at every level.
    for (const level of ["ask", "itself", "only_me"] as const) {
      expect(policyForLevel(level, { ...stored, pullRequest: "never" }).pullRequest).toBe("never");
    }
  });

  it("says who made a change", () => {
    expect(updateTitle("system")).toContain("outside this session's branch");
    expect(updateTitle("immediate_narrowing")).toContain("as you asked");
  });
});
