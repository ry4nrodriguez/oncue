/**
 * An ACP agent's `session/update` notifications as `RuntimeEvent`s. Pure but
 * for the clock: one mapper per agent connection, holding what the wire
 * leaves implicit, which is when an assistant message starts and ends, and
 * each tool call's state between its partial updates.
 *
 * ACP has no message boundaries of its own: a message starts with the first
 * chunk or tool call after the last one ended, or when a chunk names a new
 * `messageId`, and ends with the turn (`endTurn`). Events of a conversation
 * other than the run's own carry its `sessionId`, so the reducer routes a
 * subagent's events to the subagent (`subagents.ts`). Reasoning text is never
 * shown, and token usage comes from the relay instead of `usage_update`, so
 * both are dropped here on purpose.
 */

import { LIMITS } from "@oncue/protocol";
import type { RuntimeEvent, TodoItem, ToolPart, ToolStatus } from "../normalize";
import { acpToolName } from "./asks";

/** Tool calls remembered per conversation; past it the oldest settled one is forgotten. */
export const MAX_TRACKED_TOOL_CALLS = 512;
/** Conversations remembered per connection: the run's own and its subagents'. */
export const MAX_TRACKED_SESSIONS = 64;
/** Raw text kept from an update the mapper does not know, for the debug row. */
const RAW_CHARS = 2_000;

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A `ToolPart` input, bounded as every other harness's parser bounds one. */
function boundedInput(raw: unknown): Readonly<Rec> {
  const input = asRecord(raw) ?? (raw === undefined || raw === null ? {} : { value: raw });
  const text = JSON.stringify(input);
  if (text.length <= LIMITS.inlineJsonChars) {
    return input;
  }
  return { truncated: true, preview: text.slice(0, LIMITS.summaryTextChars) };
}

const STATUS: Readonly<Record<string, ToolStatus>> = {
  pending: "pending",
  in_progress: "running",
  completed: "completed",
  failed: "error",
};

function isTerminal(status: ToolStatus): boolean {
  return status === "completed" || status === "error";
}

