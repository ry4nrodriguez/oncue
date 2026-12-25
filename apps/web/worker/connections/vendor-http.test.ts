import { afterEach, describe, expect, it } from "vitest";
import {
  type FetchLike,
  isAllowedVendorUrl,
  parseJson,
  resolveVendorTarget,
  vendorRequest,
} from "./http";
import { forgetMcpEras, mcpRequest, readRpcAnswer } from "./mcp-client";
import {
  authorizeUrl,
  discover,
  exchangeCode,
  refreshGrant,
  registerClient,
  revokeToken,
  type VendorMetadata,
} from "./oauth";
import { NOTION_PROVIDER } from "./providers/notion";

const REAL = resolveVendorTarget(NOTION_PROVIDER, "hosted", undefined);
const LOCAL = resolveVendorTarget(NOTION_PROVIDER, "local", "http://127.0.0.1:5196");

type Script = (url: string, init: RequestInit) => Response | Promise<Response>;

function scripted(script: Script): {
  fetch: FetchLike;
  seen: { url: string; init: RequestInit }[];
} {
  const seen: { url: string; init: RequestInit }[] = [];
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({ url, init: init ?? {} });
      return script(url, init ?? {});
    },
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const METADATA: VendorMetadata = {
  issuer: "https://mcp.notion.com",
  authorizationEndpoint: "https://mcp.notion.com/authorize",
  tokenEndpoint: "https://mcp.notion.com/token",
  registrationEndpoint: "https://mcp.notion.com/register",
  revocationEndpoint: "https://mcp.notion.com/token",
  clientDocumentsSupported: true,
  issOnAnswer: true,
};

afterEach(() => {
  forgetMcpEras();
});

describe("vendor targets", () => {
  it("goes to the real vendor unless a local stack names a loopback double", () => {
    expect(REAL.issuer).toBe("https://mcp.notion.com");
    expect(resolveVendorTarget(NOTION_PROVIDER, "hosted", "http://127.0.0.1:5196")).toEqual(REAL);
    expect(resolveVendorTarget(NOTION_PROVIDER, "local", " ")).toEqual(REAL);
    expect(resolveVendorTarget(NOTION_PROVIDER, "local", "not a url")).toEqual(REAL);
    expect(resolveVendorTarget(NOTION_PROVIDER, "local", "http://evil.example:5196")).toEqual(REAL);
    expect(LOCAL).toMatchObject({
      issuer: "http://127.0.0.1:5196",
      resource: "http://127.0.0.1:5196/mcp",
      allowedHosts: ["127.0.0.1:5196"],
      allowHttp: true,
    });
  });

  it("sends only to listed hosts, over https unless local, with no user part", () => {
    expect(isAllowedVendorUrl(REAL, "https://mcp.notion.com/token")).toBe(true);
    expect(isAllowedVendorUrl(REAL, "http://mcp.notion.com/token")).toBe(false);
    expect(isAllowedVendorUrl(REAL, "https://api.notion.com/v1")).toBe(false);
    expect(isAllowedVendorUrl(REAL, "https://a:b@mcp.notion.com/")).toBe(false);
    expect(isAllowedVendorUrl(REAL, "nonsense")).toBe(false);
    expect(isAllowedVendorUrl(REAL, 3)).toBe(false);
    expect(isAllowedVendorUrl(LOCAL, "http://127.0.0.1:5196/mcp")).toBe(true);
  });
});

