import { describe, expect, it } from "vitest";
import {
  parseDisconnectToolConnectionResponse,
  parseFinishToolConnectionResponse,
  parseListToolConnectionsResponse,
  parseStartToolConnectionResponse,
  parseTestToolConnectionResponse,
  parseToolConnectionRow,
  readSignInReturn,
  reconnectByText,
  reconnectSoon,
  TOOL_CONNECTION_COPY,
  type ToolConnectionRow,
} from "./tool-connections";

const ROW: ToolConnectionRow = {
  connectionId: "tc_1",
  provider: "notion",
  status: "active",
  available: true,
  outsideWorkspaceName: "Acme",
  connectedAt: "2026-12-03T09:00:00.000Z",
  reconnectBy: "2027-06-01T09:00:00.000Z",
};

const PROVIDER = {
  id: "notion",
  name: "Notion",
  blurb: "Let a session read pages.",
  removeAccessHint: "In Notion, open Settings, then Connections.",
  tools: [
    { name: "search", kind: "read", description: "Search pages." },
    { name: "edit_page", kind: "write", description: "Edit a page." },
  ],
};

describe("parseListToolConnectionsResponse", () => {
  it("reads providers and connections", () => {
    expect(
      parseListToolConnectionsResponse(200, { providers: [PROVIDER], connections: [ROW] }),
    ).toEqual({ kind: "read", providers: [PROVIDER], connections: [ROW] });
  });

  it("leaves out entries this build cannot read, and keeps the rest", () => {
    const result = parseListToolConnectionsResponse(200, {
      providers: [
        PROVIDER,
        { ...PROVIDER, id: 3 },
        "junk",
        {
          ...PROVIDER,
          id: "later",
          tools: [{ name: "x", kind: "admin", description: "" }, { name: "y", kind: "read" }, 4],
        },
        { ...PROVIDER, tools: "none" },
      ],
      connections: [ROW, { ...ROW, status: "paused" }, null],
    });
    expect(result).toEqual({
      kind: "read",
      providers: [PROVIDER, { ...PROVIDER, id: "later", tools: [] }],
      connections: [ROW],
    });
  });

  it.each([401, 403])("reads %i as denied", (status) => {
    expect(parseListToolConnectionsResponse(status, {})).toEqual({ kind: "denied" });
  });

  it.each([
    [500, {}],
    [200, null],
    [200, []],
    [200, { providers: [] }],
    [200, { connections: [] }],
  ])("reads %i %j as unreachable", (status, body) => {
    expect(parseListToolConnectionsResponse(status, body)).toEqual({ kind: "unreachable" });
  });
});

describe("parseToolConnectionRow", () => {
  it("reads nulls where the vendor gave nothing", () => {
    const row = { ...ROW, outsideWorkspaceName: null, connectedAt: null, reconnectBy: null };
    expect(parseToolConnectionRow(row)).toEqual(row);
    expect(parseToolConnectionRow({ ...ROW, status: "reauth_required" })?.status).toBe(
      "reauth_required",
    );
  });

  it.each([
    ["not an object", 1],
    ["an array", []],
    ["no id", { ...ROW, connectionId: 1 }],
    ["no provider", { ...ROW, provider: null }],
    ["a revoked row", { ...ROW, status: "revoked" }],
    ["no availability", { ...ROW, available: "yes" }],
    ["a bad workspace name", { ...ROW, outsideWorkspaceName: 1 }],
    ["a bad connected time", { ...ROW, connectedAt: 1 }],
    ["a bad reconnect time", { ...ROW, reconnectBy: 1 }],
  ])("refuses %s", (_label, raw) => {
    expect(parseToolConnectionRow(raw)).toBeNull();
  });
});

