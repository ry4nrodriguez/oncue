import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_AGENT_HOOK_ID,
  CLAUDE_SECRET_TOOL,
  CLAUDE_STANDING_INSTRUCTIONS,
  CLAUDE_VERSION,
} from "./claude";
import {
  AGENT_START_HOLD_SECONDS,
  CLAUDE_PENDING_SESSION,
  claudeContent,
  claudeQuestionAnswer,
  createClaudeClient,
} from "./claude-client";
import type { LineChannel } from "./codex-client";
import { setConnectionsOffered } from "./connection-offer";
import type { RuntimeEvent } from "./normalize";
import type { PromptTurn } from "./runtime";

// These tests read the lists and instructions of a deployment with connections on;
// `connection-offer.test.ts` holds what a deployment with them off gets.
beforeEach(() => setConnectionsOffered(true));
afterEach(() => setConnectionsOffered(false));

/** A fake Claude Code on the other end of the runtime host: it answers each control request as the test says. */
class FakeClaude {
  readonly sent: Array<Record<string, unknown>> = [];
  private lineHandler: ((line: string) => void) | null = null;
  private closeHandler: (() => void) | null = null;
  answers: Record<string, (request: Record<string, unknown>) => Record<string, unknown>> = {
    initialize: () => ({ commands: [], models: [], account: {}, claude_code_version: "2.1.311" }),
    get_binary_version: () => ({ version: "2.1.290" }),
    set_model: () => ({}),
    interrupt: () => ({}),
    stop_task: () => ({}),
  };
  failures: Record<string, string> = {};

  readonly channel: LineChannel = {
    send: (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      this.sent.push(message);
      if (message.type !== "control_request") {
        return;
      }
      const id = message.request_id as string;
      const request = message.request as Record<string, unknown>;
      const subtype = request.subtype as string;
      const failure = this.failures[subtype];
      if (failure !== undefined) {
        queueMicrotask(() =>
          this.push({
            type: "control_response",
            response: { subtype: "error", request_id: id, error: failure },
          }),
        );
        return;
      }
      const answer = this.answers[subtype];
      if (answer !== undefined) {
        queueMicrotask(() =>
          this.push({
            type: "control_response",
            response: { subtype: "success", request_id: id, response: answer(request) },
          }),
        );
      }
    },
    onLine: (handler) => {
      this.lineHandler = handler;
    },
    onClose: (handler) => {
      this.closeHandler = handler;
    },
    close: () => {
      this.closeHandler?.();
    },
  };

  push(message: unknown): void {
    this.lineHandler?.(typeof message === "string" ? message : JSON.stringify(message));
  }

  close(): void {
    this.closeHandler?.();
  }

  controls(subtype: string): Array<Record<string, unknown>> {
    return this.sent.filter(
      (message) =>
        message.type === "control_request" &&
        (message.request as Record<string, unknown>).subtype === subtype,
    );
  }

  users(): Array<Record<string, unknown>> {
    return this.sent.filter((message) => message.type === "user");
  }

  responses(): Array<Record<string, unknown>> {
    return this.sent.filter((message) => message.type === "control_response");
  }
}

