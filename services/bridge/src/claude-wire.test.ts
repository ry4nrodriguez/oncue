import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEventJson } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { CLAUDE_DISALLOWED_TOOLS, CLAUDE_RUNTIME, CLAUDE_TOOLS, claudeToolName } from "./claude";
import {
  CLAUDE_HOMELESS,
  createClaudeEventMapper,
  parseClaudeLine,
  REPORTED_USAGE_LIMIT,
  subagentOf,
} from "./claude-wire";
import { advance, emptyNormalizerState, plainUsage, type RuntimeEvent } from "./normalize";
import { bridgeConfig, type Draft, type SequenceCursor, stampDraft } from "./protocol";
import { SECRET_TOOL_NAME } from "./secrets";
import { COMMIT_TOOL_NAME, DESCRIBE_TOOL_NAME, POLICY_TOOL_NAME } from "./tool-server";

/** Claude Code's stdout as the Agent SDK's declarations describe it; not a recording (see the `.meta.json`). */
const FIXTURE = readFileSync(
  fileURLToPath(new URL("../fixtures/claude-stream-json-docs-derived.jsonl", import.meta.url)),
  "utf8",
)
  .split("\n")
  .filter((line) => line !== "");

function clock(): () => number {
  let at = 1_000;
  return () => {
    at += 10;
    return at;
  };
}

function mapAll(lines: readonly string[]): RuntimeEvent[] {
  const mapper = createClaudeEventMapper(clock());
  return lines.flatMap((line) => {
    const parsed = parseClaudeLine(line);
    return parsed.kind === "message" ? [...mapper.events(parsed.type, parsed.record)] : [];
  });
}

describe("parseClaudeLine", () => {
  it("tells the control protocol's three shapes from a message", () => {
    expect(
      parseClaudeLine(
        '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool"}}',
      ),
    ).toEqual({ kind: "control_request", requestId: "r1", request: { subtype: "can_use_tool" } });
    expect(
      parseClaudeLine(
        '{"type":"control_response","response":{"subtype":"success","request_id":"r2","response":{"version":"2"}}}',
      ),
    ).toEqual({
      kind: "control_response",
      requestId: "r2",
      ok: true,
      response: { version: "2" },
      error: null,
    });
    expect(
      parseClaudeLine(
        '{"type":"control_response","response":{"subtype":"error","request_id":"r3","error":"no"}}',
      ),
    ).toMatchObject({ kind: "control_response", ok: false, error: "no", response: {} });
    expect(
      parseClaudeLine(
        '{"type":"control_response","response":{"subtype":"error","request_id":"r4"}}',
      ),
    ).toMatchObject({ error: "error" });
    expect(parseClaudeLine('{"type":"control_cancel_request","request_id":"r5"}')).toEqual({
      kind: "control_cancel",
      requestId: "r5",
    });
    expect(parseClaudeLine('{"type":"result","subtype":"success"}')).toMatchObject({
      kind: "message",
      type: "result",
    });
  });

  it("calls anything malformed garbled, never throwing", () => {
    for (const line of [
      "not json",
      "[]",
      '{"no":"type"}',
      '{"type":"control_request","request":{}}',
      '{"type":"control_request","request_id":"r"}',
      '{"type":"control_response","response":{}}',
      '{"type":"control_cancel_request"}',
    ]) {
      expect(parseClaudeLine(line).kind).toBe("garbled");
    }
  });
});