describe("vendorRequest", () => {
  const ask = (fetchImpl: FetchLike, url = "https://mcp.notion.com/x", maxBytes?: number) =>
    vendorRequest(fetchImpl, REAL, url, {
      method: "GET",
      timeoutMs: 50,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });

  it("refuses another host without asking, and never follows a redirect", async () => {
    const { fetch, seen } = scripted(() => new Response("x"));
    expect(await ask(fetch, "https://evil.example/")).toEqual({ kind: "refused_host" });
    expect(seen).toHaveLength(0);
    await ask(fetch);
    expect(seen[0]?.init.redirect).toBe("manual");
  });

  it("reads a body, an empty body, and stops at the size limit", async () => {
    const answered = await ask(scripted(() => new Response("hello", { status: 201 })).fetch);
    expect(answered).toMatchObject({ kind: "answered", status: 201, body: "hello" });
    const empty = await ask(scripted(() => new Response(null, { status: 204 })).fetch);
    expect(empty).toMatchObject({ kind: "answered", body: "", contentType: "" });
    expect(await ask(scripted(() => new Response("x".repeat(20))).fetch, undefined, 10)).toEqual({
      kind: "too_large",
    });
  });

  it("names a timeout apart from an unreachable host, in the request and while reading", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    expect(await ask(hang)).toEqual({ kind: "timed_out" });
    expect(await ask(() => Promise.reject(new Error("dns")))).toEqual({ kind: "unreachable" });
    const slowBody: FetchLike = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        }),
      );
    expect(await ask(slowBody)).toEqual({ kind: "timed_out" });
    const brokenBody: FetchLike = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("reset"));
          },
        }),
      );
    expect(await ask(brokenBody)).toEqual({ kind: "unreachable" });
  });

  it("parses JSON or returns null", () => {
    expect(parseJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseJson("{")).toBeNull();
  });
});

describe("discovery", () => {
  const good = {
    issuer: "https://mcp.notion.com",
    authorization_endpoint: "https://mcp.notion.com/authorize",
    token_endpoint: "https://mcp.notion.com/token",
    registration_endpoint: "https://mcp.notion.com/register",
    revocation_endpoint: "https://mcp.notion.com/token",
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };

  it("reads Notion's metadata", async () => {
    expect(await discover(scripted(() => json(good)).fetch, REAL)).toEqual({
      kind: "ok",
      metadata: METADATA,
    });
    const minimal = { ...good } as Record<string, unknown>;
    delete minimal.registration_endpoint;
    delete minimal.revocation_endpoint;
    delete minimal.code_challenge_methods_supported;
    minimal.client_id_metadata_document_supported = "yes";
    const outcome = await discover(scripted(() => json(minimal)).fetch, REAL);
    expect(outcome).toMatchObject({
      kind: "ok",
      metadata: {
        registrationEndpoint: null,
        revocationEndpoint: null,
        clientDocumentsSupported: false,
        issOnAnswer: true,
      },
    });
  });

  it.each([
    [{ ...good, issuer: "https://mcp.notion.com/" }],
    [{ ...good, token_endpoint: "https://evil.example/token" }],
    [{ ...good, authorization_endpoint: "http://mcp.notion.com/authorize" }],
    [{ ...good, authorization_endpoint: 3 }],
    [{ ...good, token_endpoint: "not a url" }],
    [{ ...good, registration_endpoint: "https://evil.example/register" }],
    [{ ...good, revocation_endpoint: "https://user@mcp.notion.com/token" }],
    [{ ...good, code_challenge_methods_supported: ["plain"] }],
  ])("refuses metadata that disagrees with the catalogue: %j", async (body) => {
    expect(await discover(scripted(() => json(body)).fetch, REAL)).toEqual({ kind: "mismatch" });
  });

  it("calls an unreadable answer unreachable", async () => {
    expect(await discover(scripted(() => json(good, 500)).fetch, REAL)).toEqual({
      kind: "unreachable",
    });
    expect(await discover(scripted(() => new Response("[]")).fetch, REAL)).toEqual({
      kind: "unreachable",
    });
    expect(await discover(() => Promise.reject(new Error("x")), REAL)).toEqual({
      kind: "unreachable",
    });
  });
});

