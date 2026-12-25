/**
 * `/api/limits`: a workspace's limits (records 06 and 09). The session object
 * reads them from D1 when a run starts, so a change reaches each session at
 * its next run.
 *
 *   GET /api/limits                                          the amounts in force
 *   PUT /api/limits/spend  { warnCents, pauseCents }         model spend per session
 */

import { actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import { authorizeActor } from "../auth/authorize";
import { isPlainObject } from "../broker/providers/adapter";
import { safeJsonParse } from "../json";
import { readWorkspaceLimits, writeWorkspaceSpendLimits } from "../limits/store";
import { isValidSpendLimits } from "../session/spend";

export type LimitsRoute = { readonly kind: "read" } | { readonly kind: "set_spend" };

const BASE = "/api/limits";

export function matchLimitsRoute(pathname: string, method: string): LimitsRoute | null {
  if (pathname === BASE && method === "GET") {
    return { kind: "read" };
  }
  if (pathname === `${BASE}/spend` && method === "PUT") {
    return { kind: "set_spend" };
  }
  return null;
}

export async function handleLimits(
  route: LimitsRoute,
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
  if (route.kind === "set_spend") {
    const parsed = safeJsonParse(await request.text());
    const body = parsed.ok && isPlainObject(parsed.value) ? parsed.value : null;
    const spend = {
      warnCents: body?.warnCents,
      pauseCents: body?.pauseCents,
    };
    if (
      body === null ||
      Object.keys(body).length !== 2 ||
      typeof spend.warnCents !== "number" ||
      typeof spend.pauseCents !== "number" ||
      !isValidSpendLimits({ warnCents: spend.warnCents, pauseCents: spend.pauseCents })
    ) {
      return Response.json({ error: "invalid_request", reason: "spend" }, { status: 400 });
    }
    await writeWorkspaceSpendLimits(
      env.DB,
      workspaceId,
      { warnCents: spend.warnCents, pauseCents: spend.pauseCents },
      now(),
    );
  }
  return Response.json(await readWorkspaceLimits(env.DB, workspaceId));
}