describe("the documented session, mapped", () => {
  const all = mapAll(FIXTURE);
  // The primary agent's own events; a subagent's carry its task as `sessionId`.
  const events = all.filter((event) => event.sessionId === undefined);

  it("streams text by the Messages API's block index, and does not repeat it from the finished message", () => {
    expect(
      events.filter((event) => event.kind === "text_delta" || event.kind === "text_part"),
    ).toEqual([
      { kind: "text_delta", messageId: "msg_01", partId: "msg_01-1", text: "Running " },
      { kind: "text_delta", messageId: "msg_01", partId: "msg_01-1", text: "the tests." },
      { kind: "text_delta", messageId: "msg_03", partId: "msg_03-0", text: "All 3 passed." },
      { kind: "text_delta", messageId: "msg_05", partId: "msg_05-0", text: "Thanks." },
      { kind: "text_delta", messageId: "msg_06", partId: "msg_06-0", text: "Partial" },
    ]);
  });

  it("drops thinking as reasoning", () => {
    expect(events.filter((event) => event.kind === "reasoning")).toEqual([
      { kind: "reasoning", messageId: "msg_01", partId: "msg_01-0" },
      { kind: "reasoning", messageId: "msg_01", partId: "msg_01-0" },
      { kind: "reasoning", messageId: "msg_01", partId: "msg_01-0" },
      { kind: "reasoning", messageId: "msg_01", partId: "msg_01-a0" },
    ]);
  });

  it("makes each tool call a row from its finished input, settled by its result", () => {
    const tools = events.flatMap((event) => (event.kind === "tool_part" ? [event] : []));
    expect(tools.map((event) => [event.messageId, event.part.callId, event.part.status])).toEqual([
      ["msg_01", "toolu_01", "running"],
      ["msg_01", "toolu_01", "completed"],
      ["msg_02", "toolu_02", "running"],
      ["msg_02", "toolu_02", "completed"],
      ["msg_04", "toolu_04", "running"],
      ["msg_04", "toolu_04", "completed"],
    ]);
    expect(tools[1]?.part).toEqual({
      callId: "toolu_01",
      tool: "Bash",
      title: "npm test",
      input: { command: "npm test", description: "Run the tests" },
      status: "completed",
      output: "3 passed",
      error: null,
      exitCode: null,
      startedAtMs: 1_010,
      endedAtMs: 1_020,
    });
  });

  it("makes TodoWrite's list the plan", () => {
    expect(events.filter((event) => event.kind === "todos")).toEqual([
      {
        kind: "todos",
        items: [
          { id: "todo-0", content: "Run the tests", status: "completed" },
          { id: "todo-1", content: "Report", status: "in_progress" },
        ],
      },
    ]);
  });

  it("completes each streamed message with its stop reason and usage", () => {
    const completed = events.flatMap((event) =>
      event.kind === "message_completed" ? [event] : [],
    );
    expect(completed.map((event) => [event.messageId, event.finish, event.usage])).toEqual([
      ["msg_01", "tool_use", plainUsage(10, 20)],
      ["msg_02", "tool_use", plainUsage(10, 8)],
      ["msg_03", "end_turn", plainUsage(10, 4)],
      ["msg_04", "tool_use", plainUsage(10, 6)],
      ["msg_05", "end_turn", plainUsage(10, 2)],
    ]);
  });

  it("keeps the Messages API's cache counters apart from its input", () => {
    const stream = (event: object) => JSON.stringify({ type: "stream_event", event });
    const usage = {
      input_tokens: 3,
      output_tokens: 1,
      cache_creation_input_tokens: 450,
      cache_read_input_tokens: 9_400,
    };
    const mapped = mapAll([
      stream({ type: "message_start", message: { id: "msg_c", role: "assistant", usage } }),
      stream({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 40 },
      }),
      stream({ type: "message_stop" }),
    ]);
    expect(mapped.find((event) => event.kind === "message_completed")).toMatchObject({
      usage: { input: 3, output: 40, reasoning: 0, cacheRead: 9_400, cacheWrite: 450 },
    });
  });

  it("ends a clean turn idle, an interrupted one as OpenCode's abort, and a failed one with its error", () => {
    expect(
      events.filter((event) => event.kind === "session_idle" || event.kind === "session_error"),
    ).toEqual([
      { kind: "session_idle" },
      { kind: "session_idle" },
      {
        kind: "session_error",
        name: "MessageAbortedError",
        message: "the turn was interrupted",
        status: null,
      },
      { kind: "session_idle" },
      {
        kind: "session_error",
        name: "ClaudeTurnFailed",
        message: "API Error: 401 authentication_error",
        status: 401,
      },
      { kind: "session_idle" },
    ]);
  });

  it("creates a subagent's task as a conversation and maps its lines under it", () => {
    expect(all.find((event) => event.kind === "session_created")).toEqual({
      kind: "session_created",
      sessionId: "a1",
      // Started by another subagent (`parent_task_id`), so never under the run.
      parentId: "a0",
      title: "Explore the repository",
      agent: "general-purpose",
    });
    const own = all.filter((event) => event.sessionId === "a1");
    expect(own.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["message_started", "text_part"]),
    );
    const homeless = events.flatMap((event) => (event.kind === "homeless" ? [event.wireKind] : []));
    expect(homeless).toEqual(
      expect.arrayContaining([
        "system/task_progress",
        "system/task_updated",
        "system/task_notification",
      ]),
    );
  });

  it("keeps only the never-seen system line for the debug channel", () => {
    expect(events.filter((event) => event.kind === "unknown")).toEqual([
      expect.objectContaining({ kind: "unknown", wireKind: "system/brand_new" }),
    ]);
  });
});

