/**
 * The usage routes (record 03, "Usage"):
 *
 * - `GET /api/usage?from=YYYY-MM-DD&to=YYYY-MM-DD&group=day|model|harness|session`
 *   reads the caller's own workspace's usage from D1 and wakes no session
 *   object.
 * - `GET /api/sessions/:id/usage` asks the caller's own session for its cost
 *   so far, from its ledger, which is current to the last model call.
 */

import { actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import {
  AUTHORIZE_DENIAL_HTTP_STATUS,
  authorizeActor,
  authorizeSessionRequest,
} from "../auth/authorize";
import type { SessionCostSoFar } from "../session/object/usage";
import { parseUsageQuery, readUsage } from "./read";

export async function handleUsage(
  request: Request,
  env: Env,
  allowlistCache: AllowlistCache,
  now: () => Date = () => new Date(),
): Promise<Response> {
  const outcome = await authorizeActor(env, request, allowlistCache);
  if (outcome.kind === "denied") {
    const status = outcome.reason === "unauthenticated" ? 401 : 403;
    return Response.json({ error: outcome.reason }, { status });
  }
  const query = parseUsageQuery(new URL(request.url), now());
  if (query.kind === "invalid") {
    return Response.json({ error: query.error }, { status: 400 });
  }
  const report = await readUsage(env.DB, actorWorkspaceId(outcome.actor), query.range, query.group);
  return Response.json(report, { status: 200 });
}

const SESSION_USAGE_PATH = /^\/api\/sessions\/([^/]+)\/usage$/;

export function extractSessionUsageId(pathname: string): string | null {
  return SESSION_USAGE_PATH.exec(pathname)?.[1] ?? null;
}

export type ReadSessionCostResult =
  | SessionCostSoFar
  | { readonly kind: "none" }
  | { readonly kind: "unreachable" };

/**
 * A session's cost so far, asked of its object: one Durable Object request,
 * which reads the ledger by key and writes nothing. The caller has already
 * decided the session is its to read.
 */
export async function readSessionCostSoFar(
  env: Pick<Env, "SESSION">,
  sessionId: string,
): Promise<ReadSessionCostResult> {
  try {
    const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
    const response = await stub.fetch("https://session/internal/usage/cost", { method: "GET" });
    if (!response.ok) {
      return { kind: "unreachable" };
    }
    return (await response.json()) as SessionCostSoFar | { readonly kind: "none" };
  } catch {
    return { kind: "unreachable" };
  }
}

export async function handleSessionUsage(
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
  const result = await readSessionCostSoFar(env, sessionId);
  if (result.kind === "unreachable") {
    return Response.json({ error: "failed to reach the session object" }, { status: 502 });
  }
  if (result.kind === "none") {
    return Response.json({ error: "resource_not_found" }, { status: 404 });
  }
  return Response.json(result, { status: 200 });
}
