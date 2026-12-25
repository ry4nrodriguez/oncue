/**
 * `/api/connections`: the HTTP shell around `worker/connections/`, which makes
 * every decision. Every route but the vendor callback and the client document
 * needs a signed-in, allowlisted person, and works only on that person's own
 * workspace. No response carries a token, a sealed value, or a vendor's text.
 */

import { actorUserId, actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import { authorizeActor } from "../auth/authorize";
import { isPlainObject } from "../broker/providers/adapter";
import { enabledProviders, isProviderEnabled, offeredTools } from "../connections/catalogue";
import { toolConnectionDeps } from "../connections/deps";
import {
  clientDocument,
  finishSignIn,
  receiveCallback,
  type StartOutcome,
  startSignIn,
} from "../connections/flow";
import { type ConnectionDeps, listConnections } from "../connections/store";
import { disconnectConnection, testConnection } from "../connections/vendor-call";
import { safeJsonParse } from "../json";

export type ConnectionsRoute =
  | { readonly kind: "list" }
  | { readonly kind: "client_document" }
  | { readonly kind: "start"; readonly providerId: string }
  | { readonly kind: "callback"; readonly providerId: string }
  | { readonly kind: "finish" }
  | { readonly kind: "test"; readonly connectionId: string }
  | { readonly kind: "disconnect"; readonly connectionId: string };

const ID = "([A-Za-z0-9_-]{1,80})";
const START = new RegExp(`^/api/connections/${ID}/start$`);
const CALLBACK = new RegExp(`^/api/connections/callback/${ID}$`);
const TEST = new RegExp(`^/api/connections/${ID}/test$`);
const ITEM = new RegExp(`^/api/connections/${ID}$`);

export function matchConnectionsRoute(pathname: string, method: string): ConnectionsRoute | null {
  if (pathname === "/api/connections") {
    return method === "GET" ? { kind: "list" } : null;
  }
  if (pathname === "/api/connections/client.json") {
    return method === "GET" ? { kind: "client_document" } : null;
  }
  if (pathname === "/api/connections/finish") {
    return method === "POST" ? { kind: "finish" } : null;
  }
  const callback = CALLBACK.exec(pathname);
  if (callback !== null) {
    return method === "GET" ? { kind: "callback", providerId: callback[1] as string } : null;
  }
  const start = START.exec(pathname);
  if (start !== null) {
    return method === "POST" ? { kind: "start", providerId: start[1] as string } : null;
  }
  const test = TEST.exec(pathname);
  if (test !== null) {
    return method === "POST" ? { kind: "test", connectionId: test[1] as string } : null;
  }
  const item = ITEM.exec(pathname);
  if (item !== null) {
    return method === "DELETE" ? { kind: "disconnect", connectionId: item[1] as string } : null;
  }
  return null;
}

const START_FAILURE: Record<Exclude<StartOutcome["kind"], "started">, number> = {
  unknown_provider: 404,
  not_found: 404,
  bad_return: 400,
  vendor_unreachable: 503,
  vendor_mismatch: 502,
  client_refused: 502,
};

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const parsed = safeJsonParse(await request.text());
  return parsed.ok && isPlainObject(parsed.value) ? parsed.value : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

function unavailable(): Response {
  return Response.json({ error: "connections_unavailable" }, { status: 503 });
}

export async function handleConnections(
  route: ConnectionsRoute,
  request: Request,
  env: Env,
  allowlistCache: AllowlistCache,
  makeDeps: (env: Env) => Promise<ConnectionDeps | null> = toolConnectionDeps,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const enabled = (id: string) => isProviderEnabled(env.ONCUE_CONNECTIONS, id);

  // The vendor fetches the document; it signs in to nothing.
  if (route.kind === "client_document") {
    const providers = enabledProviders(env.ONCUE_CONNECTIONS);
    return providers.length === 0
      ? Response.json({ error: "not_found" }, { status: 404 })
      : Response.json(clientDocument(origin, providers), {
          headers: { "cache-control": "public, max-age=300" },
        });
  }

  // The vendor sends the browser here. It completes nothing alone, so it needs no sign-in.
  if (route.kind === "callback") {
    const deps = await makeDeps(env);
    if (deps === null) {
      return unavailable();
    }
    const outcome = await receiveCallback(deps, {
      providerId: route.providerId,
      origin,
      params: new URL(request.url).searchParams,
    });
    return new Response(null, {
      status: 302,
      headers: {
        location: outcome.location,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  const authorized = await authorizeActor(env, request, allowlistCache);
  if (authorized.kind === "denied") {
    return Response.json(
      { error: authorized.reason },
      { status: authorized.reason === "unauthenticated" ? 401 : 403 },
    );
  }
  const workspaceId = actorWorkspaceId(authorized.actor);
  const userId = actorUserId(authorized.actor);

  if (route.kind === "list") {
    const providers = enabledProviders(env.ONCUE_CONNECTIONS).map((provider) => ({
      id: provider.id,
      name: provider.name,
      blurb: provider.blurb,
      removeAccessHint: provider.removeAccessHint,
      tools: offeredTools(provider).map((tool) => ({
        name: tool.name,
        kind: tool.kind,
        description: tool.description,
      })),
    }));
    const connections = await listConnections(env.DB, workspaceId, enabled);
    return Response.json({ providers, connections });
  }

  const deps = await makeDeps(env);
  if (deps === null) {
    return unavailable();
  }

  if (route.kind === "start") {
    const body = await bodyOf(request);
    const outcome = await startSignIn(deps, {
      workspaceId,
      userId,
      providerId: route.providerId,
      enabledSetting: env.ONCUE_CONNECTIONS,
      origin,
      returnTo: body.returnTo,
      returnAddress: body.returnAddress,
      reconnects: stringOrNull(body.reconnects),
    });
    if (outcome.kind !== "started") {
      return Response.json({ error: outcome.kind }, { status: START_FAILURE[outcome.kind] });
    }
    return Response.json({ authorizeUrl: outcome.authorizeUrl });
  }

  if (route.kind === "finish") {
    const body = await bodyOf(request);
    const flowId = stringOrNull(body.flow);
    const finish = stringOrNull(body.finish);
    if (flowId === null || finish === null) {
      return Response.json({ error: "ended" }, { status: 410 });
    }
    const outcome = await finishSignIn(deps, {
      workspaceId,
      userId,
      flowId,
      finish,
      enabledSetting: env.ONCUE_CONNECTIONS,
    });
    if (outcome.kind === "connected") {
      return Response.json({ connection: outcome.connection });
    }
    const status = { ended: 410, refused: 422, vendor_unreachable: 503, conflict: 409 }[
      outcome.kind
    ];
    return Response.json({ error: outcome.kind }, { status });
  }

  if (route.kind === "test") {
    const outcome = await testConnection(deps, workspaceId, route.connectionId);
    if (outcome.kind === "ok") {
      return Response.json({ ok: true, missing: outcome.missing });
    }
    const status = { not_found: 404, reauth_required: 409, unavailable: 503 }[outcome.kind];
    return Response.json({ error: outcome.kind }, { status });
  }

  const outcome = await disconnectConnection(deps, workspaceId, userId, route.connectionId);
  return outcome.kind === "not_found"
    ? Response.json({ error: "not_found" }, { status: 404 })
    : Response.json({ disconnected: true, vendor: outcome.vendor });
}