describe("createClaudeEventMapper, edge rows", () => {
  const mapper = () => createClaudeEventMapper(clock());

  it("lists every homeless type as homeless", () => {
    const m = mapper();
    for (const key of CLAUDE_HOMELESS) {
      const [type, subtype] = key.split("/");
      const record = subtype === undefined ? { type } : { type, subtype };
      expect(m.events(type as string, record)).toEqual([{ kind: "homeless", wireKind: key }]);
    }
  });

  it("maps a subagent's lines through a mapper of its own, each event tagged by its task", () => {
    const m = createClaudeEventMapper(clock(), () => "ses_root");
    expect(
      m.events("assistant", {
        type: "assistant",
        message: {
          id: "msg_root",
          content: [
            {
              type: "tool_use",
              id: "call_a",
              name: "Agent",
              input: { subagent_type: "Explore", description: "Look", prompt: "Look." },
            },
          ],
        },
      }),
    ).toEqual([
      { kind: "message_started", messageId: "msg_root", role: "assistant" },
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ callId: "call_a", status: "running" }),
      }),
    ]);
    // The task's start names the run's conversation as its parent, and the call its child.
    expect(
      m.events("system", {
        type: "system",
        subtype: "task_started",
        task_id: "t1",
        tool_use_id: "call_a",
        task_type: "local_agent",
        subagent_type: "Explore",
        description: "Look",
      }),
    ).toEqual([
      {
        kind: "session_created",
        sessionId: "t1",
        parentId: "ses_root",
        title: "Look",
        agent: "Explore",
      },
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({
          callId: "call_a",
          status: "running",
          childSessionId: "t1",
        }),
      }),
    ]);
    // A line naming only the call is the call's task's, as one naming the task is.
    for (const line of [{ agent_id: "t1" }, { parent_tool_use_id: "call_a" }]) {
      const events = m.events("assistant", {
        type: "assistant",
        ...line,
        message: { id: `msg_${Object.keys(line)[0]}`, content: [{ type: "text", text: "hi" }] },
      });
      expect(events.every((event) => event.sessionId === "t1")).toBe(true);
    }
    // Another task type, a background shell, is no subagent.
    expect(
      m.events("system", {
        type: "system",
        subtype: "task_started",
        task_id: "b1",
        tool_use_id: "call_b",
        task_type: "local_bash",
      }),
    ).toEqual([{ kind: "homeless", wireKind: "system/task_started" }]);
    expect(subagentOf({ parent_tool_use_id: "toolu_1", agent_id: "a7" })).toBe("a7");
    expect(subagentOf({ parent_tool_use_id: "toolu_1" })).toBeNull();
    expect(subagentOf({ agent_id: 7 })).toBeNull();
  });

  it("knows a nested subagent's task lines without reading them", () => {
    const m = mapper();
    expect(
      m.events("system", {
        type: "system",
        subtype: "task_started",
        task_id: "a2",
        parent_task_id: "a1",
        spawn_depth: 2,
        agent_id: "a1",
      }),
    ).toEqual([{ kind: "homeless", wireKind: "system/task_started" }]);
  });

  it("calls a known type with a shape it cannot read unknown, naming the type", () => {
    const m = mapper();
    expect(m.events("stream_event", {})[0]).toMatchObject({
      kind: "unknown",
      wireKind: "stream_event",
    });
    expect(
      m.events("stream_event", { event: { type: "message_start", message: {} } })[0],
    ).toMatchObject({
      kind: "unknown",
    });
    expect(m.events("stream_event", { event: { type: "message_stop" } })[0]).toMatchObject({
      kind: "unknown",
    });
    expect(m.events("stream_event", { event: { type: "message_delta" } })[0]).toMatchObject({
      kind: "unknown",
    });
    expect(
      m.events("stream_event", { event: { type: "content_block_delta", index: 0 } })[0],
    ).toMatchObject({ kind: "unknown" });
    expect(m.events("stream_event", { event: { type: "future_event" } })[0]).toMatchObject({
      kind: "unknown",
    });
    expect(m.events("assistant", { message: { id: "m" } })[0]).toMatchObject({ kind: "unknown" });
    expect(m.events("user", {})[0]).toMatchObject({ kind: "unknown" });
    expect(m.events("system", {})[0]).toMatchObject({ kind: "unknown", wireKind: "system/" });
    expect(m.events("keep_alive", { type: "keep_alive" })[0]).toMatchObject({
      kind: "unknown",
      wireKind: "keep_alive",
    });
  });

  it("reads a text delta with no text, or a block with no index, as unknown, and a ping as homeless", () => {
    const m = mapper();
    m.events("stream_event", { event: { type: "message_start", message: { id: "m1" } } });
    expect(
      m.events("stream_event", {
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta" } },
      })[0],
    ).toMatchObject({ kind: "unknown" });
    expect(
      m.events("stream_event", { event: { type: "content_block_start", content_block: {} } })[0],
    ).toMatchObject({ kind: "unknown" });
    expect(
      m.events("stream_event", {
        event: { type: "content_block_start", index: 1, content_block: {} },
      }),
    ).toEqual([{ kind: "homeless", wireKind: "stream_event/content_block_start/none" }]);
    expect(m.events("stream_event", { event: { type: "ping" } })).toEqual([
      { kind: "homeless", wireKind: "stream_event/ping" },
    ]);
    // No usage on the start, and none on the delta: no usage on the completion.
    m.events("stream_event", { event: { type: "message_delta", delta: {} } });
    expect(m.events("stream_event", { event: { type: "message_stop" } })).toEqual([
      { kind: "message_completed", messageId: "m1", finish: null, usage: null, error: null },
    ]);
  });

  it("starts a message it never saw stream, and takes its text whole", () => {
    const m = mapper();
    expect(
      m.events("assistant", {
        message: {
          id: "m9",
          content: [
            { type: "text", text: "Whole." },
            { type: "tool_use", id: 7, name: "Bash" },
            { type: "image" },
          ],
        },
      }),
    ).toEqual([
      { kind: "message_started", messageId: "m9", role: "assistant" },
      { kind: "text_part", messageId: "m9", partId: "m9-a0", text: "Whole." },
    ]);
    expect(m.events("assistant", { message: { id: "m9", content: [] } })).toEqual([
      { kind: "homeless", wireKind: "assistant/empty" },
    ]);
  });

  it("settles a failed call with its own text or a plain one, and ignores a result for no known call", () => {
    const m = mapper();
    m.events("assistant", {
      message: {
        id: "m1",
        content: [
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/a.ts" } },
          { type: "tool_use", id: "t2", name: "Grep", input: { pattern: "TODO" } },
        ],
      },
    });
    const settled = m.events("user", {
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "no such file", is_error: true },
          { type: "tool_result", tool_use_id: "t2", content: { odd: true }, is_error: true },
          { type: "tool_result", tool_use_id: "gone", content: "x" },
          { type: "text", text: "not a result" },
        ],
      },
    });
    expect(settled.map((event) => (event.kind === "tool_part" ? event.part : null))).toEqual([
      expect.objectContaining({
        callId: "t1",
        title: "src/a.ts",
        status: "error",
        error: "no such file",
      }),
      expect.objectContaining({
        callId: "t2",
        title: "TODO",
        status: "error",
        error: "the tool failed",
      }),
    ]);
    expect(m.events("user", { message: { content: [{ type: "text" }] } })).toEqual([
      { kind: "homeless", wireKind: "user/other" },
    ]);
  });

  it("titles a fetch by its URL and a tool with nothing to show by its name, and bounds a large input", () => {
    const m = mapper();
    const [, fetch] = m.events("assistant", {
      message: {
        id: "m1",
        content: [{ type: "tool_use", id: "t1", name: "WebFetch", input: { url: "https://x" } }],
      },
    });
    expect(fetch).toMatchObject({ part: { title: "https://x" } });
    const [, bare] = m.events("assistant", {
      message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: "Glob" }] },
    });
    expect(bare).toMatchObject({ part: { title: "Glob", input: {} } });
    const [, big] = m.events("assistant", {
      message: {
        id: "m3",
        content: [
          {
            type: "tool_use",
            id: "t3",
            name: "Write",
            input: { file_path: "a", content: "x".repeat(100_000) },
          },
        ],
      },
    });
    expect(big).toMatchObject({ part: { input: { truncated: true } } });
  });

  it("reads a TodoWrite with no list as no plan, and drops an item it cannot read", () => {
    const m = mapper();
    const events = m.events("assistant", {
      message: {
        id: "m1",
        content: [
          { type: "tool_use", id: "t1", name: "TodoWrite", input: {} },
          {
            type: "tool_use",
            id: "t2",
            name: "TodoWrite",
            input: { todos: [{ content: "a", status: "blocked" }, { status: "pending" }] },
          },
        ],
      },
    });
    expect(events.filter((event) => event.kind === "todos")).toEqual([
      { kind: "todos", items: [] },
    ]);
  });

  it("ends a turn that failed with no words as the result's own subtype", () => {
    const m = mapper();
    expect(m.events("result", { subtype: "error_max_turns", errors: ["too many", 3] })[0]).toEqual({
      kind: "session_error",
      name: "ClaudeTurnFailed",
      message: "too many",
      status: null,
    });
    expect(m.events("result", { subtype: "error_max_budget_usd" })[0]).toMatchObject({
      message: "the turn ended error_max_budget_usd",
    });
    expect(m.events("result", {})[0]).toMatchObject({ message: "the turn ended without a result" });
  });
});

