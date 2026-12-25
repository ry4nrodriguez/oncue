/**
 * `POST /api/sessions/:id/preview/ticket`: the owner asks for a single-use
 * ticket to the live preview of their session's running sandbox (record 09,
 * "Previews"). Body: `{ mode: "frame" | "tab", path }`. The route checks
 * ownership, as every session route does; the object mints the ticket, sends
 * only its hash to the sandbox's relay, and answers once the relay holds it.
 * The answer is the URL to load, on the sandbox's own tunnel host, never on
 * OnCue's origin. The ticket is in nothing but this answer: no log, row, or
 * event holds it.
 *
 * Answers `200 { url, generation, expiresInMs }`, `400` for a body the relay
 * would refuse, `409` for no sandbox, one still starting, or one with no
 * preview, `429` past the object's rate, `503` when the relay did not answer.
 */

import { isFrameAncestor } from "@oncue/protocol";
import type { AllowlistCache } from "../auth/allowlist";
import { AUTHORIZE_DENIAL_HTTP_STATUS, authorizeSessionRequest } from "../auth/authorize";
import {
  isPreviewTicketRequest,
  type PreviewTicketBody,
  type PreviewTicketResult,
} from "../session/object/preview";

const SESSION_PREVIEW_PATH = /^\/api\/sessions\/([^/]+)\/preview\/ticket$/;

export function extractPreviewSessionId(pathname: string): string | null {
  return SESSION_PREVIEW_PATH.exec(pathname)?.[1] ?? null;
}

const REFUSAL_STATUS: Record<Extract<PreviewTicketResult, { kind: "refused" }>["reason"], number> =
  {
    no_sandbox: 409,
    sandbox_starting: 409,
    preview_unsupported: 409,
    rate_limited: 429,
    bridge_unavailable: 503,
  };

export async function handlePreviewTicket(
  request: Request,
  env: Env,
  sessionId: string,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  const outcome = await authorizeSessionRequest(env, request, sessionId, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: AUTHORIZE_DENIAL_HTTP_STATUS[outcome.reason] },
    );
  }
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    parsed = null;
  }
  // The origin that may frame the preview is this Worker's own, never one the body names.
  const appOrigin = new URL(request.url).origin;
  if (!isPreviewTicketRequest(parsed) || !isFrameAncestor(appOrigin)) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const body: PreviewTicketBody = { mode: parsed.mode, path: parsed.path, appOrigin };
  let response: Response;
  try {
    const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
    response = await stub.fetch("https://session/internal/preview-ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return Response.json({ error: "failed to reach the session object" }, { status: 502 });
  }
  if (!response.ok) {
    return Response.json({ error: "the session object rejected the ticket" }, { status: 502 });
  }
  const result = (await response.json()) as PreviewTicketResult;
  if (result.kind === "refused") {
    return Response.json({ error: result.reason }, { status: REFUSAL_STATUS[result.reason] });
  }
  return Response.json(
    { url: result.url, generation: result.generation, expiresInMs: result.expiresInMs },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
}