const TURN: PromptTurn = {
  conversation: null,
  title: "OnCue run run_1",
  text: "Fix it",
  model: { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" },
  effort: "high",
};

function setup(options: { readonly connect?: boolean; readonly timeoutMs?: number } = {}) {
  let messages = 0;
  const claude = new FakeClaude();
  const client = createClaudeClient({
    connect: () => Promise.resolve(options.connect === false ? null : claude.channel),
    readFile: (path) =>
      path === "/att/a.png"
        ? Promise.resolve(new Uint8Array([1, 2, 3]))
        : Promise.reject(new Error("missing")),
    ...(options.timeoutMs === undefined ? {} : { requestTimeoutMs: options.timeoutMs }),
    now: () => 5,
    newMessageId: () => `msg_${++messages}`,
  });
  return { claude, client };
}

function collect(client: ReturnType<typeof createClaudeClient>) {
  const events: RuntimeEvent[] = [];
  const controller = new AbortController();
  const ended = client.subscribe(4099, (event) => events.push(event), controller.signal);
  return { events, ended, stop: () => controller.abort() };
}

describe("health", () => {
  it("initializes the control protocol once and reports the version its answer names", async () => {
    const { claude, client } = setup();
    expect(await client.health(4099)).toEqual({ kind: "healthy", version: "2.1.311" });
    expect(await client.health(4099)).toEqual({ kind: "healthy", version: "2.1.311" });
    expect(claude.controls("initialize")).toHaveLength(1);
    expect(claude.controls("get_binary_version")).toEqual([]);
  });

  it("registers OnCue's hook on every subagent start, held as long as a card can wait, and asks for each subagent's words", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    expect(claude.controls("initialize")[0]?.request).toEqual({
      subtype: "initialize",
      hooks: {
        PreToolUse: [
          {
            matcher: "Agent",
            hookCallbackIds: [CLAUDE_AGENT_HOOK_ID],
            timeout: AGENT_START_HOLD_SECONDS,
          },
        ],
      },
      forwardSubagentText: true,
      appendSystemPrompt: CLAUDE_STANDING_INSTRUCTIONS,
    });
    // Longer than the ten minutes a start's card waits for the user.
    // Longer than the one-hour keep-alive, and than a sandbox lives.
    expect(AGENT_START_HOLD_SECONDS).toBeGreaterThan(24 * 60 * 60);
  });

  it("asks the binary for its version only when initialize's answer names none", async () => {
    const { claude, client } = setup();
    claude.answers.initialize = () => ({ commands: [], models: [], account: {} });
    expect(await client.health(4099)).toEqual({ kind: "healthy", version: "2.1.290" });
    expect(claude.controls("get_binary_version")).toHaveLength(1);
  });

  it("keeps the pinned version when neither says, and takes system/init's later", async () => {
    const { claude, client } = setup();
    claude.answers.initialize = () => ({ claude_code_version: 2 });
    claude.failures.get_binary_version = "unknown subtype";
    expect(await client.health(4099)).toEqual({ kind: "healthy", version: CLAUDE_VERSION });
    claude.push({
      type: "system",
      subtype: "init",
      session_id: "s1",
      claude_code_version: "2.1.299",
    });
    expect(await client.health(4099)).toEqual({ kind: "healthy", version: "2.1.299" });
    const silent = setup();
    silent.claude.answers.initialize = () => ({});
    silent.claude.answers.get_binary_version = () => ({});
    expect(await silent.client.health(4099)).toEqual({ kind: "healthy", version: CLAUDE_VERSION });
  });

  it("is not yet while nothing listens, or while initialize fails or goes unanswered", async () => {
    expect(await setup({ connect: false }).client.health(1)).toMatchObject({ kind: "not_yet" });
    const failing = setup();
    failing.claude.failures.initialize = "not ready";
    expect(await failing.client.health(1)).toEqual({ kind: "not_yet", detail: "not ready" });
    const silent = setup({ timeoutMs: 5 });
    delete silent.claude.answers.initialize;
    expect(await silent.client.health(1)).toMatchObject({
      kind: "not_yet",
      detail: expect.stringContaining("no answer"),
    });
  });
});

describe("prompt", () => {
  it("writes the user's message and sends no effort, which the broker writes", async () => {
    const { claude, client } = setup();
    expect(await client.prompt(4099, TURN)).toEqual({
      kind: "held",
      conversation: CLAUDE_PENDING_SESSION,
    });
    expect(claude.users()).toEqual([
      {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Fix it" }] },
        parent_tool_use_id: null,
        session_id: "",
        uuid: "msg_1",
      },
    ]);
    expect(JSON.stringify(claude.sent)).not.toContain("effort");
    expect(claude.controls("set_model")).toEqual([]);
  });

  it("names Claude Code's own session once it said it, and keeps the one it was given before", async () => {
    const { claude, client } = setup();
    expect(await client.prompt(4099, { ...TURN, conversation: "earlier" })).toMatchObject({
      conversation: "earlier",
    });
    claude.push({ type: "system", subtype: "init", session_id: "s1" });
    expect(await client.prompt(4099, TURN)).toEqual({ kind: "held", conversation: "s1" });
    expect(claude.users()[1]?.session_id).toBe("s1");
  });

  it("switches the model when a later run names another, and says so when Claude Code refuses", async () => {
    const { claude, client } = setup();
    await client.prompt(4099, TURN);
    await client.prompt(4099, {
      ...TURN,
      model: { provider: "anthropic", modelId: "claude-opus-5-5" },
    });
    expect(claude.controls("set_model").map((message) => message.request)).toEqual([
      { subtype: "set_model", model: "claude-opus-5-5" },
    ]);
    claude.failures.set_model = "model not available";
    expect(
      await client.prompt(4099, { ...TURN, model: { provider: "anthropic", modelId: "other" } }),
    ).toEqual({ kind: "refused", detail: "claude refused the prompt: model not available" });
  });

  it("is refused when Claude Code is not ready", async () => {
    expect(await setup({ connect: false }).client.prompt(1, TURN)).toMatchObject({
      kind: "refused",
      detail: expect.stringContaining("claude is not ready"),
    });
  });
});

