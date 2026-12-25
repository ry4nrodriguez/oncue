import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveUserId, deriveWorkspaceId } from "../auth/register";
import { createClerkDouble } from "../test/clerk-double";
import { type ConnectionWorld, createConnectionWorld } from "../test/connection-world";
import { type ConnectionsRoute, handleConnections, matchConnectionsRoute } from "./connections";

const ORIGIN = "http://127.0.0.1:8787";
const NOW = "2026-12-03T09:00:00.000Z";

type Clerk = Awaited<ReturnType<typeof createClerkDouble>>;
let clerk: Clerk;
let world: ConnectionWorld;
let subject: string;
let counter = 0;

function envFor(overrides: Record<string, string | undefined> = {}): Env {
  return {
    ...env,
    CLERK_JWT_KEY: clerk.jwtKey,
    ONCUE_USER_ALLOWLIST: subject,
    ONCUE_CONNECTIONS: "notion",
    ...overrides,
  } as unknown as Env;
}

async function seed(who: string): Promise<void> {
  const userId = await deriveUserId(who);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(userId, NOW, NOW),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(await deriveWorkspaceId(who), userId, NOW, NOW),
  ]);
}

async function send(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    as?: string | null;
    envOverrides?: Record<string, string | undefined>;
  } = {},
): Promise<Response> {
  const url = `${ORIGIN}${path}`;
  const method = init.method ?? "GET";
  const route = matchConnectionsRoute(new URL(url).pathname, method) as ConnectionsRoute;
  const headers = new Headers();
  if (init.as !== null) {
    const authed = await clerk.requestAs(init.as ?? subject, url);
    headers.set("cookie", authed.headers.get("cookie") ?? "");
  }
  const request = new Request(url, {
    method,
    headers,
    body: init.body === undefined ? null : JSON.stringify(init.body),
  });
  return handleConnections(
    route,
    request,
    envFor(init.envOverrides),
    createAllowlistCache(),
    async () => world.deps(),
  );
}

/** The whole sign-in through the routes, as the web page and Notion would drive it. */
async function signIn(as = subject): Promise<Response> {
  const start = await send("/api/connections/notion/start", {
    method: "POST",
    body: { returnTo: "web" },
    as,
  });
  const { authorizeUrl } = await start.json<{ authorizeUrl: string }>();
  const back = new URL(world.double.consent(authorizeUrl, { workspace: 0 }));
  const callback = await send(`/api/connections/callback/notion${back.search}`, { as: null });
  const fragment = new URLSearchParams(
    new URL(callback.headers.get("location") ?? "").hash.slice(1),
  );
  return send("/api/connections/finish", {
    method: "POST",
    body: { flow: fragment.get("flow"), finish: fragment.get("finish") },
    as,
  });
}

beforeEach(async () => {
  counter += 1;
  clerk = await createClerkDouble();
  subject = `user_route_connections_${counter}_${crypto.randomUUID().slice(0, 6)}`;
  await seed(subject);
  world = await createConnectionWorld();
});

describe("matching", () => {
  it.each([
    ["/api/connections", "GET", { kind: "list" }],
    ["/api/connections/client.json", "GET", { kind: "client_document" }],
    ["/api/connections/finish", "POST", { kind: "finish" }],
    ["/api/connections/callback/notion", "GET", { kind: "callback", providerId: "notion" }],
    ["/api/connections/notion/start", "POST", { kind: "start", providerId: "notion" }],
    ["/api/connections/tc_1/test", "POST", { kind: "test", connectionId: "tc_1" }],
    ["/api/connections/tc_1", "DELETE", { kind: "disconnect", connectionId: "tc_1" }],
  ])("%s %s", (path, method, route) => {
    expect(matchConnectionsRoute(path, method)).toEqual(route);
  });

  it.each([
    ["/api/connections", "POST"],
    ["/api/connections/client.json", "POST"],
    ["/api/connections/finish", "GET"],
    ["/api/connections/callback/notion", "POST"],
    ["/api/connections/notion/start", "GET"],
    ["/api/connections/tc_1/test", "GET"],
    ["/api/connections/tc_1", "GET"],
    ["/api/connections/a%2Fb", "DELETE"],
    ["/api/connectionsx", "GET"],
  ])("%s %s is no route", (path, method) => {
    expect(matchConnectionsRoute(path, method)).toBeNull();
  });
});

