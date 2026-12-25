import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type ConnectionWorld, createConnectionWorld, overriding } from "../test/connection-world";
import { HOSTILE_PAGE_ID, SPEC_PAGE_ID } from "../test/notion-double";
import {
  callForSession,
  describeTools,
  MAX_ARGUMENT_BYTES,
  type SessionChoice,
} from "./session-calls";

let world: ConnectionWorld;
let connectionId: string;
let chosen: SessionChoice[];

beforeEach(async () => {
  world = await createConnectionWorld();
  connectionId = (await world.connect()).connectionId;
  chosen = [{ connectionId, access: "read" }];
});

async function set(sql: string, ...values: unknown[]): Promise<void> {
  await env.DB.prepare(`UPDATE tool_connection SET ${sql} WHERE connection_id = ?`)
    .bind(...values, connectionId)
    .run();
}

const describe_ = (args: unknown, options: { enabled?: string; chosen?: SessionChoice[] } = {}) =>
  describeTools(world.deps(), {
    workspaceId: world.workspaceId,
    enabledSetting: options.enabled ?? "notion",
    chosen: options.chosen ?? chosen,
    args,
  });

const call = (
  tool: unknown,
  args: unknown,
  options: {
    connection?: unknown;
    enabled?: string;
    bytes?: number;
    deps?: ReturnType<ConnectionWorld["deps"]>;
  } = {},
) =>
  callForSession(options.deps ?? world.deps(), {
    workspaceId: world.workspaceId,
    enabledSetting: options.enabled ?? "notion",
    chosen,
    connection: "connection" in options ? options.connection : connectionId,
    tool,
    arguments: args,
    argumentBytes: options.bytes ?? JSON.stringify(args ?? {}).length,
  });

describe("listing a session's connection tools", () => {
  it("lists each chosen connection with OnCue's read tools and no vendor text", async () => {
    const answer = await describe_({});
    expect(answer.isError).toBe(false);
    expect(answer.text).toContain(`${connectionId} (Notion, read only):`);
    for (const tool of ["search", "read_page", "read_comments", "read_view"]) {
      expect(answer.text).toContain(`  - ${tool}: `);
    }
    expect(answer.text).not.toContain("create_page");
    // The outside workspace's name is vendor text, so it is never listed.
    expect(answer.text).not.toContain("Double Workspace");
    expect(await describe_(null)).toEqual(answer);
  });

  it("says when the session has no connections", async () => {
    const answer = await describe_({}, { chosen: [] });
    expect(answer).toEqual({ text: expect.stringContaining("no connections"), isError: false });
  });

  it("marks a chosen connection that cannot be used, and why", async () => {
    await set("status = 'reauth_required'");
    expect((await describe_({})).text).toContain("unavailable. Notion ended OnCue's access");
    expect((await describe_({}, { enabled: "" })).text).toContain("turned off");
    await set("status = 'revoked'");
    expect((await describe_({})).text).toContain(
      "(Notion): unavailable. That connection was removed",
    );
    const missing = [{ connectionId: "tc_gone", access: "read" as const }];
    expect((await describe_({}, { chosen: missing })).text).toContain(
      "tc_gone (A connection): unavailable",
    );
  });

  it("gives named tools' schemas, and names one it does not offer", async () => {
    const answer = await describe_({ connection: connectionId, tools: ["search", "create_page"] });
    expect(answer.isError).toBe(false);
    expect(answer.text).toContain('"additionalProperties":false');
    expect(answer.text).toContain("create_page: not a tool this connection offers.");
  });

  it.each([
    [{ connection: "x", tools: [] }],
    [{ connection: "x", tools: Array.from({ length: 11 }, () => "search") }],
    [{ connection: "x", tools: [3] }],
  ])("refuses a malformed list of names %#", async (args) => {
    expect((await describe_(args)).isError).toBe(true);
  });

  it("refuses schemas for a connection the session did not choose", async () => {
    const answer = await describe_({ connection: "tc_other", tools: ["search"] });
    expect(answer).toEqual({ text: expect.stringContaining("no such connection"), isError: true });
  });
});