describe("registration", () => {
  it("registers a public client, native on loopback and web elsewhere, and keeps no secret", async () => {
    const { fetch, seen } = scripted(() => json({ client_id: "c1", client_secret: "s" }, 201));
    expect(await registerClient(fetch, REAL, METADATA, "http://localhost:8787/cb")).toEqual({
      kind: "registered",
      clientId: "c1",
    });
    expect(JSON.parse(String(seen[0]?.init.body))).toMatchObject({
      application_type: "native",
      token_endpoint_auth_method: "none",
      redirect_uris: ["http://localhost:8787/cb"],
    });
    await registerClient(fetch, REAL, METADATA, "https://oncue.example/cb");
    expect(JSON.parse(String(seen[1]?.init.body)).application_type).toBe("web");
    expect(
      await registerClient(
        scripted(() => json({ client_id: "c2" })).fetch,
        REAL,
        METADATA,
        "https://o/cb",
      ),
    ).toEqual({ kind: "registered", clientId: "c2" });
  });

  it("tells a refusal from an outage", async () => {
    const reg = (script: Script) =>
      registerClient(scripted(script).fetch, REAL, METADATA, "https://o/cb");
    expect(
      await registerClient(
        scripted(() => json({})).fetch,
        REAL,
        { ...METADATA, registrationEndpoint: null },
        "x",
      ),
    ).toEqual({ kind: "refused" });
    expect(await reg(() => json({ error: "invalid_redirect_uri" }, 400))).toEqual({
      kind: "refused",
    });
    expect(await reg(() => json({}, 503))).toEqual({ kind: "unreachable" });
    expect(await reg(() => json({ client_id: "" }, 201))).toEqual({ kind: "unreachable" });
    expect(await reg(() => new Response("nope", { status: 201 }))).toEqual({ kind: "unreachable" });
    expect(await registerClient(() => Promise.reject(new Error("x")), REAL, METADATA, "x")).toEqual(
      {
        kind: "unreachable",
      },
    );
  });
});

describe("tokens", () => {
  it("builds the authorization address with PKCE, state, and the resource", () => {
    const url = new URL(
      authorizeUrl(METADATA, {
        clientId: "c1",
        redirectUri: "https://o/cb",
        challenge: "ch",
        state: "st",
        resource: REAL.resource,
      }),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "c1",
      redirect_uri: "https://o/cb",
      code_challenge: "ch",
      code_challenge_method: "S256",
      state: "st",
      resource: "https://mcp.notion.com/mcp",
    });
  });

  it("exchanges a code with the verifier and resource, and reads the account", async () => {
    const { fetch, seen } = scripted(() =>
      json({
        access_token: "a",
        refresh_token: "r",
        expires_in: 28800.7,
        workspace_id: "w\u0000s",
        workspace_name: `  ${"N".repeat(300)}`,
        owner: { user: { id: "u1" } },
      }),
    );
    const outcome = await exchangeCode(fetch, REAL, METADATA, {
      code: "code",
      verifier: "ver",
      redirectUri: "https://o/cb",
      clientId: "c1",
    });
    expect(outcome).toEqual({
      kind: "ok",
      tokens: {
        accessToken: "a",
        refreshToken: "r",
        expiresIn: 28800,
        account: { workspaceId: "ws", workspaceName: "N".repeat(200), userId: "u1" },
      },
    });
    expect(Object.fromEntries(new URLSearchParams(String(seen[0]?.init.body)))).toEqual({
      grant_type: "authorization_code",
      code: "code",
      code_verifier: "ver",
      redirect_uri: "https://o/cb",
      resource: "https://mcp.notion.com/mcp",
      client_id: "c1",
    });
  });

  it("refreshes, and reads a sparse answer as unknown fields", async () => {
    const { fetch, seen } = scripted(() =>
      json({
        access_token: "a2",
        refresh_token: "",
        expires_in: -1,
        user_id: 7,
        owner: { user: "x" },
      }),
    );
    expect(
      await refreshGrant(fetch, REAL, METADATA, { refreshToken: "r", clientId: "c1" }),
    ).toEqual({
      kind: "ok",
      tokens: {
        accessToken: "a2",
        refreshToken: null,
        expiresIn: null,
        account: { workspaceId: null, workspaceName: null, userId: null },
      },
    });
    expect(new URLSearchParams(String(seen[0]?.init.body)).get("grant_type")).toBe("refresh_token");
    const userId = await refreshGrant(
      scripted(() => json({ access_token: "a", user_id: "u9", workspace_name: "​" })).fetch,
      REAL,
      METADATA,
      { refreshToken: "r", clientId: "c" },
    );
    expect(userId).toMatchObject({ tokens: { account: { userId: "u9", workspaceName: null } } });
  });

  it.each([
    [() => json({ error: "invalid_grant" }, 400), "invalid_grant"],
    [() => json({ error: "invalid_client" }, 401), "invalid_client"],
    [() => json({ error: "unauthorized_client" }, 400), "invalid_client"],
    [() => json({ error: "invalid_request" }, 400), "unavailable"],
    [() => new Response("<html>", { status: 400 }), "unavailable"],
    [() => json({}, 502), "unavailable"],
    [() => json({ access_token: "" }), "unavailable"],
    [() => new Response("[]"), "unavailable"],
    [() => Promise.reject(new Error("x")), "unavailable"],
  ] as const)(
    "reads a refusal or outage without keeping the vendor's text (%#)",
    async (script, kind) => {
      const outcome = await refreshGrant(scripted(script as Script).fetch, REAL, METADATA, {
        refreshToken: "r",
        clientId: "c",
      });
      expect(outcome).toEqual({ kind });
    },
  );

  it("revokes at the vendor's address and says whether it was confirmed", async () => {
    const { fetch, seen } = scripted(() => new Response(null, { status: 200 }));
    const input = { token: "r", hint: "refresh_token" as const, clientId: "c1" };
    expect(await revokeToken(fetch, REAL, METADATA, input)).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(String(seen[0]?.init.body)))).toEqual({
      token: "r",
      token_type_hint: "refresh_token",
      client_id: "c1",
    });
    expect(await revokeToken(fetch, REAL, { ...METADATA, revocationEndpoint: null }, input)).toBe(
      false,
    );
    expect(await revokeToken(scripted(() => json({}, 503)).fetch, REAL, METADATA, input)).toBe(
      false,
    );
    expect(await revokeToken(() => Promise.reject(new Error("x")), REAL, METADATA, input)).toBe(
      false,
    );
  });
});