describe("parseStartToolConnectionResponse", () => {
  it("follows only a web address", () => {
    expect(
      parseStartToolConnectionResponse(200, { authorizeUrl: "https://mcp.notion.com/authorize?x" }),
    ).toEqual({ kind: "started", authorizeUrl: "https://mcp.notion.com/authorize?x" });
    expect(
      parseStartToolConnectionResponse(200, { authorizeUrl: "http://127.0.0.1:5196/authorize" }),
    ).toMatchObject({ kind: "started" });
    for (const authorizeUrl of ["javascript:alert(1)", "oncue://x", "not a url", 3]) {
      expect(parseStartToolConnectionResponse(200, { authorizeUrl })).toEqual({
        kind: "unreachable",
      });
    }
    expect(parseStartToolConnectionResponse(200, null)).toEqual({ kind: "unreachable" });
  });

  it.each([
    ["unknown_provider", "not_offered"],
    ["not_found", "not_found"],
    ["bad_return", "bad_return"],
    ["vendor_unreachable", "vendor_unreachable"],
    ["vendor_mismatch", "vendor_refused"],
    ["client_refused", "vendor_refused"],
  ])("reads the Worker's %s as %s", (error, reason) => {
    expect(parseStartToolConnectionResponse(502, { error })).toEqual({ kind: "failed", reason });
  });

  it("reads a denial, an unknown error, and no body", () => {
    expect(parseStartToolConnectionResponse(401, {})).toEqual({ kind: "denied" });
    expect(parseStartToolConnectionResponse(403, {})).toEqual({ kind: "denied" });
    expect(parseStartToolConnectionResponse(500, { error: "new_reason" })).toEqual({
      kind: "unreachable",
    });
    expect(parseStartToolConnectionResponse(500, { error: 1 })).toEqual({ kind: "unreachable" });
    expect(parseStartToolConnectionResponse(500, null)).toEqual({ kind: "unreachable" });
  });
});

describe("parseFinishToolConnectionResponse", () => {
  it("reads the connection", () => {
    expect(parseFinishToolConnectionResponse(200, { connection: ROW })).toEqual({
      kind: "connected",
      connection: ROW,
    });
    expect(parseFinishToolConnectionResponse(200, { connection: {} })).toEqual({
      kind: "unreachable",
    });
    expect(parseFinishToolConnectionResponse(200, null)).toEqual({ kind: "unreachable" });
  });

  it.each([
    [410, {}, "ended"],
    [422, {}, "refused"],
    [409, {}, "conflict"],
    [503, { error: "vendor_unreachable" }, "vendor_unreachable"],
    [503, { error: "connections_unavailable" }, "unreachable"],
    [503, null, "unreachable"],
    [401, {}, "denied"],
    [500, {}, "unreachable"],
  ])("reads %i %j as %s", (status, body, kind) => {
    expect(parseFinishToolConnectionResponse(status, body)).toEqual({ kind });
  });
});

describe("parseTestToolConnectionResponse", () => {
  it("reads which tools are missing", () => {
    expect(parseTestToolConnectionResponse(200, { ok: true, missing: [] })).toEqual({
      kind: "ok",
      missing: [],
    });
    expect(parseTestToolConnectionResponse(200, { missing: ["search"] })).toEqual({
      kind: "ok",
      missing: ["search"],
    });
    expect(parseTestToolConnectionResponse(200, { missing: [1] })).toEqual({
      kind: "unreachable",
    });
    expect(parseTestToolConnectionResponse(200, null)).toEqual({ kind: "unreachable" });
  });

  it.each([
    [404, {}, "not_found"],
    [409, {}, "reauth_required"],
    [503, { error: "unavailable" }, "vendor_unreachable"],
    [503, { error: "connections_unavailable" }, "unreachable"],
    [503, null, "unreachable"],
    [403, {}, "denied"],
    [500, {}, "unreachable"],
  ])("reads %i %j as %s", (status, body, kind) => {
    expect(parseTestToolConnectionResponse(status, body)).toEqual({ kind });
  });
});

