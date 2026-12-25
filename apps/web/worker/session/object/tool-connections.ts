// A session's outside connections in its object (record 06, "Tool
// connections"). The sandbox's bridge sends one `connection.request` for each
// `connection_tools` or `connection_call`; the object checks the frame came
// from this generation's negotiated bridge, holds the session to its limits,
// and has the connections module answer, which alone opens a grant and asks
// the vendor. The answer goes back on the same socket. No event is stored:
// the harness's own tool row shows the call, and a row here logs it.
//
// The session's choice of connections is set by its owner through a route,
// never by the sandbox, and only connections that were active in the owner's
// workspace when chosen are stored. Each call checks the connection again.

import {
  CONNECTION_LIMITS,
  type ConnectionRequestFrame,
  encodeBridgeConnection,
  parseConnectionRequest,
  type SessionConnectionChoice,
} from "@oncue/protocol";
import { toolConnectionDeps } from "../../connections/deps";
import {
  type CallRecord,
  callForSession,
  describeTools,
  type ToolAnswer,
} from "../../connections/session-calls";
import type { ConnectionDeps } from "../../connections/store";
import type { SessionHost } from "./host";
import type { BridgeAttachment } from "./types";

/** The newest calls the log keeps; older ones are deleted as new ones land. */
export const KEPT_CALL_ROWS = 1000;
const MINUTE_MS = 60_000;

/** What the object keeps of its calls between frames: memory alone, lost on eviction. */
export class ConnectionMemory {
  inFlight = 0;
  /** When each of the last minute's admitted calls began. */
  admitted: number[] = [];
}

export interface ConnectionCallDeps {
  /** The connections module's deps, or null when the keyring cannot open a grant. */
  readonly makeDeps: (env: Env) => Promise<ConnectionDeps | null>;
  readonly nowMs: () => number;
}

const DEFAULT_DEPS: ConnectionCallDeps = {
  makeDeps: toolConnectionDeps,
  nowMs: () => Date.now(),
};

function generationOfBridge(host: SessionHost, ws: WebSocket): number | null {
  const tag = host.objectCtx.getTags(ws).find((candidate) => candidate.startsWith("gen:"));
  const generation = tag === undefined ? Number.NaN : Number(tag.slice(4));
  return Number.isInteger(generation) ? generation : null;
}

/** The session's chosen connections, read by their own small table. */
export function readConnectionChoices(host: SessionHost): SessionConnectionChoice[] {
  return host.objectCtx.storage.sql
    .exec<{ connection_id: string; access: "read" | "read_write" }>(
      "SELECT connection_id, access FROM session_tool_connection ORDER BY connection_id LIMIT ?",
      CONNECTION_LIMITS.maxChosen,
    )
    .toArray()
    .map((row) => ({ connectionId: row.connection_id, access: row.access }));
}

/**
 * Replaces the session's choice. The route has already checked each id is an
 * active connection in the owner's workspace and the list is within bounds.
 */
export function writeConnectionChoices(
  host: SessionHost,
  choices: readonly SessionConnectionChoice[],
  nowIso: string,
): void {
  const sql = host.objectCtx.storage.sql;
  host.objectCtx.storage.transactionSync(() => {
    sql.exec("DELETE FROM session_tool_connection");
    for (const choice of choices.slice(0, CONNECTION_LIMITS.maxChosen)) {
      sql.exec(
        "INSERT INTO session_tool_connection (connection_id, access, chosen_at) VALUES (?, ?, ?)",
        choice.connectionId,
        choice.access,
        nowIso,
      );
    }
  });
}

function logCall(host: SessionHost, runId: string, record: CallRecord, nowMs: number): void {
  const sql = host.objectCtx.storage.sql;
  const id = sql
    .exec<{ id: number }>(
      "INSERT INTO tool_connection_call (run_id, called_at, connection_id, provider, tool, outcome, result_chars, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      runId,
      new Date(nowMs).toISOString(),
      record.connectionId,
      record.provider,
      record.tool,
      record.outcome,
      record.resultChars,
      record.durationMs,
    )
    .one().id;
  // By key range, so the bound costs the row it removes and no scan.
  sql.exec("DELETE FROM tool_connection_call WHERE id <= ?", id - KEPT_CALL_ROWS);
}

type Admission =
  | { readonly kind: "admitted"; readonly runId: string; readonly workspaceId: string }
  | { readonly kind: "refused"; readonly text: string };

