/**
 * The browser's `fetch` calls for `POST /api/sessions/:id/preview/ticket`
 * (record 09, "Previews"). Each answer is read by the parser in
 * `@oncue/client`.
 */

import {
  type PreviewMode,
  type PreviewTicketResult,
  parsePreviewTicketResponse,
} from "@oncue/client";

export async function requestPreviewTicket(
  sessionId: string,
  mode: PreviewMode,
  path: string,
): Promise<PreviewTicketResult> {
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/preview/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode, path }),
    });
    const body: unknown = await response.json().catch(() => null);
    return parsePreviewTicketResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}