/** The text a tool call's content carries: its text blocks, joined. Diffs and terminals are not text. */
function contentText(content: unknown): string | null {
  if (!Array.isArray(content)) {
    return null;
  }
  const texts: string[] = [];
  for (const entry of content) {
    const record = asRecord(entry);
    const block = asRecord(record?.content);
    if (record?.type === "content" && block?.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.length === 0 ? null : texts.join("\n");
}

/** The paths a tool call's diffs change. */
function diffPaths(content: unknown): readonly string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const paths: string[] = [];
  for (const entry of content) {
    const record = asRecord(entry);
    const path = str(record?.path);
    if (record?.type === "diff" && path !== null) {
      paths.push(path);
    }
  }
  return paths;
}

function outputOf(update: Rec): string | null {
  return typeof update.rawOutput === "string" ? update.rawOutput : contentText(update.content);
}

interface TrackedTool {
  readonly messageId: string;
  readonly part: ToolPart;
}

interface SessionState {
  /** The assistant message open now, and the agent's own id for it when it gave one. */
  open: { readonly messageId: string; readonly wireId: string | null } | null;
  /** Messages whose reasoning was already reported, so it is reported once. */
  readonly thoughts: Set<string>;
  readonly tools: Map<string, TrackedTool>;
}

export interface AcpUpdateMapper {
  /** The run's own conversation; events of any other carry their `sessionId`. */
  setRoot(sessionId: string | null): void;
  /** One `session/update`'s events. */
  update(sessionId: string, update: unknown): RuntimeEvent[];
  /**
   * A tool call the agent holds for permission, as a tool row with the call's
   * input, since the request may arrive before any `tool_call` update.
   */
  heldCall(sessionId: string, toolCall: Rec): RuntimeEvent[];
  /** A conversation's turn ended with `stopReason`: its open message completes and it goes idle. */
  endTurn(sessionId: string, stopReason: string | null): RuntimeEvent[];
  /** Its open message completes, and another prompt continues the turn. */
  endMessage(sessionId: string, stopReason: string | null): RuntimeEvent[];
  /** Forgets everything: the agent's connection ended. */
  reset(): void;
}

export function createAcpUpdateMapper(now: () => number = Date.now): AcpUpdateMapper {
  let root: string | null = null;
  let nextMessage = 1;
  const sessions = new Map<string, SessionState>();
  const subagents = new Set<string>();

  function stateOf(sessionId: string): SessionState {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = [...sessions.keys()].find((id) => id !== root);
        if (oldest !== undefined) {
          sessions.delete(oldest);
        }
      }
      state = { open: null, thoughts: new Set(), tools: new Map() };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function tag(sessionId: string, events: RuntimeEvent[]): RuntimeEvent[] {
    return sessionId === root ? events : events.map((event) => ({ ...event, sessionId }));
  }

  /** The open message, or a new one when none is open or the agent named another. */
  function message(state: SessionState, wireId: string | null, events: RuntimeEvent[]): string {
    if (state.open !== null && (wireId === null || state.open.wireId === wireId)) {
      return state.open.messageId;
    }
    if (state.open !== null) {
      events.push(completed(state.open.messageId, null));
    }
    const messageId = `acp_msg_${nextMessage++}`;
    state.open = { messageId, wireId };
    events.push({ kind: "message_started", messageId, role: "assistant" });
    return messageId;
  }

  function completed(messageId: string, finish: string | null): RuntimeEvent {
    return { kind: "message_completed", messageId, finish, usage: null, error: null };
  }

  function remember(state: SessionState, callId: string, tracked: TrackedTool): void {
    state.tools.delete(callId);
    if (state.tools.size >= MAX_TRACKED_TOOL_CALLS) {
      const settled = [...state.tools].find(([, tool]) => isTerminal(tool.part.status));
      state.tools.delete(settled?.[0] ?? [...state.tools.keys()][0] ?? callId);
    }
    state.tools.set(callId, tracked);
  }

  function toolEvents(sessionId: string, update: Rec, events: RuntimeEvent[]): void {
    const callId = str(update.toolCallId);
    if (callId === null) {
      events.push({ kind: "homeless", wireKind: "tool_call/without_id" });
      return;
    }
    const state = stateOf(sessionId);
    const known = state.tools.get(callId);
    const messageId = known?.messageId ?? message(state, null, events);
    const before = known?.part;
    const status = STATUS[str(update.status) ?? ""] ?? before?.status ?? "pending";
    const output = outputOf(update) ?? before?.output ?? null;
    const at = now();
    const part: ToolPart = {
      callId,
      tool: before?.tool ?? acpToolName(update),
      status,
      title: str(update.title) ?? before?.title ?? null,
      input: "rawInput" in update ? boundedInput(update.rawInput) : (before?.input ?? {}),
      output: status === "error" ? null : output,
      error: status === "error" ? (output ?? "the tool call failed") : null,
      exitCode: null,
      startedAtMs: before?.startedAtMs ?? at,
      endedAtMs: isTerminal(status) ? (before?.endedAtMs ?? at) : null,
    };
    remember(state, callId, { messageId, part });
    events.push({ kind: "tool_part", messageId, part });
    if (status === "completed" && before?.status !== "completed") {
      for (const path of diffPaths(update.content)) {
        events.push({ kind: "file_edited", path });
      }
    }
  }

  function chunk(sessionId: string, update: Rec, events: RuntimeEvent[], thought: boolean): void {
    const content = asRecord(update.content);
    const kind = thought ? "agent_thought_chunk" : "agent_message_chunk";
    if (content?.type !== "text" || typeof content.text !== "string") {
      events.push({ kind: "homeless", wireKind: `${kind}/${str(content?.type) ?? "unknown"}` });
      return;
    }
    const state = stateOf(sessionId);
    const messageId = message(state, str(update.messageId), events);
    if (thought) {
      if (!state.thoughts.has(messageId)) {
        state.thoughts.add(messageId);
        events.push({ kind: "reasoning", messageId, partId: `${messageId}_thought` });
      }
      return;
    }
    events.push({ kind: "text_delta", messageId, partId: `${messageId}_text`, text: content.text });
  }

  function todos(entries: unknown): TodoItem[] {
    const items: TodoItem[] = [];
    for (const [index, entry] of (Array.isArray(entries) ? entries : []).entries()) {
      const record = asRecord(entry);
      const content = str(record?.content);
      const status = record?.status;
      if (
        content !== null &&
        (status === "pending" || status === "in_progress" || status === "completed")
      ) {
        items.push({ id: `plan_${index + 1}`, content, status });
      }
    }
    return items;
  }

  function subagent(parentId: string, update: Rec, events: RuntimeEvent[]): void {
    const childId = str(update.sessionId);
    if (childId === null || childId === parentId) {
      events.push({ kind: "homeless", wireKind: "subagent_update/without_child" });
      return;
    }
    if (!subagents.has(childId) && subagents.size < MAX_TRACKED_SESSIONS) {
      subagents.add(childId);
      events.push({
        kind: "session_created",
        sessionId: childId,
        parentId,
        title: str(update.title) ?? "subagent",
        agent: null,
      });
    }
    if (asRecord(update.state)?.state === "idle") {
      events.push(...endTurn(childId, null));
    }
  }

  function endMessage(sessionId: string, stopReason: string | null): RuntimeEvent[] {
    const state = stateOf(sessionId);
    if (state.open === null) {
      return [];
    }
    const event = completed(state.open.messageId, stopReason);
    state.open = null;
    return tag(sessionId, [event]);
  }

  function endTurn(sessionId: string, stopReason: string | null): RuntimeEvent[] {
    return [...endMessage(sessionId, stopReason), ...tag(sessionId, [{ kind: "session_idle" }])];
  }

  return {
    setRoot(sessionId) {
      root = sessionId;
    },

    update(sessionId, raw) {
      const update = asRecord(raw);
      const kind = str(update?.sessionUpdate);
      const events: RuntimeEvent[] = [];
      if (update === null || kind === null) {
        return [
          {
            kind: "unknown",
            wireKind: "session/update",
            raw: JSON.stringify(raw ?? null).slice(0, RAW_CHARS),
          },
        ];
      }
      switch (kind) {
        case "agent_message_chunk":
          chunk(sessionId, update, events, false);
          break;
        case "agent_thought_chunk":
          chunk(sessionId, update, events, true);
          break;
        case "tool_call":
        case "tool_call_update":
          toolEvents(sessionId, update, events);
          break;
        case "plan":
          events.push({ kind: "todos", items: todos(update.entries) });
          break;
        case "plan_update": {
          const plan = asRecord(update.plan);
          if (plan?.type === "items") {
            events.push({ kind: "todos", items: todos(plan.entries) });
          } else {
            events.push({ kind: "homeless", wireKind: "plan_update/markdown" });
          }
          break;
        }
        case "plan_removed":
          events.push({ kind: "todos", items: [] });
          break;
        case "subagent_update":
          subagent(sessionId, update, events);
          break;
        // The user's own words replayed, the relay's usage instead of the
        // agent's, and the agent's menus, modes, titles, and notices: none has
        // a place in OnCue's events.
        case "user_message_chunk":
        case "usage_update":
        case "available_commands_update":
        case "current_mode_update":
        case "config_option_update":
        case "session_info_update":
        case "notice":
        case "compaction_update":
        case "compaction_summary_chunk":
        case "session_message":
        case "session_message_chunk":
          events.push({ kind: "homeless", wireKind: kind });
          break;
        default:
          events.push({
            kind: "unknown",
            wireKind: `session/update/${kind}`,
            raw: JSON.stringify(update).slice(0, RAW_CHARS),
          });
      }
      return tag(sessionId, events);
    },

    heldCall(sessionId, toolCall) {
      const events: RuntimeEvent[] = [];
      toolEvents(sessionId, toolCall, events);
      return tag(sessionId, events);
    },

    endTurn,
    endMessage,

    reset() {
      root = null;
      sessions.clear();
      subagents.clear();
    },
  };
}