/** The session's limits, checked before any outside work: in flight, per minute, per run. */
function admit(host: SessionHost, generation: number, nowMs: number): Admission | null {
  const memory = host.connectionMemory;
  const session = host.readSession();
  // A frame from an older generation's socket is dropped, as a stale bridge's frames are.
  if (session === null || session.sandboxGeneration !== generation) {
    return null;
  }
  if (session.state !== "active" || session.currentRunId === null) {
    return { kind: "refused", text: "Not called: this session has no run under way." };
  }
  if (memory.inFlight >= CONNECTION_LIMITS.maxInFlight) {
    return {
      kind: "refused",
      text: `Not called: at most ${CONNECTION_LIMITS.maxInFlight} connection calls may be open at once.`,
    };
  }
  memory.admitted = memory.admitted.filter((at) => nowMs - at < MINUTE_MS);
  if (memory.admitted.length >= CONNECTION_LIMITS.maxPerMinute) {
    return {
      kind: "refused",
      text: `Not called: at most ${CONNECTION_LIMITS.maxPerMinute} connection calls a minute. Wait a minute before calling again.`,
    };
  }
  const sql = host.objectCtx.storage.sql;
  const runId = session.currentRunId;
  const used =
    sql
      .exec<{ admitted: number }>(
        "SELECT admitted FROM run_connection_call_count WHERE run_id = ?",
        runId,
      )
      .toArray()[0]?.admitted ?? 0;
  if (used >= CONNECTION_LIMITS.maxPerRun) {
    return {
      kind: "refused",
      text: `Not called: this run has made ${CONNECTION_LIMITS.maxPerRun} connection calls, the most one run may. Tell the user.`,
    };
  }
  sql.exec(
    "INSERT INTO run_connection_call_count (run_id, admitted) VALUES (?, 1) ON CONFLICT (run_id) DO UPDATE SET admitted = admitted + 1",
    runId,
  );
  memory.admitted.push(nowMs);
  return { kind: "admitted", runId, workspaceId: session.workspaceId };
}

function argsOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function answerFor(
  host: SessionHost,
  frame: ConnectionRequestFrame,
  admitted: { readonly runId: string; readonly workspaceId: string },
  deps: ConnectionCallDeps,
): Promise<ToolAnswer> {
  const connectionDeps = await deps.makeDeps(host.objectEnv);
  if (connectionDeps === null) {
    return { text: "Not called: OnCue cannot reach connections right now.", isError: true };
  }
  const chosen = readConnectionChoices(host);
  const enabledSetting = host.objectEnv.ONCUE_CONNECTIONS;
  if (frame.tool === "connection_tools") {
    return describeTools(connectionDeps, {
      workspaceId: admitted.workspaceId,
      enabledSetting,
      chosen,
      args: frame.arguments,
    });
  }
  const args = argsOf(frame.arguments);
  const result = await callForSession(connectionDeps, {
    workspaceId: admitted.workspaceId,
    enabledSetting,
    chosen,
    connection: args.connection,
    tool: args.tool,
    arguments: args.arguments,
    argumentBytes: JSON.stringify(args.arguments ?? {}).length,
  });
  if (result.record !== null) {
    logCall(host, admitted.runId, result.record, deps.nowMs());
  }
  return result.answer;
}

/**
 * A `connection.request` from a bridge socket. Checked before any row is
 * read: the frame parses, the socket's bridge negotiated, and it has a
 * generation tag. The answer is sent on the same socket when it is still open.
 */
export async function handleConnectionRequest(
  host: SessionHost,
  ws: WebSocket,
  raw: string,
  deps: ConnectionCallDeps = DEFAULT_DEPS,
): Promise<void> {
  const attachment = ws.deserializeAttachment() as BridgeAttachment | null;
  const generation = generationOfBridge(host, ws);
  const frame = parseConnectionRequest(raw);
  if (attachment?.negotiated !== true || generation === null || frame === null) {
    return;
  }
  const admission = admit(host, generation, deps.nowMs());
  if (admission === null) {
    return;
  }
  let answer: ToolAnswer;
  if (admission.kind === "refused") {
    answer = { text: admission.text, isError: true };
  } else {
    host.connectionMemory.inFlight += 1;
    try {
      answer = await answerFor(host, frame, admission, deps);
    } catch {
      // Nothing from the failure is passed on: it could name a vendor detail.
      answer = { text: "The call failed inside OnCue. Try once more.", isError: true };
    } finally {
      host.connectionMemory.inFlight -= 1;
    }
  }
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(encodeBridgeConnection({ ref: frame.ref, text: answer.text, isError: answer.isError }));
  }
}