describe("the routes", () => {
  it("need a signed-in, allowlisted person, except the callback and the client document", async () => {
    expect((await send("/api/connections", { as: null })).status).toBe(401);
    expect(
      (await send("/api/connections", { envOverrides: { ONCUE_USER_ALLOWLIST: "someone_else" } }))
        .status,
    ).toBe(403);
    expect((await send("/api/connections/client.json", { as: null })).status).toBe(200);
    expect((await send("/api/connections/callback/notion?state=x", { as: null })).status).toBe(302);
  });

  it("lists the offered providers and tools, and no connection yet", async () => {
    const body = await (await send("/api/connections")).json<{
      providers: { id: string; tools: { name: string; kind: string }[] }[];
      connections: unknown[];
    }>();
    expect(body.providers.map((provider) => provider.id)).toEqual(["notion"]);
    expect(body.providers[0]?.tools.every((tool) => tool.kind === "read")).toBe(true);
    expect(body.connections).toEqual([]);
    const off = await (
      await send("/api/connections", { envOverrides: { ONCUE_CONNECTIONS: undefined } })
    ).json<{
      providers: unknown[];
    }>();
    expect(off.providers).toEqual([]);
  });

  it("serves the client document only while a provider is on", async () => {
    const on = await send("/api/connections/client.json", { as: null });
    expect(await on.json()).toMatchObject({
      client_id: `${ORIGIN}/api/connections/client.json`,
      redirect_uris: [`${ORIGIN}/api/connections/callback/notion`],
    });
    expect(on.headers.get("cache-control")).toContain("max-age");
    const off = await send("/api/connections/client.json", {
      as: null,
      envOverrides: { ONCUE_CONNECTIONS: "" },
    });
    expect(off.status).toBe(404);
  });

  it("connects, lists, tests, and disconnects end to end against the double", async () => {
    const finished = await signIn();
    expect(finished.status).toBe(200);
    const { connection } = await finished.json<{
      connection: { connectionId: string; status: string };
    }>();
    expect(connection.status).toBe("active");
    const listed = await (await send("/api/connections")).json<{
      connections: { connectionId: string }[];
    }>();
    expect(listed.connections.map((item) => item.connectionId)).toEqual([connection.connectionId]);
    const listedText = JSON.stringify(listed);
    expect(listedText).not.toMatch(/ntn_|oncue1\./);
    const tested = await send(`/api/connections/${connection.connectionId}/test`, {
      method: "POST",
    });
    expect(await tested.json()).toEqual({ ok: true, missing: [] });
    const removed = await send(`/api/connections/${connection.connectionId}`, { method: "DELETE" });
    expect(await removed.json()).toEqual({ disconnected: true, vendor: "revoked" });
    expect(
      (await send(`/api/connections/${connection.connectionId}`, { method: "DELETE" })).status,
    ).toBe(404);
    expect(
      (await send(`/api/connections/${connection.connectionId}/test`, { method: "POST" })).status,
    ).toBe(404);
  });

  it("refuses another person's finish value and connection", async () => {
    const intruder = `user_route_intruder_${counter}`;
    await seed(intruder);
    const start = await send("/api/connections/notion/start", {
      method: "POST",
      body: { returnTo: "web" },
    });
    const { authorizeUrl } = await start.json<{ authorizeUrl: string }>();
    const back = new URL(world.double.consent(authorizeUrl, { workspace: 0 }));
    const callback = await send(`/api/connections/callback/notion${back.search}`, { as: null });
    const fragment = new URLSearchParams(
      new URL(callback.headers.get("location") ?? "").hash.slice(1),
    );
    const stolen = await send("/api/connections/finish", {
      method: "POST",
      body: { flow: fragment.get("flow"), finish: fragment.get("finish") },
      as: intruder,
      envOverrides: { ONCUE_USER_ALLOWLIST: `${subject},${intruder}` },
    });
    expect(stolen.status).toBe(410);
    const mine = await (await signIn()).json<{ connection: { connectionId: string } }>();
    const other = await send(`/api/connections/${mine.connection.connectionId}`, {
      method: "DELETE",
      as: intruder,
      envOverrides: { ONCUE_USER_ALLOWLIST: `${subject},${intruder}` },
    });
    expect(other.status).toBe(404);
  });

  it("answers each start refusal with its status", async () => {
    const start = (body: unknown, overrides = {}) =>
      send("/api/connections/notion/start", { method: "POST", body, envOverrides: overrides });
    expect((await start({ returnTo: "web" }, { ONCUE_CONNECTIONS: "" })).status).toBe(404);
    expect((await start({ returnTo: "elsewhere" })).status).toBe(400);
    expect((await start({ returnTo: "web", reconnects: "tc_nobody" })).status).toBe(404);
    expect((await start("not an object")).status).toBe(400);
    world.double.switches.add("wrong_issuer");
    expect((await start({ returnTo: "web" })).status).toBe(502);
  });

  it("answers a finish without values, and each finish failure, with its status", async () => {
    expect((await send("/api/connections/finish", { method: "POST", body: {} })).status).toBe(410);
    expect(
      (
        await send("/api/connections/finish", {
          method: "POST",
          body: { flow: "x".repeat(201), finish: "y" },
        })
      ).status,
    ).toBe(410);
    world.double.switches.add("token_down");
    expect((await signIn()).status).toBe(503);
  });

  it("answers a test of an ended grant or an outage with its status", async () => {
    const { connection } = await (await signIn()).json<{ connection: { connectionId: string } }>();
    world.double.switches.add("server_error");
    expect(
      (await send(`/api/connections/${connection.connectionId}/test`, { method: "POST" })).status,
    ).toBe(503);
    world.double.switches.clear();
    world.double.switches.add("access_removed");
    expect(
      (await send(`/api/connections/${connection.connectionId}/test`, { method: "POST" })).status,
    ).toBe(409);
  });

  it("sends the callback on with no cache and no referrer", async () => {
    const response = await send("/api/connections/callback/notion?state=unknown&code=c", {
      as: null,
    });
    expect(response.headers.get("location")).toBe(`${ORIGIN}/settings/connections#result=ended`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("says unavailable when the keyring is missing", async () => {
    const route = matchConnectionsRoute(
      "/api/connections/notion/start",
      "POST",
    ) as ConnectionsRoute;
    const authed = await clerk.requestAs(subject, `${ORIGIN}/api/connections/notion/start`);
    const request = new Request(`${ORIGIN}/api/connections/notion/start`, {
      method: "POST",
      headers: { cookie: authed.headers.get("cookie") ?? "" },
      body: "{}",
    });
    const response = await handleConnections(
      route,
      request,
      envFor({ ONCUE_BROKER_KEYRING: undefined }),
      createAllowlistCache(),
    );
    expect(response.status).toBe(503);
    const callback = await handleConnections(
      { kind: "callback", providerId: "notion" },
      new Request(`${ORIGIN}/api/connections/callback/notion?state=x`),
      envFor({ ONCUE_BROKER_KEYRING: undefined }),
      createAllowlistCache(),
    );
    expect(callback.status).toBe(503);
  });

  it("builds real deps from the environment when the keyring is present", async () => {
    const response = await handleConnections(
      { kind: "callback", providerId: "notion" },
      new Request(`${ORIGIN}/api/connections/callback/notion?state=x`),
      envFor(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(302);
  });
});
