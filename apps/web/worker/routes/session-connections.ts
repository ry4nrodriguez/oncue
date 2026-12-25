/**
 * Which outside connections a session may use, and what a repository
 * preselects (record 06, "Tool connections").
 *
 * `GET|PUT /api/sessions/:id/connections`: the session's own choice, set by
 * its owner while it runs. Body `{ connections: [{ connectionId, access }] }`;
 * an empty list turns every connection off. The object stores it; the next
 * call reads it, so a change applies to the agent's next call.
 *
 * `GET|PUT /api/repositories/:id/connection-defaults`: what the composer
 * picks for a new session on that repository. Only a preselection; the
 * session gets what the create request names.
 *
 * Each id is checked against the owner's own workspace. A refusal names no
 * other workspace's connection.
 */

import { parseConnectionChoices, type SessionConnectionChoice } from "@oncue/protocol";
import { actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import {
  AUTHORIZE_DENIAL_HTTP_STATUS,
  authorizeActor,
  authorizeSessionRequest,
} from "../auth/authorize";
import {
  checkChoices,
  readRepositoryDefaults,
  writeRepositoryDefaults,
} from "../connections/session-choice";
import { safeJsonParse } from "../json";

const SESSION_CONNECTIONS = /^\/api\/sessions\/([^/]+)\/connections$/;
const REPOSITORY_DEFAULTS = /^\/api\/repositories\/([^/]+)\/connection-defaults$/;

export type SessionConnectionsRoute =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "repository"; readonly repositoryConnectionId: string };

export function matchSessionConnectionsRoute(
  pathname: string,
  method: string,
): SessionConnectionsRoute | null {
  if (method !== "GET" && method !== "PUT") {
    return null;
  }
  const session = SESSION_CONNECTIONS.exec(pathname)?.[1];
  if (session !== undefined) {
    return { kind: "session", sessionId: session };
  }
  const repository = REPOSITORY_DEFAULTS.exec(pathname)?.[1];
  return repository === undefined
    ? null
    : { kind: "repository", repositoryConnectionId: repository };
}

/** The body's choices when well formed, or null. */
async function choicesOf(request: Request): Promise<SessionConnectionChoice[] | null> {
  const parsed = safeJsonParse(await request.text());
  const body =
    parsed.ok && typeof parsed.value === "object" && parsed.value !== null
      ? (parsed.value as { readonly connections?: unknown })
      : null;
  return body === null ? null : parseConnectionChoices(body.connections);
}

function invalid(): Response {
  return Response.json({ error: "invalid_request", reason: "connections" }, { status: 400 });
}

async function handleSession(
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
  let forward: RequestInit = { method: "GET" };
  if (request.method === "PUT") {
    const choices = await choicesOf(request);
    if (choices === null) {
      return invalid();
    }
    const checked = await checkChoices(
      env.DB,
      actorWorkspaceId(outcome.actor),
      env.ONCUE_CONNECTIONS,
      choices,
    );
    if (!checked.ok) {
      return invalid();
    }
    forward = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checked.choices),
    };
  }
  let response: Response;
  try {
    const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
    response = await stub.fetch("https://session/internal/connections", forward);
  } catch {
    return Response.json({ error: "failed to reach the session object" }, { status: 502 });
  }
  if (!response.ok) {
    return Response.json({ error: "the session object refused the choice" }, { status: 502 });
  }
  return Response.json(await response.json(), { headers: { "cache-control": "no-store" } });
}

async function handleRepository(
  request: Request,
  env: Env,
  repositoryConnectionId: string,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  const outcome = await authorizeActor(env, request, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: outcome.reason === "unauthenticated" ? 401 : 403 },
    );
  }
  const workspaceId = actorWorkspaceId(outcome.actor);
  const owned = await env.DB.prepare(
    "SELECT 1 AS found FROM repository_connection WHERE repository_connection_id = ? AND workspace_id = ?",
  )
    .bind(repositoryConnectionId, workspaceId)
    .first<{ found: number }>();
  if (owned === null) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  if (request.method === "PUT") {
    const choices = await choicesOf(request);
    if (choices === null) {
      return invalid();
    }
    const checked = await checkChoices(env.DB, workspaceId, env.ONCUE_CONNECTIONS, choices);
    if (!checked.ok) {
      return invalid();
    }
    await writeRepositoryDefaults(
      env.DB,
      workspaceId,
      repositoryConnectionId,
      checked.choices,
      new Date().toISOString(),
    );
  }
  return Response.json(
    { connections: await readRepositoryDefaults(env.DB, workspaceId, repositoryConnectionId) },
    { headers: { "cache-control": "no-store" } },
  );
}

export function handleSessionConnections(
  route: SessionConnectionsRoute,
  request: Request,
  env: Env,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  return route.kind === "session"
    ? handleSession(request, env, route.sessionId, allowlistCache)
    : handleRepository(request, env, route.repositoryConnectionId, allowlistCache);
}
