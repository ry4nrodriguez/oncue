/**
 * The frames that carry a session's outside tool calls between the bridge and
 * the session object (record 06, "Tool connections"; record 04). The agent
 * calls `connection_tools` or `connection_call` on the bridge's tool server;
 * the bridge sends one `connection.request` with a reference it made, and the
 * object, which alone holds the grant, answers with one `bridge.connection`
 * carrying the same reference. Neither is an event: the call is logged in the
 * object's own table, and the harness's own tool row shows it in the
 * timeline, so an older client sees nothing it does not know.
 *
 * Every parser here is total and hand-written, and checks the frame's size
 * before it parses, because the object runs it on its hot path.
 */

/** What a bridge names on `runtime.connected` when its tool server offers the two connection tools. */
export const CONNECTIONS_CAPABILITY = "connections";

/** The two tools the harness sees, whatever is connected. */
export const CONNECTION_TOOLS_TOOL = "connection_tools";
export const CONNECTION_CALL_TOOL = "connection_call";
export type ConnectionToolName = typeof CONNECTION_TOOLS_TOOL | typeof CONNECTION_CALL_TOOL;

/** How the bridge's request frames start on the wire; nothing else does. */
export const CONNECTION_REQUEST_PREFIX = '{"type":"connection.request"';
/** How the object's answers to the bridge start. */
export const BRIDGE_CONNECTION_PREFIX = '{"type":"bridge.connection"';

export const CONNECTION_LIMITS = {
  /** The tool's arguments as the bridge forwards them, in characters of JSON. */
  maxArgumentChars: 32 * 1024,
  /** The object's answer text: the cut result and OnCue's own words around it. */
  maxAnswerChars: 42_000,
  /** The bridge's reference: its own id, never shown to anyone. */
  maxRefChars: 64,
  /**
   * How long the bridge waits for an answer. A harness drops a call held
   * longer than about a minute, and the Worker gives a read 40 seconds.
   */
  answerTimeoutMs: 50_000,
  /** Calls one session may have open at once. */
  maxInFlight: 4,
  /** Calls one session may make in a rolling minute. */
  maxPerMinute: 30,
  /** Calls one run may make. */
  maxPerRun: 300,
  /** Connections one session may choose. */
  maxChosen: 10,
} as const;

/** Room for the type, reference, and tool name around the arguments. */
const MAX_REQUEST_CHARS = CONNECTION_LIMITS.maxArgumentChars + 512;
/** JSON escaping can double the answer text, plus the frame's own fields. */
const MAX_ANSWER_FRAME_CHARS = CONNECTION_LIMITS.maxAnswerChars * 2 + 512;

const REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface ConnectionRequestFrame {
  readonly type: "connection.request";
  readonly ref: string;
  readonly tool: ConnectionToolName;
  /** Whatever the harness sent, still unchecked: the Worker checks it. */
  readonly arguments: unknown;
  /** The arguments' size as sent, so the object can refuse without measuring again. */
  readonly argumentChars: number;
}

export interface BridgeConnectionFrame {
  readonly type: "bridge.connection";
  readonly ref: string;
  readonly text: string;
  readonly isError: boolean;
}

type Fields = Record<string, unknown>;

function fieldsOf(raw: string, maxChars: number): Fields | null {
  if (raw.length > maxChars) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

export function isConnectionRef(value: unknown): value is string {
  return typeof value === "string" && REF_PATTERN.test(value);
}

/** A bridge frame starting with `CONNECTION_REQUEST_PREFIX`, or null. */
export function parseConnectionRequest(raw: string): ConnectionRequestFrame | null {
  const fields = fieldsOf(raw, MAX_REQUEST_CHARS);
  if (fields === null || fields.type !== "connection.request" || !isConnectionRef(fields.ref)) {
    return null;
  }
  if (fields.tool !== CONNECTION_TOOLS_TOOL && fields.tool !== CONNECTION_CALL_TOOL) {
    return null;
  }
  const args = fields.arguments ?? {};
  const argumentChars = JSON.stringify(args).length;
  if (argumentChars > CONNECTION_LIMITS.maxArgumentChars) {
    return null;
  }
  return {
    type: "connection.request",
    ref: fields.ref,
    tool: fields.tool,
    arguments: args,
    argumentChars,
  };
}

export function encodeConnectionRequest(
  frame: Omit<ConnectionRequestFrame, "type" | "argumentChars">,
): string {
  return JSON.stringify({
    type: "connection.request",
    ref: frame.ref,
    tool: frame.tool,
    arguments: frame.arguments,
  });
}

/** The bridge's reading of a `bridge.connection` frame, or null. */
export function parseBridgeConnection(raw: string): BridgeConnectionFrame | null {
  const fields = fieldsOf(raw, MAX_ANSWER_FRAME_CHARS);
  if (
    fields === null ||
    fields.type !== "bridge.connection" ||
    !isConnectionRef(fields.ref) ||
    typeof fields.text !== "string" ||
    fields.text.length > CONNECTION_LIMITS.maxAnswerChars ||
    typeof fields.isError !== "boolean"
  ) {
    return null;
  }
  return { type: "bridge.connection", ref: fields.ref, text: fields.text, isError: fields.isError };
}

/** The object's answer. Text past the limit is cut, never sent whole. */
export function encodeBridgeConnection(frame: Omit<BridgeConnectionFrame, "type">): string {
  return JSON.stringify({
    type: "bridge.connection",
    ref: frame.ref,
    text: frame.text.slice(0, CONNECTION_LIMITS.maxAnswerChars),
    isError: frame.isError,
  });
}

/** What a session chose for one outside connection. Reads only are offered whichever is chosen. */
export type ConnectionAccess = "read" | "read_write";

export interface SessionConnectionChoice {
  readonly connectionId: string;
  readonly access: ConnectionAccess;
}

const CONNECTION_ID = /^tc_[A-Za-z0-9_-]{1,80}$/;

/**
 * A list of choices from a client, or null when any entry is malformed, an
 * id repeats, or there are too many. An empty list turns every connection off.
 */
export function parseConnectionChoices(value: unknown): SessionConnectionChoice[] | null {
  if (!Array.isArray(value) || value.length > CONNECTION_LIMITS.maxChosen) {
    return null;
  }
  const seen = new Set<string>();
  const choices: SessionConnectionChoice[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return null;
    }
    const { connectionId, access } = entry as Fields;
    if (
      typeof connectionId !== "string" ||
      !CONNECTION_ID.test(connectionId) ||
      seen.has(connectionId) ||
      (access !== "read" && access !== "read_write")
    ) {
      return null;
    }
    seen.add(connectionId);
    choices.push({ connectionId, access });
  }
  return choices;
}
