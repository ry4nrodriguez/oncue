import { describe, expect, it } from "@jest/globals";
import type { Auth } from "../auth/auth";
import { createApi, type HttpFetch, type HttpInit } from "./request";
import { listSessions, readMe } from "./routes";

const ORIGIN = "http://localhost:6273";

/** An Auth whose tokens are handed out in turn; `refresh` moves to the next one. */
function fakeAuth(tokens: Array<string | null>) {
  let index = 0;
  const calls = { refresh: 0, signOut: 0 };
  const auth: Auth = {
    available: true,
    state: () => (tokens[index] === null ? "signed_out" : "signed_in"),
    subscribe: () => () => undefined,
    restore: async () => undefined,
    signIn: async () => true,
    token: async () => tokens[index] ?? null,
    refresh: async () => {
      calls.refresh += 1;
      index += 1;
      return tokens[index] !== undefined && tokens[index] !== null;
    },
    signOut: async () => {
      calls.signOut += 1;
    },
  };
  return { auth, calls };
}

function server(statuses: Array<number | "down">, body: unknown = { ok: true }) {
  const seen: Array<{ url: string; init: HttpInit }> = [];
  const fetch: HttpFetch = async (url, init) => {
    seen.push({ url, init });
    const status = statuses.shift() ?? 200;
    if (status === "down") {
      throw new Error("offline");
    }
    return { status, json: async () => body };
  };
  return { fetch, seen };
}

describe("the request wrapper", () => {
  it("always sends the bearer and omits cookies, and never puts the token in the URL", async () => {
    const { auth } = fakeAuth(["tok_secret"]);
    const http = server([200, 200]);
    const api = createApi({ origin: ORIGIN, fetch: http.fetch, auth });
    expect(await api.request("/api/sessions")).toEqual({
      kind: "answered",
      status: 200,
      body: { ok: true },
    });
    await api.request("/api/thing", { method: "POST", body: { a: 1 } });
    for (const { url, init } of http.seen) {
      expect(init.headers.Authorization).toBe("Bearer tok_secret");
      expect(init.credentials).toBe("omit");
      expect(url).not.toContain("tok_secret");
      expect(url.startsWith(`${ORIGIN}/api/`)).toBe(true);
    }
    expect(http.seen[1]?.init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ a: 1 }),
      headers: { "Content-Type": "application/json" },
    });
  });

  it("answers a 401 with one fresh token and one retry", async () => {
    const { auth, calls } = fakeAuth(["tok_old", "tok_new"]);
    const http = server([401, 200]);
    const api = createApi({ origin: ORIGIN, fetch: http.fetch, auth });
    expect(await api.request("/api/sessions")).toMatchObject({ kind: "answered", status: 200 });
    expect(calls.refresh).toBe(1);
    expect(http.seen.map((call) => call.init.headers.Authorization)).toEqual([
      "Bearer tok_old",
      "Bearer tok_new",
    ]);
  });

  it("signs out when the fresh token is refused too, and asks no more", async () => {
    const { auth, calls } = fakeAuth(["tok_old", "tok_new"]);
    const http = server([401, 401]);
    const api = createApi({ origin: ORIGIN, fetch: http.fetch, auth });
    expect(await api.request("/api/sessions")).toEqual({ kind: "signed_out" });
    expect(calls).toEqual({ refresh: 1, signOut: 1 });
    expect(http.seen).toHaveLength(2);
  });

  it("is signed out when no token can be had, without a request", async () => {
    const http = server([]);
    expect(
      await createApi({ origin: ORIGIN, fetch: http.fetch, auth: fakeAuth([null]).auth }).request(
        "/api/me",
      ),
    ).toEqual({ kind: "signed_out" });
    expect(http.seen).toHaveLength(0);

    const failing = server([401]);
    expect(
      await createApi({
        origin: ORIGIN,
        fetch: failing.fetch,
        auth: fakeAuth(["tok", null]).auth,
      }).request("/api/me"),
    ).toEqual({ kind: "signed_out" });
  });

  it("reports no answer as unreachable", async () => {
    const api = createApi({
      origin: ORIGIN,
      fetch: server(["down"]).fetch,
      auth: fakeAuth(["t"]).auth,
    });
    expect(await api.request("/api/sessions")).toEqual({ kind: "unreachable" });
  });

  it("refuses a path that is not the app's own", async () => {
    const api = createApi({ origin: ORIGIN, fetch: server([]).fetch, auth: fakeAuth(["t"]).auth });
    await expect(api.request("https://elsewhere.test/api")).rejects.toThrow("single /");
    await expect(api.request("//elsewhere.test/api")).rejects.toThrow("single /");
  });
});

describe("the routes", () => {
  it("read the session list through the client package's parser", async () => {
    const api = createApi({
      origin: ORIGIN,
      fetch: server([200], { sessions: [] }).fetch,
      auth: fakeAuth(["t"]).auth,
    });
    expect(await listSessions(api)).toEqual({ kind: "listed", sessions: [] });
    const signedOut = createApi({
      origin: ORIGIN,
      fetch: server([]).fetch,
      auth: fakeAuth([null]).auth,
    });
    expect(await listSessions(signedOut)).toEqual({ kind: "denied" });
  });

  it("read /api/me's setup, its GitHub user, a blocked account, and a malformed answer", async () => {
    const auth = fakeAuth(["t"]).auth;
    const me = (status: number, body: unknown) =>
      readMe(createApi({ origin: ORIGIN, fetch: server([status], body).fetch, auth }));
    expect(
      await me(200, {
        userId: "u",
        workspaceId: "w",
        setup: { kind: "connect_github", installUrl: null },
      }),
    ).toEqual({
      kind: "allowed",
      setup: { kind: "connect_github", installUrl: null },
      githubLogin: null,
    });
    expect(
      await me(200, {
        userId: "u",
        workspaceId: "w",
        github: { login: "mona" },
        setup: { kind: "connect_github", installUrl: null },
      }),
    ).toMatchObject({ kind: "allowed", githubLogin: "mona" });
    expect(
      await me(200, {
        github: { login: 7 },
        setup: { kind: "connect_github", installUrl: null },
      }),
    ).toMatchObject({ kind: "allowed", githubLogin: null });
    expect(await me(403, { clerkSubject: null })).toEqual({ kind: "blocked" });
    expect(await me(200, { setup: { kind: "nonsense" } })).toEqual({ kind: "unreachable" });
    expect(await me(500, null)).toEqual({ kind: "unreachable" });
  });
});
