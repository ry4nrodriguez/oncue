import type { CommittedEvent, RunState } from "@oncue/protocol";
import { makeCommittedEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import type { SessionPolicy } from "../policy/git-policy";
import {
  activityOf,
  boundListText,
  changesOf,
  LIST_TEXT_MAX_CHARS,
  type ListStep,
  modelFailureReason,
  NO_OPEN_CARDS,
  type OpenCards,
  type PushAsk,
  pauseReasonOf,
  settledCallOf,
  stepOf,
  waitingReasonOf,
} from "./list-facts";

function withoutRun(event: CommittedEvent): CommittedEvent {
  return { ...event, runId: null } as CommittedEvent;
}

function policy(overrides: Partial<SessionPolicy> = {}): SessionPolicy {
  return { ...testSessionPolicy(), ...overrides } as SessionPolicy;
}

describe("boundListText", () => {
  it("keeps short words, joins lines, and reads whitespace alone as nothing", () => {
    expect(boundListText(null)).toBeNull();
    expect(boundListText("   \n\t ")).toBeNull();
    expect(boundListText("Running pnpm test")).toBe("Running pnpm test");
    expect(boundListText("  Running\npnpm\t\ttest  ")).toBe("Running pnpm test");
  });

  it(`cuts at ${LIST_TEXT_MAX_CHARS} characters with a mark`, () => {
    const exact = "a".repeat(LIST_TEXT_MAX_CHARS);
    expect(boundListText(exact)).toBe(exact);
    const cut = boundListText("b".repeat(LIST_TEXT_MAX_CHARS + 1)) as string;
    expect(cut).toHaveLength(LIST_TEXT_MAX_CHARS);
    expect(cut).toBe(`${"b".repeat(LIST_TEXT_MAX_CHARS - 1)}…`);
  });
});

describe("stepOf", () => {
  it("names the primary agent's call under way in its timeline words", () => {
    expect(stepOf(makeCommittedEvent("tool.requested"))).toEqual({
      runId: "run_1",
      toolCallId: "tool_1",
      text: "Running pnpm test",
    });
    expect(
      stepOf(
        makeCommittedEvent("tool.requested", {
          payload: {
            toolCallId: "tool_2",
            category: "file_write",
            input: { file_path: "/workspace/src/app.ts", old_string: "a", new_string: "b" },
          },
        }),
      ),
    ).toMatchObject({ toolCallId: "tool_2", text: "Editing src/app.ts" });
  });

  it("is no step for arguments still streaming, a subagent's call, another event, or no run", () => {
    expect(
      stepOf(makeCommittedEvent("tool.requested", { payload: { inputComplete: false } })),
    ).toBeNull();
    expect(
      stepOf(makeCommittedEvent("tool.requested", { payload: { agentId: "agt_1" } })),
    ).toBeNull();
    expect(stepOf(makeCommittedEvent("tool.started"))).toBeNull();
    expect(stepOf(withoutRun(makeCommittedEvent("tool.requested")))).toBeNull();
  });

  it("holds a long command line to the cap, and a call with no words to none", () => {
    const step = stepOf(
      makeCommittedEvent("tool.requested", {
        payload: { input: { command: `pnpm test ${"--filter thing ".repeat(20)}` } },
      }),
    ) as ListStep;
    expect(step.text).toHaveLength(LIST_TEXT_MAX_CHARS);
    expect(step.text.startsWith("Running pnpm test --filter thing")).toBe(true);
    expect(
      stepOf(
        makeCommittedEvent("tool.requested", {
          payload: { category: "other", title: "  ", input: {} },
        }),
      ),
    ).toBeNull();
  });
});

describe("settledCallOf", () => {
  it("names the call a completion or failure settled, and nothing for another event", () => {
    expect(settledCallOf(makeCommittedEvent("tool.completed"))).toBe("tool_1");
    expect(settledCallOf(makeCommittedEvent("tool.failed"))).toBe("tool_1");
    expect(settledCallOf(makeCommittedEvent("tool.started"))).toBeNull();
  });
});

describe("changesOf", () => {
  it("reads a session-wide diff's totals, and an empty one as none", () => {
    expect(
      changesOf(makeCommittedEvent("diff.updated", { payload: { scope: "session" } })),
    ).toEqual({ files: 1, added: 3, removed: 1 });
    expect(
      changesOf(
        makeCommittedEvent("diff.updated", {
          payload: { scope: "session", files: [], additions: 0, deletions: 0 },
        }),
      ),
    ).toBeNull();
  });

  it("says nothing for one turn's diff or another event", () => {
    expect(changesOf(makeCommittedEvent("diff.updated"))).toBeUndefined();
    expect(changesOf(makeCommittedEvent("tool.started"))).toBeUndefined();
  });
});

describe("modelFailureReason", () => {
  it("names the provider in the shared words, and keeps them where it is unknown", () => {
    expect(modelFailureReason("authentication_failed", "anthropic")).toBe(
      "Anthropic rejected the model key",
    );
    expect(modelFailureReason("rate_limited", "openai")).toBe("OpenAI is rate-limiting this key");
    expect(modelFailureReason("authentication_failed", "fake")).toBe(
      "The provider rejected the model key",
    );
    expect(modelFailureReason("usage_limit_reached", "anthropic")).toBe(
      "This key has reached its usage limit",
    );
    expect(modelFailureReason("broker_failure", "anthropic")).toBe("OnCue's model broker failed");
  });
});

describe("pauseReasonOf", () => {
  const modelFailure = {
    reason: "model_failure" as const,
    modelFailure: { category: "authentication_failed" as const, message: "403", retries: 0 },
  };

  it("words a model failure's pause, asking for the provider only then", () => {
    const provider = vi.fn(() => "anthropic");
    expect(
      pauseReasonOf(makeCommittedEvent("run.paused", { payload: modelFailure }), provider),
    ).toEqual({ runId: "run_1", text: "Anthropic rejected the model key" });
    expect(pauseReasonOf(makeCommittedEvent("run.paused"), provider)).toEqual({
      runId: "run_1",
      text: null,
    });
    expect(
      pauseReasonOf(
        makeCommittedEvent("run.paused", { payload: { reason: "model_failure" } }),
        provider,
      ),
    ).toEqual({ runId: "run_1", text: null });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("words a pause at the spending limit without asking for the provider", () => {
    const provider = vi.fn(() => "anthropic");
    expect(
      pauseReasonOf(
        makeCommittedEvent("run.paused", { payload: { reason: "spending_limit" } }),
        provider,
      ),
    ).toEqual({ runId: "run_1", text: "Paused at the spending limit" });
    expect(provider).not.toHaveBeenCalled();
  });

  it("is nothing for another event or a pause with no run", () => {
    const provider = vi.fn(() => "anthropic");
    expect(pauseReasonOf(makeCommittedEvent("run.started"), provider)).toBeNull();
    expect(pauseReasonOf(withoutRun(makeCommittedEvent("run.paused")), provider)).toBeNull();
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("waitingReasonOf", () => {
  const ended = { runId: "run_1", state: "completed" as RunState };
  const ask: PushAsk = { runId: "run_1", openPullRequest: true };

  function reason(input: {
    cards?: OpenCards;
    currentRun?: { runId: string; state: RunState } | null;
    pause?: { runId: string; text: string | null } | null;
    pushAsk?: PushAsk | null;
    policy?: SessionPolicy;
    hasPullRequest?: boolean;
  }): string | null {
    return waitingReasonOf({
      cards: input.cards ?? NO_OPEN_CARDS,
      currentRun: input.currentRun === undefined ? ended : input.currentRun,
      pause: input.pause ?? null,
      pushAsk: input.pushAsk ?? null,
      pushAskContext: () => ({
        policy: input.policy ?? policy(),
        hasPullRequest: input.hasPullRequest ?? false,
      }),
    });
  }

  it("names an open card first: the approval's own title as a question", () => {
    const cards = {
      approvalTitle: "Allow npm install",
      questionCount: 2,
      proposal: { from: policy(), to: policy({ push: "auto" }) },
    };
    expect(reason({ cards, pushAsk: ask })).toBe("Allow npm install?");
    expect(reason({ cards: { ...cards, approvalTitle: "Run npm install?" } })).toBe(
      "Run npm install?",
    );
    expect(reason({ cards: { ...cards, approvalTitle: `Allow ${"x".repeat(200)}` } })).toHaveLength(
      LIST_TEXT_MAX_CHARS,
    );
  });

  it("counts the questions, then words a Git behavior proposal as its banner does", () => {
    const proposal = { from: policy(), to: policy({ push: "auto" }) };
    expect(reason({ cards: { ...NO_OPEN_CARDS, questionCount: 1, proposal } })).toBe(
      "Answer 1 question",
    );
    expect(reason({ cards: { ...NO_OPEN_CARDS, questionCount: 3 } })).toBe("Answer 3 questions");
    expect(reason({ cards: { ...NO_OPEN_CARDS, questionCount: 0 } })).toBe("Answer 1 question");
    expect(reason({ cards: { ...NO_OPEN_CARDS, proposal } })).toBe(
      "Allow the agent to push by itself?",
    );
  });

  it("says a paused run's model failure only for the run that paused", () => {
    const paused = { runId: "run_1", state: "paused" as RunState };
    const pause = { runId: "run_1", text: "Anthropic rejected the model key" };
    expect(reason({ currentRun: paused, pause })).toBe("Anthropic rejected the model key");
    expect(reason({ currentRun: paused, pause: { runId: "run_1", text: null } })).toBeNull();
    expect(reason({ currentRun: paused, pause: { ...pause, runId: "run_0" } })).toBeNull();
    expect(reason({ currentRun: { ...paused, state: "provisioning" }, pause })).toBeNull();
    expect(reason({ currentRun: null, pause })).toBeNull();
  });

  it("offers the agent's push ask once its run has ended, as the web's offer does", () => {
    expect(reason({ pushAsk: ask })).toBe("Push and open a draft PR?");
    expect(reason({ pushAsk: { ...ask, openPullRequest: false } })).toBe("Push the branch?");
    expect(reason({ pushAsk: ask, hasPullRequest: true })).toBe("Push the branch?");
    expect(reason({ pushAsk: ask, policy: policy({ pullRequest: "never" }) })).toBe(
      "Push the branch?",
    );
  });

  it("drops the ask while its run works, for another run, or where the agent may not push", () => {
    const context = vi.fn();
    expect(
      waitingReasonOf({
        cards: NO_OPEN_CARDS,
        currentRun: { runId: "run_1", state: "running" },
        pause: null,
        pushAsk: ask,
        pushAskContext: context,
      }),
    ).toBeNull();
    expect(
      waitingReasonOf({
        cards: NO_OPEN_CARDS,
        currentRun: { runId: "run_2", state: "verified" },
        pause: null,
        pushAsk: ask,
        pushAskContext: context,
      }),
    ).toBeNull();
    expect(
      waitingReasonOf({
        cards: NO_OPEN_CARDS,
        currentRun: ended,
        pause: null,
        pushAsk: null,
        pushAskContext: context,
      }),
    ).toBeNull();
    expect(context).not.toHaveBeenCalled();
    expect(reason({ pushAsk: ask, policy: policy({ push: "never" }) })).toBeNull();
    expect(reason({ pushAsk: ask, policy: policy({ agentPush: "off" }) })).toBeNull();
  });
});

describe("activityOf", () => {
  const step: ListStep = { runId: "run_1", toolCallId: "tool_1", text: "Running pnpm test" };

  it("says the environment is starting before the run works, as the status does", () => {
    for (const state of ["created", "queued", "provisioning"] as const) {
      expect(activityOf({ runId: "run_1", state }, step)).toBe("Starting environment");
    }
  });

  it("names a running run's own step, and nothing otherwise", () => {
    expect(activityOf({ runId: "run_1", state: "running" }, step)).toBe("Running pnpm test");
    expect(activityOf({ runId: "run_2", state: "running" }, step)).toBeNull();
    expect(activityOf({ runId: "run_1", state: "running" }, null)).toBeNull();
    expect(activityOf({ runId: "run_1", state: "waiting_for_approval" }, step)).toBeNull();
    expect(activityOf({ runId: "run_1", state: "completed" }, step)).toBeNull();
    expect(activityOf(null, step)).toBeNull();
  });
});
