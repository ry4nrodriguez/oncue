import type { SessionView } from "@oncue/protocol";
import { foldEvents } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  agentActivity,
  agentElapsedMs,
  agentEndedAt,
  agentTokens,
  agentToolCount,
  agentTypeWord,
  finishedAgents,
  formatTokens,
  formatToolUses,
  modelName,
  runningAgents,
  runningAgentsLabel,
} from "./agent-model";
import { DONE_AGENT, FAILED_AGENT, RUNNING_AGENT, subagentFixtureEvents } from "./testing";

const CONNECTIONS = [
  {
    modelConnectionId: "conn_1",
    label: "Anthropic",
    models: [
      {
        modelId: "claude-sonnet-4-5-20250929",
        name: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        effort: null,
        defaultEffort: null,
        price: { inputPerMTok: 3, outputPerMTok: 15 },
        status: "current" as const,
        recommended: false,
      },
    ],
  },
];

function view(options: { runEnded?: boolean } = {}): SessionView {
  return foldEvents(subagentFixtureEvents(undefined, options));
}

function agentOf(current: SessionView, agentId: string) {
  const agent = current.agents.get(agentId as never);
  if (agent === undefined) {
    throw new Error(`no ${agentId}`);
  }
  return agent;
}

describe("agent-model", () => {
  it("sorts the run's subagents into running and finished, newest first, less the cleared", () => {
    const current = view();
    expect(runningAgents(current).map((agent) => agent.agentId)).toEqual([RUNNING_AGENT]);
    expect(finishedAgents(current, new Set()).map((agent) => agent.agentId)).toEqual([
      FAILED_AGENT,
      DONE_AGENT,
    ]);
    expect(finishedAgents(current, new Set([FAILED_AGENT])).map((a) => a.agentId)).toEqual([
      DONE_AGENT,
    ]);
    // A subagent its ended run took with it is finished, not running.
    expect(runningAgents(view({ runEnded: true }))).toEqual([]);
  });

  it("measures a subagent that never reported its end up to its run's end, not to now", () => {
    // Started nine seconds in; its run was cancelled at twenty with no `agent.completed`.
    const ended = view({ runEnded: true });
    const lost = agentOf(ended, RUNNING_AGENT);
    expect(lost.endedAt).toBeNull();
    expect(agentEndedAt(ended, lost)).toBe("2026-10-04T12:00:20.000Z");
    const anHourLater = Date.parse("2026-10-04T13:00:20.000Z");
    expect(agentElapsedMs(ended, lost, anHourLater)).toBe(11_000);
    // Its own reported end wins over the run's.
    const done = agentOf(ended, DONE_AGENT);
    expect(agentEndedAt(ended, done)).toBe("2026-10-04T12:00:06.000Z");
    expect(agentElapsedMs(ended, done, anHourLater)).toBe(4_000);
    // While its run goes on, the clock is live.
    const current = view();
    const running = agentOf(current, RUNNING_AGENT);
    expect(agentEndedAt(current, running)).toBeNull();
    expect(agentElapsedMs(current, running, Date.parse("2026-10-04T12:00:30.000Z"))).toBe(21_000);
    expect(agentElapsedMs(current, running, 0)).toBe(0);
  });

  it("says what a subagent is doing, what it has spent, and how many calls it made", () => {
    const current = view();
    expect(agentActivity(current, agentOf(current, RUNNING_AGENT))).toBe("Running a command");
    expect(agentActivity(current, agentOf(current, DONE_AGENT))).toBe("Thinking");
    expect(agentTokens(current, agentOf(current, RUNNING_AGENT))).toBe(67_500);
    expect(agentTokens(current, agentOf(current, DONE_AGENT))).toBe(900);
    // While it runs, what its answers spent, cache included, never their context size.
    const running = agentOf(current, RUNNING_AGENT);
    const firstMessage = running.timeline.find((item) => item.kind === "message");
    if (firstMessage?.kind === "message") {
      const messages = new Map(current.messages);
      const message = messages.get(firstMessage.messageId as never);
      messages.set(firstMessage.messageId as never, {
        ...(message as NonNullable<typeof message>),
        usage: {
          usedTokens: 50_000,
          maxTokens: 200_000,
          inputTokens: 10,
          outputTokens: 20,
          cachedInputTokens: 40_000,
          cacheWriteTokens: 100,
          reasoningTokens: 5,
          spent: {
            inputTokens: 30,
            outputTokens: 40,
            cachedInputTokens: 80_000,
            cacheWriteTokens: 200,
            reasoningTokens: 10,
          },
        },
      });
      const withSpent = { ...current, messages } as SessionView;
      const others =
        agentTokens(current, running) -
        (message?.usage?.inputTokens ?? 0) -
        (message?.usage?.outputTokens ?? 0);
      expect(agentTokens(withSpent, { ...running, usage: null })).toBe(others + 80_280);
    }
    // An end that reports nothing, as the session's own does for a lost sandbox, keeps what was seen.
    const seen = { ...running, usage: null };
    const ended = { ...running, usage: { tokens: 0, toolCalls: 0, durationMs: 21_000 } };
    expect(agentTokens(current, ended)).toBe(agentTokens(current, seen));
    expect(agentToolCount(current, ended)).toBe(agentToolCount(current, seen));
    expect(agentToolCount(current, seen)).toBeGreaterThan(0);
    expect(agentToolCount(current, { ...ended, usage: { ...ended.usage, toolCalls: 99 } })).toBe(
      99,
    );
    expect(formatTokens(67_500)).toBe("67.5k tokens");
    expect(formatTokens(250_000)).toBe("250k tokens");
    expect(formatTokens(1)).toBe("1 token");
    expect(formatTokens(820)).toBe("820 tokens");
    expect(formatToolUses(1)).toBe("1 tool use");
    expect(formatToolUses(2)).toBe("2 tool uses");
    expect(runningAgentsLabel(1)).toBe("1 running agent");
    expect(runningAgentsLabel(3)).toBe("3 running agents");
    expect(agentTypeWord("explore")).toBe("Explore");
    expect(agentTypeWord("")).toBe("");
  });

  it("names the model from the workspace's catalog, else by its id", () => {
    const model = { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" };
    expect(modelName(model, CONNECTIONS)).toBe("Claude Sonnet 4.5");
    expect(modelName({ ...model, modelId: "other" }, CONNECTIONS)).toBe("other");
    expect(modelName(model, [{ modelConnectionId: "c", label: "x" }])).toBe(model.modelId);
    expect(modelName(null, CONNECTIONS)).toBeNull();
  });
});