describe("claudeContent", () => {
  it("puts the attached images Claude Code can read after the text, and leaves out what it cannot", async () => {
    const content = await claudeContent(
      {
        ...TURN,
        files: [
          { type: "file", mime: "image/png", url: "file:///att/a.png", filename: "a.png" },
          { type: "file", mime: "image/png", url: "file:///att/missing.png", filename: "m.png" },
          { type: "file", mime: "text/plain", url: "file:///att/a.txt", filename: "a.txt" },
          { type: "file", mime: "image/png", url: "https://x/a.png", filename: "b.png" },
        ],
      },
      (path) =>
        path === "/att/a.png"
          ? Promise.resolve(new Uint8Array([1, 2, 3]))
          : Promise.reject(new Error("missing")),
    );
    expect(content).toEqual([
      { type: "text", text: "Fix it" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ]);
  });
});

describe("abort", () => {
  it("interrupts, and reports whether Claude Code took it", async () => {
    const { claude, client } = setup();
    expect(await client.abort(4099, "s1")).toBe(false);
    await client.health(4099);
    expect(await client.abort(4099, "s1")).toBe(true);
    // A message sent into the turn is cancelled with it, not run as a turn of its own.
    expect(claude.controls("interrupt").map((sent) => sent.request)).toEqual([
      { subtype: "interrupt", cancel_queued: true },
    ]);
    claude.failures.interrupt = "nothing running";
    expect(await client.abort(4099, "s1")).toBe(false);
  });

  it("stops one running subagent alone with stop_task, and the turn again once it has ended", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const started = {
      type: "system",
      subtype: "task_started",
      task_id: "a1",
      tool_use_id: "toolu_1",
      task_type: "local_agent",
      subagent_type: "Explore",
    };
    // A background shell is a task too, but no subagent: aborting names the turn.
    claude.push({ ...started, task_id: "b1", task_type: "local_bash" });
    claude.push(started);
    expect(await client.abort(4099, "a1")).toBe(true);
    expect(await client.abort(4099, "b1")).toBe(true);
    expect(claude.controls("stop_task").map((sent) => sent.request)).toEqual([
      { subtype: "stop_task", task_id: "a1" },
    ]);
    expect(claude.controls("interrupt")).toHaveLength(1);
    claude.failures.stop_task = "no such task";
    expect(await client.abort(4099, "a1")).toBe(false);
    claude.push({ type: "system", subtype: "task_notification", task_id: "a1", status: "stopped" });
    expect(await client.abort(4099, "a1")).toBe(true);
    expect(claude.controls("interrupt")).toHaveLength(2);
    // A new connection knows no subagent of the old one's.
    claude.push(started);
    claude.close();
    await client.health(4099);
    expect(await client.abort(4099, "a1")).toBe(true);
    expect(claude.controls("interrupt")).toHaveLength(3);
  });
});

