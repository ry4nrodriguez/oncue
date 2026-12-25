/**
 * `/api/sidebar-preferences`: how a person arranged the sidebar, kept on
 * their account so it follows them to another browser. Every statement names
 * the verified actor's workspace; no route takes a workspace id.
 *
 *   GET /api/sidebar-preferences                    → { preferences }
 *   PUT /api/sidebar-preferences  { preferences }   → { preferences }
 *
 * Both answer the complete object. A PUT replaces the stored object whole
 * with the normalised one: unknown keys dropped, a missing field at its
 * default, and anything of the wrong type or over its bound refused.
 */

import { readBounded } from "../attachments/routes";
import { actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import { authorizeActor } from "../auth/authorize";
import { isPlainObject } from "../broker/providers/adapter";
import { safeJsonParse } from "../json";
import { normaliseSidebarPreferences } from "../sidebar/preferences";
import { readSidebarPreferences, writeSidebarPreferences } from "../sidebar/store";

export type SidebarPreferencesRoute = { readonly kind: "read" } | { readonly kind: "replace" };

const PATH = "/api/sidebar-preferences";

/**
 * Above the largest object the bounds allow (two lists of 200 names of 200
 * characters and 500 ids of 100 come to about 133 KB), so the bounds decide
 * what is refused and this only stops a body nobody could mean.
 */
export const MAX_SIDEBAR_PREFERENCES_BODY_BYTES = 256 * 1024;

export function matchSidebarPreferencesRoute(
  pathname: string,
  method: string,
): SidebarPreferencesRoute | null {
  if (pathname !== PATH) {
    return null;
  }
  if (method === "GET") {
    return { kind: "read" };
  }
  return method === "PUT" ? { kind: "replace" } : null;
}

function invalid(reason: string): Response {
  return Response.json({ error: "invalid_request", reason }, { status: 400 });
}

function tooLarge(): Response {
  return Response.json({ error: "too_large" }, { status: 413 });
}

export async function handleSidebarPreferences(
  route: SidebarPreferencesRoute,
  request: Request,
  env: Env,
  allowlistCache: AllowlistCache,
  now: () => string = () => new Date().toISOString(),
): Promise<Response> {
  const outcome = await authorizeActor(env, request, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: outcome.reason === "unauthenticated" ? 401 : 403 },
    );
  }
  const workspaceId = actorWorkspaceId(outcome.actor);
  if (route.kind === "read") {
    return Response.json({ preferences: await readSidebarPreferences(env.DB, workspaceId) });
  }
  // The declared length refuses early; the bounded read holds when it is
  // absent or untrue.
  if (Number(request.headers.get("content-length") ?? "0") > MAX_SIDEBAR_PREFERENCES_BODY_BYTES) {
    return tooLarge();
  }
  const bytes = await readBounded(request.body, MAX_SIDEBAR_PREFERENCES_BODY_BYTES);
  if (bytes === "too_large") {
    return tooLarge();
  }
  const parsed = safeJsonParse(new TextDecoder().decode(bytes));
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    return invalid("body");
  }
  const normalised = normaliseSidebarPreferences(parsed.value.preferences);
  if (!normalised.ok) {
    return invalid(normalised.reason);
  }
  await writeSidebarPreferences(env.DB, workspaceId, normalised.preferences, now());
  return Response.json({ preferences: normalised.preferences });
}
