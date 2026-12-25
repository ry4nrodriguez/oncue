/**
 * The phone's calls for a session's and a repository's choice of outside
 * connections, and the start that carries one, through the real request
 * wrapper over a scripted control plane.
 */
import { describe, expect, it } from "@jest/globals";
import type { Auth } from "../auth/auth";
import { createApi, type HttpFetch, type HttpInit } from "./request";
import {
  readRepositoryConnectionDefaults,
  readSessionConnections,
  setRepositoryConnectionDefaults,
  setSessionConnections,
} from "./session-connections";
import { CONNECTIONS_REFUSED, createSession } from "./sessions";

const ORIGIN = "http://localhost:6573";

function auth(token: string | null = "tok_test"): Auth {
  return {
    available: true,
    state: () => "signed_in",
    subscribe: () => () => undefined,
    restore: async () => undefined,
    signIn: async () => true,
    token: async () => token,
    refresh: async () => false,
    signOut: async () => undefined,
  };
}

type Reply = { readonly status: number; readonly body?: unknown } | "down";

/** A control plane answering each `METHOD path`; anything else is a 404. */
function server(replies: Record<string, Reply>) {
  const seen: { url: string; init: HttpInit }[] = [];
  const fetch: HttpFetch = async (url, init) => {
    seen.push({ url, init });
    const reply = replies[`${init.method} ${url.slice(ORIGIN.length)}`] ?? {
      status: 404,
      body: { error: "not_found" },
    };
    if (reply === "down") {
      throw new Error("offline");
    }
    return { status: reply.status, json: async () => reply.body ?? null };
  };
  return { api: createApi({ origin: ORIGIN, fetch, auth: auth() }), seen };
}

function bodyOf(init: HttpInit | undefined): unknown {
  return typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
}

const NOTION = { connectionId: "tc_1", access: "read" } as const;
const CHOSEN = { status: 200, body: { connections: [NOTION] } };

describe("a session's connections", () => {
  it("reads the session's choice at its own path", async () => {
    const { api, seen } = server({ "GET /api/sessions/sess_1/connections": CHOSEN });
    expect(await readSessionConnections(api, "sess_1")).toEqual({
      kind: "read",
      connections: [NOTION],
    });
    expect(seen[0]?.init.method).toBe("GET");
  });

  it("sends the whole list and reads back what the Worker holds", async () => {
    const { api, seen } = server({ "PUT /api/sessions/sess_1/connections": CHOSEN });
    const result = await setSessionConnections(api, "sess_1", [NOTION]);
    expect(result).toEqual({ kind: "read", connections: [NOTION] });
    expect(bodyOf(seen[0]?.init)).toEqual({ connections: [NOTION] });
  });

  it("sends an empty list to turn every connection off", async () => {
    const { api, seen } = server({
      "PUT /api/sessions/sess_1/connections": { status: 200, body: { connections: [] } },
    });
    expect(await setSessionConnections(api, "sess_1", [])).toEqual({
      kind: "read",
      connections: [],
    });
    expect(bodyOf(seen[0]?.init)).toEqual({ connections: [] });
  });

  it("encodes the session id as one path segment", async () => {
    const { api, seen } = server({});
    await readSessionConnections(api, "a/b?c");
    expect(seen[0]?.url).toBe(`${ORIGIN}/api/sessions/a%2Fb%3Fc/connections`);
  });

  it("names a refusal, a missing session, a denial, and no answer", async () => {
    const path = "PUT /api/sessions/sess_1/connections";
    const answer = async (reply: Reply) =>
      setSessionConnections(server({ [path]: reply }).api, "sess_1", [NOTION]);
    expect(
      await answer({ status: 400, body: { error: "invalid_request", reason: "connections" } }),
    ).toEqual({ kind: "refused" });
    expect(await answer({ status: 404, body: { error: "not_found" } })).toEqual({
      kind: "not_found",
    });
    expect(await answer({ status: 403, body: { error: "forbidden" } })).toEqual({
      kind: "denied",
    });
    expect(await answer({ status: 502, body: {} })).toEqual({ kind: "unreachable" });
    expect(await answer("down")).toEqual({ kind: "unreachable" });
    const signedOut = createApi({
      origin: ORIGIN,
      fetch: async () => {
        throw new Error("a signed-out app made a request");
      },
      auth: auth(null),
    });
    expect(await readSessionConnections(signedOut, "sess_1")).toEqual({ kind: "denied" });
  });
});

describe("a repository's connection defaults", () => {
  it("reads and replaces what a new session on the repository starts with", async () => {
    const { api, seen } = server({
      "GET /api/repositories/rc_1/connection-defaults": CHOSEN,
      "PUT /api/repositories/rc_1/connection-defaults": { status: 200, body: { connections: [] } },
    });
    expect(await readRepositoryConnectionDefaults(api, "rc_1")).toEqual({
      kind: "read",
      connections: [NOTION],
    });
    expect(await setRepositoryConnectionDefaults(api, "rc_1", [])).toEqual({
      kind: "read",
      connections: [],
    });
    expect(seen.map((call) => call.init.method)).toEqual(["GET", "PUT"]);
    expect(bodyOf(seen[1]?.init)).toEqual({ connections: [] });
  });

  it("reads a repository that is not the caller's as not found", async () => {
    const { api } = server({});
    expect(await readRepositoryConnectionDefaults(api, "rc_other")).toEqual({
      kind: "not_found",
    });
  });
});

describe("a start's connections", () => {
  it("are in the body only when one is on", async () => {
    const { api, seen } = server({
      "POST /api/sessions": { status: 201, body: { sessionId: "sess_new" } },
    });
    await createSession(api, { commandId: "cmd_1", text: "x", connections: [NOTION] });
    expect(bodyOf(seen[0]?.init)).toMatchObject({ connections: [NOTION] });
    await createSession(api, { commandId: "cmd_2", text: "x", connections: [] });
    expect(bodyOf(seen[1]?.init)).not.toHaveProperty("connections");
    await createSession(api, { commandId: "cmd_3", text: "x" });
    expect(bodyOf(seen[2]?.init)).not.toHaveProperty("connections");
  });

  it("are named when the Worker refuses them, and other bad fields are not", async () => {
    const start = (body: unknown) =>
      createSession(server({ "POST /api/sessions": { status: 400, body } }).api, {
        commandId: "c",
        text: "x",
        connections: [NOTION],
      });
    expect(await start({ error: "invalid_request", reason: "connections" })).toEqual({
      kind: "invalid",
      error: CONNECTIONS_REFUSED,
    });
    expect(await start({ error: "invalid_request", reason: "branch" })).not.toEqual({
      kind: "invalid",
      error: CONNECTIONS_REFUSED,
    });
  });
});