describe("a subagent's answers and the provider's counts", () => {
  const started = {
    type: "system",
    subtype: "task_started",
    task_id: "a1",
    tool_use_id: "toolu_agent",
    task_type: "local_agent",
    subagent_type: "Explore",
  };
  const answer = {
    type: "assistant",
    agent_id: "a1",
    message: {
      id: "msg_sub_1",
      usage: { input_tokens: 8, output_tokens: 1, cache_read_input_tokens: 100 },
      content: [{ type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls" } }],
    },
  };
  const results = {
    type: "user",
    agent_id: "a1",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_ls", content: "README.md" }] },
  };
  const counted = {
    messageId: "msg_sub_1",
    inputTokens: 8,
    outputTokens: 377,
    cacheReadTokens: 100,
    cacheWriteTokens: 20,
  };
  const completions = (events: readonly RuntimeEvent[]) =>
    events.filter((event) => event.kind === "message_completed");

  it("completes a subagent's answer with the count the relay hands over, under the subagent", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events, stop } = collect(client);
    claude.push(started);
    claude.push(answer);
    claude.push(results);
    expect(completions(events)).toEqual([]);
    client.noteAnswerUsage?.(counted);
    expect(completions(events)).toEqual([
      {
        kind: "message_completed",
        sessionId: "a1",
        messageId: "msg_sub_1",
        finish: "tool_use",
        usage: { input: 8, output: 377, reasoning: 0, cacheRead: 100, cacheWrite: 20 },
        error: null,
      },
    ]);
    stop();
  });

  it("logs, through the subscriber's log, an answer it had to count from Claude Code's own line", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const events: RuntimeEvent[] = [];
    const logs: string[] = [];
    const controller = new AbortController();
    void client.subscribe(
      4099,
      (event) => events.push(event),
      controller.signal,
      (line) => logs.push(line),
    );
    claude.push(started);
    claude.push(answer);
    claude.push({ type: "result", subtype: "success" });
    expect(completions(events)).toEqual([
      expect.objectContaining({
        messageId: "msg_sub_1",
        usage: { input: 8, output: 1, reasoning: 0, cacheRead: 100, cacheWrite: 0 },
      }),
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("placeholder");
    controller.abort();
  });

  it("forgets a count when the connection it was reported on is gone", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    client.noteAnswerUsage?.(counted);
    claude.close();
    await client.health(4099);
    const { events, stop } = collect(client);
    claude.push(started);
    claude.push(answer);
    claude.push(results);
    // The old connection's count is not this answer's.
    expect(completions(events)).toEqual([]);
    stop();
  });
});

