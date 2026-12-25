/**
 * `POST /api/sessions/:id/preview/ticket` (record 09, "Previews"): a single-use
 * link to the session's running app, on the sandbox's own tunnel host. The
 * link is used at once and never stored: it works once, for a minute.
 */

export type PreviewMode = "frame" | "tab";

export type PreviewTicketRefusal =
  | "no_sandbox"
  | "sandbox_starting"
  | "preview_unsupported"
  | "rate_limited"
  | "bridge_unavailable";

export type PreviewTicketResult =
  | { readonly kind: "issued"; readonly url: string; readonly generation: number }
  | { readonly kind: "refused"; readonly reason: PreviewTicketRefusal }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

const REFUSALS: readonly string[] = [
  "no_sandbox",
  "sandbox_starting",
  "preview_unsupported",
  "rate_limited",
  "bridge_unavailable",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parsePreviewTicketResponse(status: number, body: unknown): PreviewTicketResult {
  if (status === 200 && isRecord(body)) {
    const { url, generation } = body;
    if (
      typeof url === "string" &&
      /^https?:\/\/[^/]+\/__oncue\/enter\?ticket=/.test(url) &&
      typeof generation === "number"
    ) {
      return { kind: "issued", url, generation };
    }
    return { kind: "unreachable" };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  const error = isRecord(body) ? body.error : undefined;
  return typeof error === "string" && REFUSALS.includes(error)
    ? { kind: "refused", reason: error as PreviewTicketRefusal }
    : { kind: "unreachable" };
}

/** A path as the relay takes it: absolute, with anything outside printable ASCII encoded. */
export function previewPath(input: string): string {
  const trimmed = input.trim();
  const absolute = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  // A second leading slash would read as another host.
  return encodeURI(absolute.replace(/^\/+/, "/")).replace(/\\/g, "%5C");
}