describe("the MCP client", () => {
  const list = { method: "tools/list" as const, params: {} };
  const call = {
    method: "tools/call" as const,
    name: "notion-fetch",
    params: { name: "notion-fetch", arguments: { id: "x" } },
  };
  const ok = (id: number, result: unknown = { tools: [] }) => json({ jsonrpc: "2.0", id, result });

  it("speaks the 2026 protocol first, with its headers and request metadata", async () => {
    const { fetch, seen } = scripted(() => ok(1));
    expect(await mcpRequest(fetch, REAL, "tok", call, 100)).toEqual({
      kind: "result",
      result: { tools: [] },
    });
    const headers = new Headers(seen[0]?.init.headers);
    expect(seen[0]?.url).toBe("https://mcp.notion.com/mcp");
    expect(headers.get("authorization")).toBe("Bearer tok");
    expect(headers.get("mcp-protocol-version")).toBe("2026-07-28");
    expect(headers.get("mcp-method")).toBe("tools/call");
    expect(headers.get("mcp-name")).toBe("notion-fetch");
    const body = JSON.parse(String(seen[0]?.init.body));
    expect(body.params._meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
    expect(body.params.arguments).toEqual({ id: "x" });
    await mcpRequest(fetch, REAL, "tok", list, 100);
    expect(new Headers(seen[1]?.init.headers).has("mcp-name")).toBe(false);
  });

  it("falls back to the 2025 handshake for an older server, and remembers it", async () => {
    let initialized = false;
    const { fetch, seen } = scripted((_url, init) => {
      const message = JSON.parse(String(init.body));
      if (message.method === "initialize") {
        return json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }, 200, {
          "mcp-session-id": "s1",
        });
      }
      if (message.method === "notifications/initialized") {
        initialized = true;
        return new Response(null, { status: 202 });
      }
      if (!initialized) {
        return new Response("Bad Request: No valid session ID provided", { status: 400 });
      }
      return ok(2, { content: [] });
    });
    expect(await mcpRequest(fetch, REAL, "tok", call, 100)).toEqual({
      kind: "result",
      result: { content: [] },
    });
    const last = new Headers(seen.at(-1)?.init.headers);
    expect(last.get("mcp-session-id")).toBe("s1");
    expect(last.get("mcp-protocol-version")).toBe("2025-06-18");
    const before = seen.length;
    await mcpRequest(fetch, REAL, "tok", call, 100);
    expect(seen.length - before).toBe(3);
  });

  it("falls back on an unsupported version that does not list 2026, without a session id or version", async () => {
    const { fetch, seen } = scripted((_url, init) => {
      const message = JSON.parse(String(init.body));
      if (message.method === "tools/list" && message.params._meta !== undefined) {
        return json(
          { jsonrpc: "2.0", id: 1, error: { code: -32022, data: { supported: ["2025-11-25"] } } },
          400,
        );
      }
      if (message.method === "initialize") {
        return json({ jsonrpc: "2.0", id: 1, result: {} });
      }
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return ok(2);
    });
    expect((await mcpRequest(fetch, REAL, "t", list, 100)).kind).toBe("result");
    const last = new Headers(seen.at(-1)?.init.headers);
    expect(last.get("mcp-protocol-version")).toBe("2025-11-25");
    expect(last.has("mcp-session-id")).toBe(false);
  });

  it("does not fall back when a modern server refused the request", async () => {
    for (const error of [
      { code: -32020 },
      { code: -32021 },
      { code: -32022, data: { supported: ["2026-07-28"] } },
    ]) {
      const { fetch, seen } = scripted(() => json({ jsonrpc: "2.0", id: 1, error }, 400));
      expect(await mcpRequest(fetch, REAL, "t", list, 100)).toEqual({
        kind: "rpc_error",
        code: error.code,
      });
      expect(seen).toHaveLength(1);
    }
  });

  it("stops a legacy exchange at the first failure", async () => {
    const initFails = scripted((_url, init) =>
      JSON.parse(String(init.body)).method === "initialize"
        ? json({}, 401)
        : new Response("", { status: 400 }),
    );
    expect(await mcpRequest(initFails.fetch, REAL, "t", list, 100)).toEqual({
      kind: "unauthorized",
    });
    forgetMcpEras();
    const notifyFails = scripted((_url, init) => {
      const method = JSON.parse(String(init.body)).method;
      if (method === "initialize") {
        return ok(1, {});
      }
      return method === "notifications/initialized"
        ? json({}, 503)
        : new Response("", { status: 400 });
    });
    expect(await mcpRequest(notifyFails.fetch, REAL, "t", list, 100)).toEqual({
      kind: "unavailable",
    });
    forgetMcpEras();
    const initTooBig = scripted((_url, init) =>
      JSON.parse(String(init.body)).method === "initialize"
        ? new Response("x".repeat(1_100_000))
        : new Response("", { status: 400 }),
    );
    expect(await mcpRequest(initTooBig.fetch, REAL, "t", list, 100)).toEqual({ kind: "too_large" });
  });

  it.each([
    [() => json({}, 401), { kind: "unauthorized" }],
    [() => json({}, 403), { kind: "forbidden" }],
    [() => json({}, 429, { "retry-after": " 3 " }), { kind: "rate_limited", retryAfterSeconds: 3 }],
    [
      () => json({}, 429, { "retry-after": "Wed, 21 Oct 2026" }),
      { kind: "rate_limited", retryAfterSeconds: null },
    ],
    [() => json({}, 429), { kind: "rate_limited", retryAfterSeconds: null }],
    [
      () => json({ jsonrpc: "2.0", id: 1, error: { code: -32602 } }),
      { kind: "rpc_error", code: -32602 },
    ],
    [() => json({ jsonrpc: "2.0", id: 1, error: { code: "x" } }), { kind: "rpc_error", code: 0 }],
    [() => json({ jsonrpc: "2.0", id: 1, result: [] }), { kind: "unavailable" }],
    [() => json({ jsonrpc: "2.0", id: 1, result: {} }, 202), { kind: "unavailable" }],
    [() => json({ jsonrpc: "2.0", id: 9, result: {} }), { kind: "unavailable" }],
    [() => json({}, 503), { kind: "unavailable" }],
    [() => new Response("x".repeat(1_100_000)), { kind: "too_large" }],
    [() => Promise.reject(new Error("x")), { kind: "unavailable" }],
  ] as const)("reads answer %# without its text", async (script, expected) => {
    expect(await mcpRequest(scripted(script as Script).fetch, REAL, "t", list, 100)).toEqual(
      expected,
    );
  });

  it("times out", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    expect(await mcpRequest(hang, REAL, "t", list, 20)).toEqual({ kind: "timed_out" });
  });

  it("finds the response in an event stream after a notification", () => {
    const stream =
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
      'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":1,"result":{}}\r\n\r\n';
    expect(readRpcAnswer("text/event-stream; charset=utf-8", stream, 1)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
    expect(readRpcAnswer("text/event-stream", "data: nope\n\n", 1)).toBeNull();
    expect(readRpcAnswer("application/json", '{"id":2}', 1)).toBeNull();
    expect(readRpcAnswer("application/json", "[]", 1)).toBeNull();
  });
});
