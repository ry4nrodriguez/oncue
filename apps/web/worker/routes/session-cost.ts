/**
 * `GET /api/sessions/:id/cost`: what the session's model calls cost, as the
 * broker priced each one when it ended (record 06, "Cost"). Apart from the
 * `usage.updated` event, whose strict payload an older client would drop
 * whole if it gained a field; a client reads this when that event moves.
 * Answers `{ cost: null }` for a session with no model calls yet.
 */

import type { AllowlistCache } from "../auth/allowlist";
import { AUTHORIZE_DENIAL_HTTP_STATUS, authorizeSessionRequest } from "../auth/authorize";
import type { SessionCost } from "../session/object/usage-cost";

const SESSION_COST_PATH = /^\/api\/sessions\/([^/]+)\/cost$/;

export function extractCostSessionId(pathname: string): string | null {
  return SESSION_COST_PATH.exec(pathname)?.[1] ?? null;
}

export async function handleSessionCost(
  request: Request,
  env: Env,
  sessionId: string,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  if (request.method !== "GET") {
    return Response.json({ error: "method not allowed" }, { status: 405 });
  }
  const outcome = await authorizeSessionRequest(env, request, sessionId, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: AUTHORIZE_DENIAL_HTTP_STATUS[outcome.reason] },
    );
  }
  let response: Response;
  try {
    const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
    response = await stub.fetch("https://session/internal/cost", { method: "GET" });
  } catch {
    return Response.json({ error: "failed to reach the session object" }, { status: 502 });
  }
  if (!response.ok) {
    return Response.json({ error: "the session object could not read its cost" }, { status: 502 });
  }
  const cost = (await response.json()) as SessionCost | null;
  return Response.json({ cost }, { status: 200, headers: { "cache-control": "no-store" } });
}
