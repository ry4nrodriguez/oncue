/**
 * The workspace socket's two frames. One socket per open session list hears
 * that something in the list changed and nothing more: no session id, name, or
 * state crosses it, and the client reads `GET /api/sessions` for the answer.
 * Neither frame is an event. The keepalive texts are the session socket's own.
 */

export const WORKSPACE_SOCKET_PATH = "/ws/workspace";

/**
 * How soon a change is worth a read. `now` is a session that appeared or left,
 * a new name or branch, or a status or "needs you" reason that moved. `soon`
 * is a working run's activity line or its change totals, which move often.
 */
export const LIST_CHANGE_PACES = ["now", "soon"] as const;
export type ListChangePace = (typeof LIST_CHANGE_PACES)[number];

export type WorkspaceFrame =
  /** Sent once on accept: changes from here on are heard, so a read made now misses none. */
  | { readonly type: "workspace.connected" }
  | { readonly type: "workspace.list_changed"; readonly pace: ListChangePace };

export function encodeWorkspaceFrame(frame: WorkspaceFrame): string {
  return JSON.stringify(frame);
}

/** Total: anything that is not one of the two frames is `null`. */
export function parseWorkspaceFrame(raw: unknown): WorkspaceFrame | null {
  if (typeof raw !== "string") {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const { type, pace } = data as Record<string, unknown>;
  if (type === "workspace.connected") {
    return { type };
  }
  // A pace this build does not know is still a change, read at the slower pace.
  return type === "workspace.list_changed" ? { type, pace: pace === "now" ? "now" : "soon" } : null;
}