/** One line of the recording: a stream-json message in either direction, or a marker. */
type RecordedLine =
  | { readonly at: string; readonly dir: "in" | "out"; readonly message: Record<string, unknown> }
  | { readonly at: string; readonly marker: { readonly phase: string; readonly note: string } };

const CONFIG = bridgeConfig(
  { sessionId: "sess_1", generation: 1, bootstrapCredential: "boot" },
  "wss://oncue.example",
);

function expectValid(drafts: readonly Draft[]): void {
  const cursor: SequenceCursor = { next: 0 };
  let issued = 0;
  const io = { newEventId: () => `evt_${++issued}`, now: () => "2026-10-24T00:00:00.000Z" };
  for (const made of drafts) {
    const event = stampDraft(CONFIG, cursor, io, made);
    const parsed = parseEventJson(JSON.stringify(event), "sandbox");
    expect(parsed.ok, `${made.type}: ${parsed.ok ? "" : parsed.detail}`).toBe(true);
  }
}

describe("the recorded Claude Code session (scripted model)", () => {
  const lines = readFileSync(
    fileURLToPath(new URL("../fixtures/claude-session-recorded.jsonl", import.meta.url)),
    "utf8",
  )
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordedLine);

  /** Claude Code's own lines, in order, for one phase or all of them. */
  function incoming(phase: string | null): Record<string, unknown>[] {
    let current: string | null = null;
    const found: Record<string, unknown>[] = [];
    for (const line of lines) {
      if ("marker" in line) {
        current = line.marker.phase;
      } else if ((phase === null || current === phase) && line.dir === "in") {
        found.push(line.message);
      }
    }
    return found;
  }

  function eventsOf(phase: string | null): RuntimeEvent[] {
    return mapAll(incoming(phase).map((message) => JSON.stringify(message)));
  }

  /** What the reducer acts on: every event but the known lines OnCue does not map. */
  function actedOn(phase: string | null): RuntimeEvent[] {
    return eventsOf(phase).filter((event) => event.kind !== "homeless");
  }

  const PHASES = ["answer", "edit", "tool", "held", "interrupt", "follow_up"];
  const SUBAGENT_PHASES = ["subagent", "subagent_refused", "subagent_stopped"];
  const init = incoming(null).find(
    (message) => message.type === "system" && message.subtype === "init",
  ) as { tools: string[]; agents: string[]; claude_code_version: string };

  it("was recorded on the pinned Claude Code", () => {
    const meta = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../fixtures/claude-session-recorded.meta.json", import.meta.url)),
        "utf8",
      ),
    ) as { claudeVersion: string };
    expect(meta.claudeVersion).toBe(CLAUDE_RUNTIME.pinnedVersion);
    expect(init.claude_code_version).toBe(CLAUDE_RUNTIME.pinnedVersion);
  });

  it("marks the phases the recorder promised", () => {
    const seen = [
      ...new Set(lines.flatMap((line) => ("marker" in line ? [line.marker.phase] : []))),
    ];
    expect(seen).toEqual(["setup", ...PHASES, ...SUBAGENT_PHASES]);
  });

  it("offers exactly the tools `--tools` names and OnCue's own, loaded up front", () => {
    const oncue = [POLICY_TOOL_NAME, DESCRIBE_TOOL_NAME, COMMIT_TOOL_NAME, SECRET_TOOL_NAME].map(
      claudeToolName,
    );
    // `system/init` still lists `Agent` by its old name; calls and the hook use the new one.
    const listed = CLAUDE_TOOLS.map((tool) => (tool === "Agent" ? "Task" : tool));
    expect([...init.tools].sort()).toEqual([...listed, ...oncue].sort());
    for (const denied of CLAUDE_DISALLOWED_TOOLS) {
      expect(init.tools).not.toContain(denied);
    }
    // No tool-search stand-in for the MCP tools, and nothing that ends the conversation.
    expect(init.tools).not.toContain("ToolSearch");
    expect(init.tools).not.toContain("EndConversation");
  });

  it("knows only Claude Code's built-in agents, none from a repository or home", () => {
    expect([...init.agents].sort()).toEqual(
      ["Explore", "Plan", "claude", "general-purpose", "statusline-setup"].sort(),
    );
  });

  it("marks a line as a subagent's only inside a task Claude Code started for an allowed call", () => {
    for (const phase of [...PHASES, "subagent_refused"]) {
      for (const message of incoming(phase)) {
        expect(message.agent_id, JSON.stringify(message).slice(0, 120)).toBeUndefined();
        expect(message.parent_tool_use_id ?? null).toBeNull();
      }
    }
    for (const phase of ["subagent", "subagent_stopped"]) {
      const own = incoming(phase);
      const started = own.filter(
        (message) => message.type === "system" && message.subtype === "task_started",
      );
      expect(started).toHaveLength(1);
      const task = started[0]?.task_id;
      const call = started[0]?.tool_use_id;
      for (const message of own) {
        if (message.agent_id !== undefined) {
          expect(message.agent_id).toBe(task);
          expect(message.parent_tool_use_id).toBe(call);
        }
      }
    }
  });

  it("writes a subagent's output in the agent's own temporary directory, never the sandbox's `/tmp`", () => {
    const files = incoming(null).flatMap((message) =>
      message.subtype === "task_notification" ? [String(message.output_file)] : [],
    );
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file.startsWith("/home/oncue-agent/.tmp/"), file).toBe(true);
    }
  });

  it("maps every line it holds, or lists it as homeless: zero unknown", () => {
    expect(eventsOf(null).filter((event) => event.kind === "unknown")).toEqual([]);
  });

  it.each(PHASES)("%s: ends idle, and every draft the normalizer makes validates", (phase) => {
    const events = actedOn(phase);
    expect(events.at(-1)).toEqual({ kind: "session_idle" });
    let state = emptyNormalizerState;
    const drafts: Draft[] = [];
    for (const event of events) {
      const next = advance(state, event, {
        nowMs: 10_000,
        newId: () => "id_1",
        runId: "run_1",
        contextWindow: null,
        runtime: CLAUDE_RUNTIME,
      });
      state = next.state;
      drafts.push(...next.drafts);
    }
    expectValid(drafts);
  });

  it("interrupt: cancels the message sent into the turn, so it never runs as a turn of its own", () => {
    const own = incoming("interrupt");
    expect(own.filter((message) => message.type === "result")).toHaveLength(1);
    expect(
      own.some((message) => message.type === "command_lifecycle" && message.state === "cancelled"),
    ).toBe(true);
    expect(actedOn("interrupt").slice(-2)).toEqual([
      expect.objectContaining({ kind: "session_error" }),
      { kind: "session_idle" },
    ]);
  });
});

