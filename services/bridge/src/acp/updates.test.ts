import { LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { createAcpUpdateMapper, MAX_TRACKED_SESSIONS, MAX_TRACKED_TOOL_CALLS } from "./updates";

function mapper() {
  let clock = 1_000;
  const mapped = createAcpUpdateMapper(() => clock);
  mapped.setRoot("root");
  return {
    mapped,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

const text = (value: string, messageId?: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: value },
  ...(messageId === undefined ? {} : { messageId }),
});

describe("the ACP update mapper", () => {
  it("opens one assistant message for a turn's chunks and completes it when the turn ends", () => {
    const { mapped } = mapper();
    expect(mapped.update("root", text("Hel"))).toEqual([
      { kind: "message_started", messageId: "acp_msg_1", role: "assistant" },
      { kind: "text_delta", messageId: "acp_msg_1", partId: "acp_msg_1_text", text: "Hel" },
    ]);
    expect(mapped.update("root", text("lo"))).toEqual([
      { kind: "text_delta", messageId: "acp_msg_1", partId: "acp_msg_1_text", text: "lo" },
    ]);
    expect(mapped.endTurn("root", "end_turn")).toEqual([
      {
        kind: "message_completed",
        messageId: "acp_msg_1",
        finish: "end_turn",
        usage: null,
        error: null,
      },
      { kind: "session_idle" },
    ]);
    expect(mapped.endTurn("root", null)).toEqual([{ kind: "session_idle" }]);
    expect(mapped.endMessage("root", null)).toEqual([]);
  });

  it("starts a new message when the agent names another one", () => {
    const { mapped } = mapper();
    mapped.update("root", text("a", "m1"));
    expect(mapped.update("root", text("b", "m1"))).toHaveLength(1);
    expect(mapped.update("root", text("c", "m2"))).toEqual([
      { kind: "message_completed", messageId: "acp_msg_1", finish: null, usage: null, error: null },
      { kind: "message_started", messageId: "acp_msg_2", role: "assistant" },
      { kind: "text_delta", messageId: "acp_msg_2", partId: "acp_msg_2_text", text: "c" },
    ]);
  });

  it("reports reasoning once per message and never its text", () => {
    const { mapped } = mapper();
    const thought = {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "hmm" },
    };
    expect(mapped.update("root", thought)).toEqual([
      { kind: "message_started", messageId: "acp_msg_1", role: "assistant" },
      { kind: "reasoning", messageId: "acp_msg_1", partId: "acp_msg_1_thought" },
    ]);
    expect(mapped.update("root", thought)).toEqual([]);
  });

  it("drops content that is not text", () => {
    const { mapped } = mapper();
    expect(
      mapped.update("root", { sessionUpdate: "agent_message_chunk", content: { type: "image" } }),
    ).toEqual([{ kind: "homeless", wireKind: "agent_message_chunk/image" }]);
    expect(mapped.update("root", { sessionUpdate: "agent_thought_chunk" })).toEqual([
      { kind: "homeless", wireKind: "agent_thought_chunk/unknown" },
    ]);
  });

  it("follows a tool call through its updates, keeping what each one leaves out", () => {
    const { mapped, tick } = mapper();
    expect(
      mapped.update("root", {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "Run ls",
        kind: "execute",
        status: "pending",
        rawInput: { command: "ls" },
      }),
    ).toEqual([
      { kind: "message_started", messageId: "acp_msg_1", role: "assistant" },
      {
        kind: "tool_part",
        messageId: "acp_msg_1",
        part: {
          callId: "c1",
          tool: "execute",
          status: "pending",
          title: "Run ls",
          input: { command: "ls" },
          output: null,
          error: null,
          exitCode: null,
          startedAtMs: 1_000,
          endedAtMs: null,
        },
      },
    ]);
    tick(500);
    expect(
      mapped.update("root", {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: "a" } },
          { type: "content", content: { type: "image" } },
          { type: "content", content: { type: "text", text: "b" } },
          { type: "diff", path: "/workspace/x.ts", oldText: "", newText: "y" },
          { type: "diff" },
          { type: "terminal", terminalId: "t" },
        ],
      }),
    ).toEqual([
      {
        kind: "tool_part",
        messageId: "acp_msg_1",
        part: {
          callId: "c1",
          tool: "execute",
          status: "completed",
          title: "Run ls",
          input: { command: "ls" },
          output: "a\nb",
          error: null,
          exitCode: null,
          startedAtMs: 1_000,
          endedAtMs: 1_500,
        },
      },
      { kind: "file_edited", path: "/workspace/x.ts" },
    ]);
    // A repeated completion reports no edit again and keeps its end.
    tick(500);
    const again = mapped.update("root", {
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
    });
    expect(again).toEqual([
      expect.objectContaining({
        part: expect.objectContaining({ output: "a\nb", endedAtMs: 1_500 }),
      }),
    ]);
  });

  it("reports a failed call's output as its error, and a string raw output as its output", () => {
    const { mapped } = mapper();
    const failed = mapped.update("root", {
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      name: "Shell",
      status: "failed",
      rawInput: "ls -la",
      rawOutput: "permission denied",
    });
    expect(failed.at(-1)).toMatchObject({
      part: {
        tool: "Shell",
        status: "error",
        output: null,
        error: "permission denied",
        input: { value: "ls -la" },
      },
    });
    const bare = mapped.update("root", {
      sessionUpdate: "tool_call",
      toolCallId: "c2",
      status: "failed",
    });
    expect(bare.at(-1)).toMatchObject({
      part: { tool: "tool", error: "the tool call failed", input: {} },
    });
    const running = mapped.update("root", {
      sessionUpdate: "tool_call_update",
      toolCallId: "c3",
      status: "in_progress",
      rawInput: null,
      rawOutput: "partial",
    });
    expect(running.at(-1)).toMatchObject({
      part: { status: "running", output: "partial", input: {} },
    });
    const odd = mapped.update("root", {
      sessionUpdate: "tool_call_update",
      toolCallId: "c4",
      status: "weird",
      content: "x",
    });
    expect(odd.at(-1)).toMatchObject({ part: { status: "pending", output: null } });
  });

  it("bounds a call's input to the protocol's inline limit", () => {
    const { mapped } = mapper();
    const big = "x".repeat(LIMITS.inlineJsonChars + 1);
    const events = mapped.update("root", {
      sessionUpdate: "tool_call",
      toolCallId: "c",
      rawInput: { big },
    });
    expect(events.at(-1)).toMatchObject({
      part: {
        input: { truncated: true, preview: `{"big":"${big}`.slice(0, LIMITS.summaryTextChars) },
      },
    });
  });

  it("drops a tool call with no id", () => {
    const { mapped } = mapper();
    expect(mapped.update("root", { sessionUpdate: "tool_call" })).toEqual([
      { kind: "homeless", wireKind: "tool_call/without_id" },
    ]);
  });

  it(`remembers at most ${MAX_TRACKED_TOOL_CALLS} calls a conversation, forgetting a settled one first`, () => {
    const { mapped } = mapper();
    mapped.update("root", {
      sessionUpdate: "tool_call",
      toolCallId: "open",
      status: "pending",
      title: "kept",
    });
    mapped.update("root", {
      sessionUpdate: "tool_call",
      toolCallId: "done",
      status: "completed",
      title: "gone",
    });
    for (let index = 0; index < MAX_TRACKED_TOOL_CALLS - 1; index += 1) {
      mapped.update("root", {
        sessionUpdate: "tool_call",
        toolCallId: `c${index}`,
        status: "pending",
      });
    }
    const kept = mapped.update("root", { sessionUpdate: "tool_call_update", toolCallId: "open" });
    expect(kept.at(-1)).toMatchObject({ part: { title: "kept" } });
    const forgotten = mapped.update("root", {
      sessionUpdate: "tool_call_update",
      toolCallId: "done",
    });
    expect(forgotten.at(-1)).toMatchObject({ part: { title: null, status: "pending" } });
  });

  it("forgets the oldest call when every remembered one is still open", () => {
    const { mapped } = mapper();
    mapped.update("root", { sessionUpdate: "tool_call", toolCallId: "first", title: "first" });
    for (let index = 0; index < MAX_TRACKED_TOOL_CALLS; index += 1) {
      mapped.update("root", { sessionUpdate: "tool_call", toolCallId: `c${index}` });
    }
    const first = mapped.update("root", { sessionUpdate: "tool_call_update", toolCallId: "first" });
    expect(first.at(-1)).toMatchObject({ part: { title: null } });
  });

  it("shows a call held for permission as a pending row", () => {
    const { mapped } = mapper();
    expect(
      mapped.heldCall("root", { toolCallId: "c", kind: "read", rawInput: { path: "a" } }).at(-1),
    ).toMatchObject({
      kind: "tool_part",
      part: { callId: "c", tool: "read", status: "pending", input: { path: "a" } },
    });
  });

  it("reports the agent's plan as the run's todos", () => {
    const { mapped } = mapper();
    const entries = [
      { content: "one", priority: "high", status: "pending" },
      { content: "two", priority: "low", status: "in_progress" },
      { content: "three", priority: "low", status: "completed" },
      { content: "", priority: "low", status: "pending" },
      { content: "four", priority: "low", status: "blocked" },
      "junk",
    ];
    const items = [
      { id: "plan_1", content: "one", status: "pending" },
      { id: "plan_2", content: "two", status: "in_progress" },
      { id: "plan_3", content: "three", status: "completed" },
    ];
    expect(mapped.update("root", { sessionUpdate: "plan", entries })).toEqual([
      { kind: "todos", items },
    ]);
    expect(mapped.update("root", { sessionUpdate: "plan", entries: "x" })).toEqual([
      { kind: "todos", items: [] },
    ]);
    expect(
      mapped.update("root", {
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "p", entries },
      }),
    ).toEqual([{ kind: "todos", items }]);
    expect(
      mapped.update("root", {
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId: "p", markdown: "#" },
      }),
    ).toEqual([{ kind: "homeless", wireKind: "plan_update/markdown" }]);
    expect(mapped.update("root", { sessionUpdate: "plan_removed", planId: "p" })).toEqual([
      { kind: "todos", items: [] },
    ]);
  });

  it("drops what has no place in OnCue's events, and shows what it has never seen", () => {
    const { mapped } = mapper();
    for (const kind of [
      "user_message_chunk",
      "usage_update",
      "available_commands_update",
      "current_mode_update",
      "config_option_update",
      "session_info_update",
      "notice",
      "compaction_update",
      "compaction_summary_chunk",
      "session_message",
      "session_message_chunk",
    ]) {
      expect(mapped.update("root", { sessionUpdate: kind })).toEqual([
        { kind: "homeless", wireKind: kind },
      ]);
    }
    expect(mapped.update("root", { sessionUpdate: "future_thing", a: 1 })).toEqual([
      {
        kind: "unknown",
        wireKind: "session/update/future_thing",
        raw: '{"sessionUpdate":"future_thing","a":1}',
      },
    ]);
    expect(mapped.update("root", "nope")).toEqual([
      { kind: "unknown", wireKind: "session/update", raw: '"nope"' },
    ]);
    expect(mapped.update("root", undefined)).toEqual([
      { kind: "unknown", wireKind: "session/update", raw: "null" },
    ]);
  });

  it("reports a subagent as a child conversation once, tags its events, and idles it when it stops", () => {
    const { mapped } = mapper();
    const started = {
      sessionUpdate: "subagent_update",
      sessionId: "kid",
      state: { state: "running" },
    };
    expect(mapped.update("root", started)).toEqual([
      {
        kind: "session_created",
        sessionId: "kid",
        parentId: "root",
        title: "subagent",
        agent: null,
      },
    ]);
    expect(mapped.update("root", started)).toEqual([]);
    expect(mapped.update("kid", text("hi"))).toEqual([
      { kind: "message_started", messageId: "acp_msg_1", role: "assistant", sessionId: "kid" },
      {
        kind: "text_delta",
        messageId: "acp_msg_1",
        partId: "acp_msg_1_text",
        text: "hi",
        sessionId: "kid",
      },
    ]);
    expect(
      mapped.update("root", {
        sessionUpdate: "subagent_update",
        sessionId: "kid",
        state: { state: "idle" },
      }),
    ).toEqual([
      {
        kind: "message_completed",
        messageId: "acp_msg_1",
        finish: null,
        usage: null,
        error: null,
        sessionId: "kid",
      },
      { kind: "session_idle", sessionId: "kid" },
    ]);
    expect(mapped.update("root", { sessionUpdate: "subagent_update" })).toEqual([
      { kind: "homeless", wireKind: "subagent_update/without_child" },
    ]);
    expect(mapped.update("root", { sessionUpdate: "subagent_update", sessionId: "root" })).toEqual([
      { kind: "homeless", wireKind: "subagent_update/without_child" },
    ]);
  });

  it(`remembers at most ${MAX_TRACKED_SESSIONS} conversations, never forgetting the run's own`, () => {
    const { mapped } = mapper();
    mapped.update("root", text("root text"));
    for (let index = 0; index < MAX_TRACKED_SESSIONS + 1; index += 1) {
      mapped.update("root", { sessionUpdate: "subagent_update", sessionId: `kid${index}` });
      mapped.update(`kid${index}`, text("x"));
    }
    // The run's own message is still open.
    expect(mapped.update("root", text("more"))).toEqual([
      expect.objectContaining({ kind: "text_delta", messageId: "acp_msg_1" }),
    ]);
    // Past the bound no new child is announced.
    expect(
      mapped.update("root", {
        sessionUpdate: "subagent_update",
        sessionId: `kid${MAX_TRACKED_SESSIONS + 5}`,
      }),
    ).toEqual([]);
  });

  it("forgets everything on reset", () => {
    const { mapped } = mapper();
    mapped.update("root", text("a"));
    mapped.reset();
    // With no root, every conversation's events are tagged.
    expect(mapped.update("root", text("b"))[0]).toMatchObject({
      kind: "message_started",
      sessionId: "root",
    });
  });
});