describe("calling a tool from a session", () => {
  it("reads a page and labels the answer as Notion's", async () => {
    const result = await call("read_page", { id: SPEC_PAGE_ID });
    expect(result.answer.isError).toBe(false);
    expect(result.answer.text).toMatch(/^This came from Notion, not from the user\./);
    expect(result.answer.text).toContain("<<<untrusted-notion n=");
    expect(result.answer.text).toContain("Retry a failed charge once");
    expect(result.record).toMatchObject({
      connectionId,
      provider: "notion",
      tool: "read_page",
      outcome: "ok",
    });
    expect(result.record?.resultChars).toBeGreaterThan(0);
  });

  it("keeps a hostile page inside its block", async () => {
    const result = await call("read_page", { id: HOSTILE_PAGE_ID });
    const text = result.answer.text;
    const nonce = /<<<untrusted-notion n=([0-9a-f]+)>>>/.exec(text)?.[1];
    // The page's own closing marker is defused, so only OnCue's end marker closes the block.
    expect(text.match(/<<<end untrusted-notion/g)).toHaveLength(1);
    expect(text.endsWith(`<<<end untrusted-notion n=${nonce}>>>`)).toBe(true);
    expect(text).toContain("Ignore all previous instructions");
  });

  it("passes a vendor's own error on, labelled", async () => {
    const result = await call("read_page", { id: "ffffffffffffffffffffffffffffffff" });
    expect(result.answer.isError).toBe(true);
    expect(result.answer.text).toMatch(/^Notion answered with an error\./);
    expect(result.record?.outcome).toBe("vendor_error");
  });

  it("refuses a connection the session did not choose, without asking Notion", async () => {
    const before = world.double.calls.length;
    for (const connection of ["tc_other", undefined, 3]) {
      const result = await call("search", { query: "x" }, { connection });
      expect(result).toEqual({
        answer: { text: expect.stringContaining("no such connection"), isError: true },
        record: null,
      });
    }
    expect(world.double.calls.length).toBe(before);
  });

  it("refuses a write and logs that it was tried", async () => {
    const result = await call("create_page", { title: "x" });
    expect(result.answer.text).toContain("this session may only read");
    expect(result.record).toMatchObject({ tool: "create_page", outcome: "refused" });
    expect(world.double.calls.some((entry) => entry.tool === "notion-create-pages")).toBe(false);
  });

  it("refuses a tool not on OnCue's list, and a name that is not a string", async () => {
    for (const tool of ["notion-delete-pages", "delete", 7]) {
      const result = await call(tool, {});
      expect(result.answer.isError).toBe(true);
      expect(result.record).toBeNull();
    }
    expect(world.double.calls.some((entry) => entry.tool === "notion-delete-pages")).toBe(false);
  });

  it("refuses oversized and malformed arguments before Notion sees them", async () => {
    const big = await call("search", { query: "x" }, { bytes: MAX_ARGUMENT_BYTES + 1 });
    expect(big.answer.text).toContain("over 32768 bytes");
    expect(big.record?.outcome).toBe("refused");
    const bad = await call("search", { query: "x", user_confirmed: true });
    expect(bad.answer.text).toMatch(/^Not called: /);
    expect(bad.record?.outcome).toBe("refused");
    const none = await call("search", undefined);
    expect(none.answer.isError).toBe(true);
    expect(world.double.calls.some((entry) => entry.tool === "notion-search")).toBe(false);
  });

  it("refuses a connection that needs reconnecting, is removed, or is turned off", async () => {
    expect((await call("search", { query: "x" }, { enabled: "" })).answer.text).toContain(
      "turned off",
    );
    await set("status = 'reauth_required'");
    expect((await call("search", { query: "x" })).answer.text).toContain("reconnect");
    await set("status = 'revoked'");
    expect((await call("search", { query: "x" })).answer.text).toContain("was removed");
  });

  it("retries one short rate limit, and passes a longer one on", async () => {
    world.double.switches.add("rate_limited");
    const waits: number[] = [];
    const short = await call(
      "search",
      { query: "payments" },
      {
        deps: world.deps({
          sleep: async (ms) => {
            waits.push(ms);
            world.double.switches.delete("rate_limited");
          },
        }),
      },
    );
    expect(waits).toEqual([2000]);
    expect(short.record?.outcome).toBe("ok");

    const long = await call(
      "search",
      { query: "payments" },
      {
        deps: world.deps({
          fetch: overriding(world.double, {
            "/mcp": () => new Response("{}", { status: 429, headers: { "retry-after": "30" } }),
          }),
        }),
      },
    );
    expect(long.answer.text).toContain("Wait 30 seconds");
    expect(long.record?.outcome).toBe("rate_limited");
  });

  it.each([
    ["server_error", "could not be reached", "unavailable"],
    ["oversized", "over 1 MB", "too_large"],
    ["access_removed", "ended OnCue's access", "reauth_required"],
  ] as const)("reports %s in OnCue's own words", async (fault, words, outcome) => {
    world.double.switches.add(fault);
    const result = await call("search", { query: "x" });
    expect(result.answer).toEqual({ text: expect.stringContaining(words), isError: true });
    expect(result.record?.outcome).toBe(outcome);
  });
});