describe("createClaudeEventMapper, a subagent's answers", () => {
  /** What a subagent's `assistant` line says the answer cost: the output is the stream's first, placeholder count. */
  const LINE_USAGE = {
    input_tokens: 8,
    output_tokens: 1,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 20,
  };
  const fromLine = { input: 8, output: 1, reasoning: 0, cacheRead: 100, cacheWrite: 20 };
  /** What the provider said it cost, as the relay hands it over. */
  const exact = (output: number) => ({
    input: 8,
    output,
    reasoning: 0,
    cacheRead: 100,
    cacheWrite: 20,
  });

  /** A mapper with one subagent per task named, each started by its own `Agent` call, and the notes it made. */
  function withSubagents(...tasks: string[]) {
    const notes: string[] = [];
    const m = createClaudeEventMapper(
      clock(),
      () => "ses_root",
      (line) => notes.push(line),
    );
    m.events("assistant", {
      type: "assistant",
      message: {
        id: "msg_root",
        content: tasks.map((task) => ({
          type: "tool_use",
          id: `call_${task}`,
          name: "Agent",
          input: { subagent_type: "Explore", description: "Look", prompt: "Look." },
        })),
      },
    });
    for (const task of tasks) {
      m.events("system", {
        type: "system",
        subtype: "task_started",
        task_id: task,
        tool_use_id: `call_${task}`,
        task_type: "local_agent",
        subagent_type: "Explore",
        description: "Look",
      });
    }
    return { m, notes };
  }

  const calls = (task: string, id: string, callId: string) => ({
    type: "assistant",
    agent_id: task,
    message: {
      id,
      usage: LINE_USAGE,
      content: [{ type: "tool_use", id: callId, name: "Bash", input: { command: "ls" } }],
    },
  });
  const says = (task: string, id: string, text: string) => ({
    type: "assistant",
    agent_id: task,
    message: { id, usage: LINE_USAGE, content: [{ type: "text", text }] },
  });
  const toolResult = (task: string, callId: string) => ({
    type: "user",
    agent_id: task,
    message: { content: [{ type: "tool_result", tool_use_id: callId, content: "README.md" }] },
  });
  /** The primary agent's `Agent` call settling, which ends the subagent it started. */
  const agentResult = (task: string, usage?: Record<string, number>) => ({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: `call_${task}`, content: "Done." }],
    },
    ...(usage === undefined ? {} : { tool_use_result: { status: "completed", usage } }),
  });
  const completed = (events: readonly RuntimeEvent[]) =>
    events.filter((event) => event.kind === "message_completed");

  it("completes an answer when its tool results arrive, with the provider's count for it", () => {
    const { m, notes } = withSubagents("t1");
    expect(completed(m.events("assistant", calls("t1", "msg_a", "toolu_1")))).toEqual([]);
    // The count is in before the results: the answer waits for what ends it.
    expect(m.answerUsage("msg_a", exact(377))).toEqual([]);
    const events = m.events("user", toolResult("t1", "toolu_1"));
    expect(events).toEqual([
      {
        kind: "message_completed",
        sessionId: "t1",
        messageId: "msg_a",
        finish: "tool_use",
        usage: exact(377),
        error: null,
      },
      expect.objectContaining({
        kind: "tool_part",
        sessionId: "t1",
        part: expect.objectContaining({ callId: "toolu_1", status: "completed" }),
      }),
    ]);
    expect(notes).toEqual([]);
  });

  it("holds an ended answer for a count that comes after its tool results", () => {
    const { m } = withSubagents("t1");
    m.events("assistant", calls("t1", "msg_a", "toolu_1"));
    expect(completed(m.events("user", toolResult("t1", "toolu_1")))).toEqual([]);
    expect(m.answerUsage("msg_a", exact(377))).toEqual([
      {
        kind: "message_completed",
        sessionId: "t1",
        messageId: "msg_a",
        finish: "tool_use",
        usage: exact(377),
        error: null,
      },
    ]);
    // Told again, the count belongs to nothing open.
    expect(m.answerUsage("msg_a", exact(377))).toEqual([]);
  });

  it("completes an answer whose count never came when the next answer starts, from its own line, and says so", () => {
    const { m, notes } = withSubagents("t1");
    m.events("assistant", calls("t1", "msg_a", "toolu_1"));
    m.events("user", toolResult("t1", "toolu_1"));
    const events = m.events("assistant", says("t1", "msg_b", "Found it."));
    expect(events[0]).toEqual({
      kind: "message_completed",
      sessionId: "t1",
      messageId: "msg_a",
      finish: "tool_use",
      usage: fromLine,
      error: null,
    });
    expect(events[1]).toEqual({
      kind: "message_started",
      sessionId: "t1",
      messageId: "msg_b",
      role: "assistant",
    });
    expect(notes).toHaveLength(1);
  });

  it("keeps one answer open across its several lines, and counts it once", () => {
    const { m } = withSubagents("t1");
    m.events("assistant", says("t1", "msg_a", "Looking."));
    expect(completed(m.events("assistant", calls("t1", "msg_a", "toolu_1")))).toEqual([]);
    m.answerUsage("msg_a", exact(40));
    expect(completed(m.events("user", toolResult("t1", "toolu_1")))).toEqual([
      expect.objectContaining({ messageId: "msg_a", finish: "tool_use", usage: exact(40) }),
    ]);
  });

  it("does not open an answer again for a line of it that arrives after it was completed", () => {
    const { m, notes } = withSubagents("t1");
    // A tool that answers before the rest of the answer's lines are read.
    m.events("assistant", calls("t1", "msg_a", "toolu_1"));
    m.events("user", toolResult("t1", "toolu_1"));
    expect(completed(m.answerUsage("msg_a", exact(50)))).toHaveLength(1);
    expect(completed(m.events("assistant", calls("t1", "msg_a", "toolu_2")))).toEqual([]);
    // Nothing is left open: the subagent's end completes nothing, and nothing was counted twice.
    expect(completed(m.events("user", agentResult("t1")))).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("completes the subagent's last answer before its Agent call settles, from the provider's count, else the call's own", () => {
    const { m, notes } = withSubagents("t1", "t2");
    m.events("assistant", says("t1", "msg_a", "Found it."));
    m.answerUsage("msg_a", exact(90));
    const first = m.events("user", agentResult("t1", { input_tokens: 8, output_tokens: 5 }));
    expect(first).toEqual([
      {
        kind: "message_completed",
        sessionId: "t1",
        messageId: "msg_a",
        finish: "end_turn",
        usage: exact(90),
        error: null,
      },
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ callId: "call_t1", status: "completed" }),
      }),
    ]);
    expect(first[1]?.sessionId).toBeUndefined();

    // No count from the relay: the call's own usage is its final answer's, output and all.
    m.events("assistant", says("t2", "msg_b", "Found it."));
    const second = m.events(
      "user",
      agentResult("t2", {
        input_tokens: 8,
        output_tokens: 61,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      }),
    );
    expect(completed(second)).toEqual([
      expect.objectContaining({ sessionId: "t2", messageId: "msg_b", usage: exact(61) }),
    ]);
    expect(notes).toEqual([]);
  });

  it("falls back to the line when the Agent call carries no usage, and to nothing when the line has none either", () => {
    const { m, notes } = withSubagents("t1", "t2");
    m.events("assistant", says("t1", "msg_a", "Stopped."));
    expect(completed(m.events("user", agentResult("t1")))).toEqual([
      expect.objectContaining({ messageId: "msg_a", usage: fromLine }),
    ]);
    expect(notes).toHaveLength(1);
    m.events("assistant", {
      type: "assistant",
      agent_id: "t2",
      message: { id: "msg_b", content: [{ type: "text", text: "Stopped." }] },
    });
    expect(completed(m.events("user", agentResult("t2")))).toEqual([
      expect.objectContaining({ messageId: "msg_b", usage: null }),
    ]);
    expect(notes).toHaveLength(1);
    // A subagent that never answered has nothing to complete.
    const { m: quiet } = withSubagents("t3");
    expect(completed(quiet.events("user", agentResult("t3")))).toEqual([]);
  });

  it("gives two subagents working side by side each its own counts, by the answer's id", () => {
    const { m } = withSubagents("t1", "t2");
    m.events("assistant", calls("t1", "msg_a", "toolu_1"));
    m.events("assistant", calls("t2", "msg_b", "toolu_2"));
    // The second subagent's count is reported first.
    m.answerUsage("msg_b", exact(22));
    m.answerUsage("msg_a", exact(11));
    expect(completed(m.events("user", toolResult("t2", "toolu_2")))).toEqual([
      expect.objectContaining({ sessionId: "t2", messageId: "msg_b", usage: exact(22) }),
    ]);
    expect(completed(m.events("user", toolResult("t1", "toolu_1")))).toEqual([
      expect.objectContaining({ sessionId: "t1", messageId: "msg_a", usage: exact(11) }),
    ]);
  });

  it("completes every answer still open when the turn ends, before the turn's own end", () => {
    const { m } = withSubagents("t1");
    m.events("assistant", calls("t1", "msg_a", "toolu_1"));
    const events = m.events("result", {
      type: "result",
      subtype: "error_during_execution",
      terminal_reason: "aborted_streaming",
    });
    expect(events.map((event) => event.kind)).toEqual([
      "message_completed",
      "session_error",
      "session_idle",
    ]);
    expect(events[0]).toMatchObject({ sessionId: "t1", messageId: "msg_a", usage: fromLine });
    expect(events[1]?.sessionId).toBeUndefined();
  });

  it("leaves the primary agent's answers to their own stream, and forgets a count reported for one", () => {
    const { m } = withSubagents("t1");
    // Reported before the stream names the answer, then after.
    expect(m.answerUsage("msg_main", exact(500))).toEqual([]);
    const start = {
      type: "stream_event",
      event: { type: "message_start", message: { id: "msg_main", usage: LINE_USAGE } },
    };
    m.events("stream_event", start);
    expect(m.answerUsage("msg_main", exact(500))).toEqual([]);
    m.events("stream_event", {
      type: "stream_event",
      event: {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 7 },
      },
    });
    expect(
      m.events("stream_event", { type: "stream_event", event: { type: "message_stop" } }),
    ).toEqual([
      {
        kind: "message_completed",
        messageId: "msg_main",
        finish: "end_turn",
        usage: { input: 8, output: 7, reasoning: 0, cacheRead: 100, cacheWrite: 20 },
        error: null,
      },
    ]);
    // The same answer's whole line, without a stream before it, drops a kept count too.
    expect(m.answerUsage("msg_whole", exact(9))).toEqual([]);
    m.events("assistant", {
      type: "assistant",
      message: { id: "msg_whole", content: [{ type: "text", text: "hi" }] },
    });
    // A subagent's answer with that id would now find no count.
    m.events("assistant", says("t1", "msg_whole", "hi"));
    expect(completed(m.events("user", agentResult("t1")))).toEqual([
      expect.objectContaining({ messageId: "msg_whole", usage: fromLine }),
    ]);
  });

  it("keeps a bounded number of counts nobody has claimed, the oldest going first", () => {
    const { m } = withSubagents("t1");
    for (let index = 0; index <= REPORTED_USAGE_LIMIT; index += 1) {
      m.answerUsage(`msg_${index}`, exact(index + 1));
    }
    // The first was pushed out; the last is still there.
    m.events("assistant", says("t1", "msg_0", "one"));
    expect(
      completed(m.events("assistant", says("t1", `msg_${REPORTED_USAGE_LIMIT}`, "two"))),
    ).toEqual([expect.objectContaining({ messageId: "msg_0", usage: fromLine })]);
    expect(completed(m.events("user", agentResult("t1")))).toEqual([
      expect.objectContaining({
        messageId: `msg_${REPORTED_USAGE_LIMIT}`,
        usage: exact(REPORTED_USAGE_LIMIT + 1),
      }),
    ]);
  });
});