describe("permission prompts", () => {
  const ask = {
    type: "control_request",
    request_id: "perm-1",
    request: {
      subtype: "can_use_tool",
      tool_name: CLAUDE_SECRET_TOOL,
      input: { name: "STRIPE_TEST_KEY" },
      tool_use_id: "toolu_04",
    },
  };

  it("surfaces a can_use_tool as a permission and the call's input, and answers only when told", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events, stop } = collect(client);
    claude.push(ask);
    expect(events).toEqual([
      { kind: "server_connected" },
      {
        kind: "permission_asked",
        requestId: "perm-1",
        permission: "mcp__oncue__secret_request",
        callId: "toolu_04",
        input: { name: "STRIPE_TEST_KEY" },
      },
      {
        kind: "tool_part",
        messageId: "toolu_04",
        part: expect.objectContaining({
          callId: "toolu_04",
          status: "running",
          input: { name: "STRIPE_TEST_KEY" },
        }),
      },
    ]);
    expect(claude.responses()).toEqual([]);
    expect(await client.replyHeld(4099, "perm-1", "once", null)).toBe(true);
    expect(claude.responses().at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm-1",
        response: { behavior: "allow", updatedInput: { name: "STRIPE_TEST_KEY" } },
      },
    });
    expect(await client.replyHeld(4099, "perm-1", "once", null)).toBe(false);
    stop();
  });

  it("denies with the reducer's words, or plain ones", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    claude.push(ask);
    await client.replyHeld(4099, "perm-1", "reject", "OnCue does not answer this kind of request.");
    expect(claude.responses().at(-1)?.response).toMatchObject({
      response: { behavior: "deny", message: "OnCue does not answer this kind of request." },
    });
    claude.push({ ...ask, request_id: "perm-2", request: { subtype: "can_use_tool" } });
    await client.replyHeld(4099, "perm-2", "reject", null);
    expect(claude.responses().at(-1)?.response).toMatchObject({
      request_id: "perm-2",
      response: { behavior: "deny", message: "The user did not allow this." },
    });
  });

  it("lets the main agent's connection calls through at once, and denies a subagent's", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events, stop } = collect(client);
    const call = (requestId: string, tool: string, agent: Record<string, string>) =>
      claude.push({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "can_use_tool",
          tool_name: tool,
          input: { connection: "tc_a" },
          tool_use_id: `toolu_${requestId}`,
          ...agent,
        },
      });
    call("c1", "mcp__oncue__connection_call", {});
    call("c2", "mcp__oncue__connection_tools", { agent_id: "a1" });
    expect(claude.responses()).toEqual([
      {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "c1",
          response: { behavior: "allow", updatedInput: { connection: "tc_a" } },
        },
      },
      {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "c2",
          response: {
            behavior: "deny",
            message: "Subagents cannot use the user's outside connections.",
          },
        },
      },
    ]);
    // Nothing is held for the user, so no card is shown.
    expect(events.filter((event) => event.kind === "permission_asked")).toEqual([]);
    stop();
  });

  it("forwards a subagent's own asks tagged with its task, for the reducer to put on its card", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events, stop } = collect(client);
    claude.push({
      type: "control_request",
      request_id: "sub-bash",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "ls" },
        tool_use_id: "toolu_s",
        agent_id: "a1",
      },
    });
    claude.push({
      type: "control_request",
      request_id: "sub-ask",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [{ question: "Which?", header: "Pick", options: [], multiSelect: false }],
        },
        tool_use_id: "toolu_q",
        agent_id: "a1",
      },
    });
    expect(events.slice(1)).toEqual([
      {
        kind: "permission_asked",
        requestId: "sub-bash",
        permission: "Bash",
        callId: "toolu_s",
        input: { command: "ls" },
        sessionId: "a1",
      },
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ callId: "toolu_s" }),
        sessionId: "a1",
      }),
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ callId: "toolu_q" }),
        sessionId: "a1",
      }),
      expect.objectContaining({ kind: "question_asked", requestId: "sub-ask", sessionId: "a1" }),
    ]);
    expect(claude.responses()).toEqual([]);
    stop();
  });

  describe("a subagent start, held by OnCue's hook", () => {
    const hook = (agentId?: string) => ({
      type: "control_request",
      request_id: "hook-1",
      request: {
        subtype: "hook_callback",
        callback_id: CLAUDE_AGENT_HOOK_ID,
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Agent",
          tool_input: { subagent_type: "Explore", description: "Look", prompt: "Look around." },
          tool_use_id: "toolu_a",
          ...(agentId === undefined ? {} : { agent_id: agentId }),
        },
      },
    });

    it("is asked as a permission under the subagent's type, and allowed through the hook", async () => {
      const { claude, client } = setup();
      await client.health(4099);
      const { events, stop } = collect(client);
      claude.push(hook());
      expect(events.slice(1)).toEqual([
        {
          kind: "permission_asked",
          requestId: "hook-1",
          permission: "Agent",
          callId: "toolu_a",
          patterns: ["Explore"],
          metadata: { description: "Look" },
          input: { subagent_type: "Explore", description: "Look", prompt: "Look around." },
        },
      ]);
      expect(claude.responses()).toEqual([]);
      expect(await client.replyHeld(4099, "hook-1", "once", null)).toBe(true);
      expect(claude.responses()).toEqual([
        {
          type: "control_response",
          response: {
            subtype: "success",
            request_id: "hook-1",
            response: {
              hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
            },
          },
        },
      ]);
      expect(await client.replyHeld(4099, "hook-1", "once", null)).toBe(false);
      stop();
    });

    it("is refused through the hook with the reducer's words, or plain ones", async () => {
      const { claude, client } = setup();
      await client.health(4099);
      claude.push(hook());
      await client.replyHeld(4099, "hook-1", "reject", "A subagent cannot start another subagent.");
      claude.push(hook());
      await client.replyHeld(4099, "hook-1", "reject", null);
      expect(claude.responses().map((sent) => sent.response)).toEqual(
        ["A subagent cannot start another subagent.", "The user did not allow this."].map(
          (reason) => ({
            subtype: "success",
            request_id: "hook-1",
            response: {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: reason,
              },
            },
          }),
        ),
      );
    });

    it("names the subagent that asked, and reads a malformed hook as a nameless start", async () => {
      const { claude, client } = setup();
      await client.health(4099);
      const { events, stop } = collect(client);
      claude.push(hook("a1"));
      claude.push({
        type: "control_request",
        request_id: "hook-2",
        request: { subtype: "hook_callback", callback_id: CLAUDE_AGENT_HOOK_ID, input: 7 },
      });
      expect(events.slice(1)).toEqual([
        expect.objectContaining({ kind: "permission_asked", requestId: "hook-1", sessionId: "a1" }),
        {
          kind: "permission_asked",
          requestId: "hook-2",
          permission: "Agent",
          callId: null,
          patterns: [""],
          metadata: { description: undefined },
          input: {},
        },
      ]);
      stop();
    });
  });

  it("forgets an ask Claude Code withdrew, and refuses a request it does not serve", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events } = collect(client);
    claude.push(ask);
    claude.push({ type: "control_cancel_request", request_id: "perm-1" });
    expect(await client.replyHeld(4099, "perm-1", "once", null)).toBe(false);
    claude.push({
      type: "control_request",
      request_id: "hook-1",
      request: { subtype: "hook_callback" },
    });
    expect(claude.responses()).toEqual([
      {
        type: "control_response",
        response: {
          subtype: "error",
          request_id: "hook-1",
          error: "OnCue does not serve hook_callback",
        },
      },
    ]);
    expect(events.slice(-2)).toEqual([
      { kind: "homeless", wireKind: "control_cancel_request" },
      { kind: "homeless", wireKind: "control_request/hook_callback" },
    ]);
  });
});