describe("parseDisconnectToolConnectionResponse", () => {
  it.each([
    [{ disconnected: true, vendor: "revoked" }, "revoked"],
    [{ disconnected: true, vendor: "not_needed" }, "not_needed"],
    [{ disconnected: true, vendor: "unconfirmed" }, "unconfirmed"],
    [{ disconnected: true, vendor: "something new" }, "unconfirmed"],
    [null, "unconfirmed"],
  ])("reads %j as vendor %s", (body, vendor) => {
    expect(parseDisconnectToolConnectionResponse(200, body)).toEqual({
      kind: "disconnected",
      vendor,
    });
  });

  it.each([
    [404, "not_found"],
    [401, "denied"],
    [500, "unreachable"],
  ])("reads %i as %s", (status, kind) => {
    expect(parseDisconnectToolConnectionResponse(status, {})).toEqual({ kind });
  });
});

describe("readSignInReturn", () => {
  // The apps pass `URLSearchParams`; this package's tests have no such global.
  const read = (text: string) => {
    const values = new Map<string, string>();
    for (const pair of text.split("&")) {
      const [name, value = ""] = pair.split("=");
      if (name && !values.has(name)) {
        values.set(name, value);
      }
    }
    return readSignInReturn({ get: (name) => values.get(name) ?? null });
  };

  it("reads a finish, a decline, and an ended sign-in", () => {
    expect(read("flow=f1&finish=x1")).toEqual({ kind: "finish", flow: "f1", finish: "x1" });
    expect(read("result=declined")).toEqual({ kind: "declined" });
    expect(read("result=ended")).toEqual({ kind: "ended" });
  });

  it("reads a half, an oversized, or an unknown answer as ended", () => {
    expect(read("flow=f1")).toEqual({ kind: "ended" });
    expect(read("finish=x1")).toEqual({ kind: "ended" });
    expect(read(`flow=${"f".repeat(201)}&finish=x`)).toEqual({ kind: "ended" });
    expect(read("flow=&finish=x")).toEqual({ kind: "ended" });
    expect(read("result=something")).toEqual({ kind: "ended" });
  });

  it("reads an address with no answer as nothing", () => {
    expect(read("")).toBeNull();
    expect(read("tab=tools")).toBeNull();
  });
});

describe("dates and words", () => {
  it("writes the reconnect date without the device's locale", () => {
    expect(reconnectByText("2027-05-31T23:00:00.000Z")).toBe("Reconnect by 31 May 2027");
    expect(reconnectByText("2027-01-01T00:00:00.000Z")).toBe("Reconnect by 1 Jan 2027");
    expect(reconnectByText("nonsense")).toBe("");
  });

  it("says soon within fourteen days of the limit", () => {
    const now = new Date("2027-05-20T00:00:00.000Z");
    expect(reconnectSoon("2027-05-31T00:00:00.000Z", now)).toBe(true);
    expect(reconnectSoon("2027-06-10T00:00:00.000Z", now)).toBe(false);
    expect(reconnectSoon(null, now)).toBe(false);
    expect(reconnectSoon("nonsense", now)).toBe(false);
  });

  it("names the provider in every sentence that takes one", () => {
    const copy = TOOL_CONNECTION_COPY;
    const named = [
      copy.declined,
      copy.refused,
      copy.vendorUnreachable,
      copy.vendorRefused,
      copy.conflict,
      copy.notOffered,
      copy.reauth,
      copy.unavailable,
      copy.testOk,
      copy.disconnected.revoked,
      copy.disconnected.not_needed,
    ];
    for (const sentence of named) {
      expect(sentence("Notion")).toContain("Notion");
    }
    expect(copy.ended).toContain("Start again");
    expect(copy.unreachable).toContain("couldn't be reached");
    expect(copy.denied).toContain("access");
  });

  it("joins the missing tools and keeps the removal hint", () => {
    expect(TOOL_CONNECTION_COPY.declined("Notion")).toContain("Notion was not connected");
    expect(TOOL_CONNECTION_COPY.testMissing("Notion", ["search", "fetch"])).toContain(
      "search, fetch",
    );
    expect(TOOL_CONNECTION_COPY.disconnected.unconfirmed("Notion", "Remove it there.")).toContain(
      "Remove it there.",
    );
  });
});
