import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModelConnection,
  listModelConnections,
  recheckModelConnection,
  replaceModelConnectionCredential,
  revokeModelConnection,
} from "./model-connections";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ROW = {
  connectionId: "conn_1",
  provider: "anthropic",
  status: "active",
  providerAccountHint: "ends 4f21",
  lastValidatedAt: "2026-09-01T00:00:00.000Z",
  createdAt: "2026-08-01T00:00:00.000Z",
};
/** What `ROW` parses to: the wire row plus the session count the parser defaults. */
const PARSED_ROW = { ...ROW, activeSessions: 0 };

const SPEC = {
  modelId: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  contextWindow: 1_000_000,
  effort: ["low", "medium"],
  defaultEffort: "medium",
  price: { inputPerMTok: 4, outputPerMTok: 20 },
  status: "current",
  recommended: true,
};
const CATALOG = { anthropic: [SPEC], openai: [] };
const LISTED = { catalog: CATALOG, pricesAsOf: "2026-09-23" };

describe("listModelConnections", () => {
  it("GETs the collection and returns the parsed result", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ connections: [ROW], ...LISTED }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await listModelConnections()).toEqual({
      kind: "listed",
      connections: [PARSED_ROW],
      catalog: CATALOG,
      pricesAsOf: "2026-09-23",
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/model-connections");
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await listModelConnections()).toEqual({ kind: "unreachable" });
  });

  it("treats an unparseable body as unreachable rather than throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("not json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    expect(await listModelConnections()).toEqual({ kind: "unreachable" });
  });
});

describe("createModelConnection", () => {
  it("POSTs the provider and credential and returns the parsed result", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ connection: ROW }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createModelConnection({ provider: "anthropic", credential: "sk-ant-x" });

    expect(result).toEqual({ kind: "created", connection: PARSED_ROW });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/model-connections");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      provider: "anthropic",
      credential: "sk-ant-x",
    });
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await createModelConnection({ provider: "openai", credential: "sk-x" })).toEqual({
      kind: "unreachable",
    });
  });
});

describe("replaceModelConnectionCredential", () => {
  it("PUTs the credential to the connection's id", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ connection: ROW }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await replaceModelConnectionCredential("conn_1", "sk-ant-new");

    expect(result).toEqual({ kind: "replaced", connection: PARSED_ROW });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/model-connections/conn_1");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({ credential: "sk-ant-new" });
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await replaceModelConnectionCredential("conn_1", "sk-ant-new")).toEqual({
      kind: "unreachable",
    });
  });
});

describe("revokeModelConnection", () => {
  it("POSTs to the connection's revoke endpoint", async () => {
    const revoked = { ...ROW, status: "revoked" };
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ connection: revoked }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await revokeModelConnection("conn_1");

    expect(result).toEqual({ kind: "revoked", connection: { ...revoked, activeSessions: 0 } });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/model-connections/conn_1/revoke");
    expect(init?.method).toBe("POST");
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await revokeModelConnection("conn_1")).toEqual({ kind: "unreachable" });
  });
});

describe("recheckModelConnection", () => {
  it("POSTs to the connection's recheck endpoint", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ connection: ROW, check: "accepted" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await recheckModelConnection("conn 1");

    expect(result).toEqual({
      kind: "checked",
      check: "accepted",
      connection: { ...ROW, activeSessions: 0 },
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/model-connections/conn%201/recheck");
    expect(init?.method).toBe("POST");
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await recheckModelConnection("conn_1")).toEqual({ kind: "unreachable" });
  });
});