describe("subscribe", () => {
  it("opens at once, delivers what arrived before it, then streams mapped events", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    claude.push({
      type: "stream_event",
      event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 3 } } },
    });
    const { events, stop, ended } = collect(client);
    claude.push({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
    });
    claude.push("garbage");
    claude.push({
      type: "control_response",
      response: { subtype: "success", request_id: "nobody" },
    });
    expect(events).toEqual([
      { kind: "server_connected" },
      { kind: "message_started", messageId: "m1", role: "assistant" },
      { kind: "text_delta", messageId: "m1", partId: "m1-0", text: "Hi" },
      { kind: "unknown", wireKind: "garbled", raw: "garbage" },
    ]);
    stop();
    await ended;
  });

  it("ends when the runtime host closes, failing what was waiting, and starts over on the next check", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { ended } = collect(client);
    delete claude.answers.interrupt;
    const aborting = client.abort(4099, "s1");
    claude.close();
    await ended;
    expect(await aborting).toBe(false);
    expect(await client.health(4099)).toMatchObject({ kind: "healthy" });
    expect(claude.controls("initialize")).toHaveLength(2);
  });

  it("returns at once with no connection", async () => {
    const { client } = setup();
    await collect(client).ended;
  });
});

describe("AskUserQuestion", () => {
  const questions = [
    {
      question: "Which database?",
      header: "Database",
      options: [
        { label: "Postgres", description: "Relational" },
        { label: "SQLite", description: "One file" },
      ],
      multiSelect: false,
    },
    {
      question: "Which targets?",
      header: "Targets",
      options: [
        { label: "Web", description: "Browsers" },
        { label: "iOS", description: "Phones" },
      ],
      multiSelect: true,
    },
  ];
  const ask = {
    type: "control_request",
    request_id: "ask-1",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      input: { questions },
      tool_use_id: "toolu_q",
    },
  };

  it("surfaces the ask as a question, with its call's row, and no permission", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events, stop } = collect(client);
    claude.push(ask);
    expect(events.slice(1)).toEqual([
      {
        kind: "tool_part",
        messageId: "toolu_q",
        part: expect.objectContaining({ callId: "toolu_q", tool: "AskUserQuestion" }),
      },
      {
        kind: "question_asked",
        requestId: "ask-1",
        callId: "toolu_q",
        askedCount: 2,
        questions: [
          expect.objectContaining({ text: "Which database?", multiple: false, allowOther: true }),
          expect.objectContaining({ header: "Targets", multiple: true }),
        ],
      },
    ]);
    // A question is never answered through the permission path.
    expect(await client.replyHeld(4099, "ask-1", "once", null)).toBe(false);
    expect(claude.responses()).toEqual([]);
    stop();
  });

  it("answers with the original questions and each answer keyed by its text", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    claude.push(ask);
    expect(
      await client.replyQuestion(4099, "ask-1", {
        kind: "answer",
        answers: [["Postgres"], ["Web", "Android too"]],
      }),
    ).toBe(true);
    expect(claude.responses().at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "ask-1",
        response: {
          behavior: "allow",
          updatedInput: {
            questions,
            answers: { "Which database?": "Postgres", "Which targets?": "Web, Android too" },
          },
        },
      },
    });
    expect(
      await client.replyQuestion(4099, "ask-1", { kind: "dismiss", reason: "dismissed" }),
    ).toBe(false);
  });

  it("says a skipped question was skipped, and denies a dismissal in plain words", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    claude.push(ask);
    await client.replyQuestion(4099, "ask-1", { kind: "answer", answers: [[]] });
    expect(claude.responses().at(-1)?.response).toMatchObject({
      response: {
        updatedInput: {
          answers: { "Which database?": "(skipped)", "Which targets?": "(skipped)" },
        },
      },
    });
    claude.push({ ...ask, request_id: "ask-2" });
    await client.replyQuestion(4099, "ask-2", { kind: "dismiss", reason: "dismissed" });
    expect(claude.responses().at(-1)?.response).toMatchObject({
      request_id: "ask-2",
      response: { behavior: "deny", message: "The user dismissed the question." },
    });
    // A second ask in parallel is told why, not that the user dismissed it.
    claude.push({ ...ask, request_id: "ask-3" });
    await client.replyQuestion(4099, "ask-3", { kind: "dismiss", reason: "one_at_a_time" });
    expect(claude.responses().at(-1)?.response).toMatchObject({
      request_id: "ask-3",
      response: {
        behavior: "deny",
        message: "Only one question can wait at a time; ask again after the first is answered.",
      },
    });
  });

  it("denies an ask it cannot read, and forgets one Claude Code withdrew", async () => {
    const { claude, client } = setup();
    await client.health(4099);
    const { events } = collect(client);
    claude.push({
      ...ask,
      request_id: "ask-bad",
      request: { ...ask.request, input: { questions: "nope" } },
    });
    expect(claude.responses().at(-1)?.response).toMatchObject({
      request_id: "ask-bad",
      response: { behavior: "deny", message: "OnCue could not read the question." },
    });
    claude.push(ask);
    claude.push({ type: "control_cancel_request", request_id: "ask-1" });
    expect(events.at(-1)).toEqual({ kind: "question_settled", requestId: "ask-1" });
    expect(
      await client.replyQuestion(4099, "ask-1", { kind: "dismiss", reason: "dismissed" }),
    ).toBe(false);
  });

  it("skips a question whose text it cannot key an answer by", () => {
    expect(
      claudeQuestionAnswer({ questions: [{ header: "No text" }, { question: "Yes?" }] }, [
        ["a"],
        ["b"],
      ]),
    ).toEqual({
      questions: [{ header: "No text" }, { question: "Yes?" }],
      answers: { "Yes?": "b" },
    });
    expect(claudeQuestionAnswer({}, [])).toEqual({ questions: [], answers: {} });
  });
});

