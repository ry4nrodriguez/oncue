/**
 * `GET /api/sessions/:id/files?path=` (record 13): a file at the session's
 * base commit, which the Worker reads from GitHub and names the kind of in
 * `FILE_KIND_HEADER`. A 200's body is the file itself; anything else is a
 * JSON refusal read here. Each app reads the bytes its own way.
 */

/** The Worker's header naming a 200's kind (`FILE_KIND_HEADER` in worker/routes/session-files.ts). */
export const FILE_KIND_HEADER = "x-oncue-file-kind";

export type SessionFileKind = "text" | "image" | "binary";

export type SessionFileRefusal =
  | { readonly kind: "too_large"; readonly size: number | null }
  | { readonly kind: "not_found" }
  | { readonly kind: "not_a_file" }
  | { readonly kind: "reconnect_github" }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Where a file at the base commit is read, or downloaded whole. Pure. */
export function sessionFilePath(sessionId: string, path: string, download = false): string {
  const query = `path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;
  return `/api/sessions/${encodeURIComponent(sessionId)}/files?${query}`;
}

/** A 200's kind from its header; a header this build does not know is binary, never shown as text. Pure. */
export function sessionFileKind(header: string | null): SessionFileKind {
  return header === "text" || header === "image" ? header : "binary";
}

/** A refusal in the Worker's words, for any status but 200. Pure. Never throws. */
export function parseSessionFileRefusal(status: number, body: unknown): SessionFileRefusal {
  const error = isRecord(body) ? body.error : undefined;
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  if (status === 413) {
    const size = isRecord(body) && typeof body.size === "number" ? body.size : null;
    return { kind: "too_large", size };
  }
  if (status === 404 && error === "not_found") {
    return { kind: "not_found" };
  }
  if (status === 422) {
    return { kind: "not_a_file" };
  }
  if (error === "github_reverification_required") {
    return { kind: "reconnect_github" };
  }
  return { kind: "unavailable" };
}