describe("the recorded subagent phases, through the client", () => {
  interface Recorded {
    readonly dir?: "in" | "out";
    readonly message?: Record<string, unknown>;
    readonly marker?: { readonly phase: string };
  }
  const lines = readFileSync(
    fileURLToPath(new URL("../fixtures/claude-session-recorded.jsonl", import.meta.url)),
    "utf8",
  )
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Recorded);

  function phase(name: string): Recorded[] {
    const start = lines.findIndex((line) => line.marker?.phase === name);
    const end = lines.findIndex((line, index) => index > start && line.marker !== undefined);
    return lines.slice(start + 1, end === -1 ? undefined : end);
  }

  /** The last event the reducer acts on; known lines OnCue does not map may follow the result. */
  const lastActedOn = (events: readonly RuntimeEvent[]) =>
    events.filter((event) => event.kind !== "homeless").at(-1);

  /**
   * Plays Claude Code's side of a phase into the client. Each hook answer the
   * recorder sent is given again through `replyHeld`, and must come out as the
   * line Claude Code took; the recorder's own stop is sent where it was.
   */
  async function replay(name: string) {
    const { claude, client } = setup();
    await client.health(4099);
    const { events, stop } = collect(client);
    const sentHooks: Array<Record<string, unknown>> = [];
    for (const line of phase(name)) {
      const message = line.message ?? {};
      if (line.dir === "in") {
        claude.push(message);
        continue;
      }
      const response = message.response as Record<string, unknown> | undefined;
      const inner = response?.response as Record<string, unknown> | undefined;
      const hookOutput = inner?.hookSpecificOutput as Record<string, unknown> | undefined;
      if (message.type === "control_response" && hookOutput !== undefined) {
        const allowed = hookOutput.permissionDecision === "allow";
        const reason = hookOutput.permissionDecisionReason;
        expect(
          await client.replyHeld(
            4099,
            String(response?.request_id),
            allowed ? "once" : "reject",
            typeof reason === "string" ? reason : null,
          ),
        ).toBe(true);
        sentHooks.push(message);
        expect(claude.responses().at(-1)).toEqual(message);
      } else if (message.type === "control_request") {
        const request = message.request as Record<string, unknown>;
        expect(await client.abort(4099, String(request.task_id))).toBe(true);
        expect(claude.controls("stop_task").at(-1)?.request).toEqual(request);
      }
    }
    stop();
    return { events, sentHooks };
  }

  it("subagent: the start is held, allowed, and its task becomes a conversation under the run's", async () => {
    const { events, sentHooks } = await replay("subagent");
    expect(sentHooks).toHaveLength(1);
    const asked = events.filter((event) => event.kind === "permission_asked");
    expect(asked).toEqual([
      expect.objectContaining({
        permission: "Agent",
        patterns: ["Explore"],
        metadata: { description: "Find the README" },
      }),
    ]);
    // The prompt was sent by the recorder, not this client, so the run is still the pending one.
    const created = events.find((event) => event.kind === "session_created");
    expect(created).toMatchObject({
      parentId: CLAUDE_PENDING_SESSION,
      title: "Find the README",
      agent: "Explore",
    });
    const task = created?.kind === "session_created" ? created.sessionId : "";
    const call = asked[0]?.kind === "permission_asked" ? asked[0].callId : null;
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ callId: call, status: "running", childSessionId: task }),
      }),
    );
    // The subagent's own call and answer are its, and nothing of its reaches the run untagged.
    const own = events.filter((event) => event.sessionId === task);
    expect(own).toContainEqual(
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ tool: "Bash", status: "completed" }),
      }),
    );
    expect(own).toContainEqual(
      expect.objectContaining({ kind: "text_part", text: "The README is at README.md." }),
    );
    const settled = events.find(
      (event) =>
        event.kind === "tool_part" &&
        event.sessionId === undefined &&
        event.part.callId === call &&
        event.part.status === "completed",
    );
    expect(settled?.kind === "tool_part" && settled.part.output).toContain("README.md");
    expect(lastActedOn(events)).toEqual({ kind: "session_idle" });
  });

  it("subagent_refused: the hook's refusal ends the call as an error, and no conversation is created", async () => {
    const { events, sentHooks } = await replay("subagent_refused");
    expect(sentHooks).toHaveLength(1);
    expect(events.filter((event) => event.kind === "session_created")).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({
          tool: "Agent",
          status: "error",
          error: expect.stringContaining("The user did not allow this subagent."),
        }),
      }),
    );
    expect(lastActedOn(events)).toEqual({ kind: "session_idle" });
  });

  it("subagent_stopped: stop_task ends that subagent alone, and the primary agent carries on", async () => {
    const { events } = await replay("subagent_stopped");
    const created = events.find((event) => event.kind === "session_created");
    expect(created).toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({
          tool: "Agent",
          status: "error",
          error: "[Request interrupted by user for tool use]",
        }),
      }),
    );
    // The primary agent's own answer after the stop, streamed.
    const words = events.flatMap((event) =>
      event.kind === "text_delta" && event.sessionId === undefined ? [event.text] : [],
    );
    expect(words.join("")).toContain("The subagent was stopped.");
    expect(lastActedOn(events)).toEqual({ kind: "session_idle" });
  });
});
