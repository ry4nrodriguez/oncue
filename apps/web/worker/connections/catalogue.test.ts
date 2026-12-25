import { describe, expect, it } from "vitest";
import { flag, onlyKeys, text, wholeNumber } from "./args";
import {
  enabledProviders,
  grantExpiry,
  isProviderEnabled,
  lookupTool,
  offeredTools,
  providerById,
} from "./catalogue";
import { NOTION_PROVIDER, notionIdKind } from "./providers/notion";

const PAGE = "1f0a2b3c4d5e6f708192a3b4c5d6e7f8";
const PAGE_DASHED = "1f0a2b3c-4d5e-6f70-8192-a3b4c5d6e7f8";
const SOURCE = `collection://${PAGE_DASHED}`;
const VIEW = `https://www.notion.so/team/Tasks-${PAGE}?v=${PAGE}`;

function check(name: string, args: unknown) {
  const tool = NOTION_PROVIDER.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    throw new Error(`no tool ${name}`);
  }
  return tool.check(args);
}

describe("the catalogue", () => {
  it("knows Notion and nothing else, and ignores inherited names", () => {
    expect(providerById("notion")).toBe(NOTION_PROVIDER);
    expect(providerById("linear")).toBeNull();
    expect(providerById("toString")).toBeNull();
  });

  it("reads ONCUE_CONNECTIONS: unset is off, unknown ids are skipped, repeats count once", () => {
    expect(enabledProviders(undefined)).toEqual([]);
    expect(enabledProviders("")).toEqual([]);
    expect(enabledProviders(" notion , linear, notion")).toEqual([NOTION_PROVIDER]);
    expect(isProviderEnabled("notion", "notion")).toBe(true);
    expect(isProviderEnabled("", "notion")).toBe(false);
  });

  it("limits a grant's life only for a vendor that has a limit", () => {
    const at = new Date("2026-12-03T09:00:00.000Z");
    expect(grantExpiry(NOTION_PROVIDER, at)).toBe("2027-06-01T09:00:00.000Z");
    expect(grantExpiry({ ...NOTION_PROVIDER, maxGrantDays: null }, at)).toBeNull();
  });

  it("offers reads only, and refuses writes and unknown tools by name", () => {
    expect(offeredTools(NOTION_PROVIDER).map((tool) => tool.name)).toEqual([
      "search",
      "read_page",
      "read_comments",
      "read_view",
    ]);
    expect(lookupTool(NOTION_PROVIDER, "search").kind).toBe("found");
    expect(lookupTool(NOTION_PROVIDER, "comment")).toEqual({ kind: "not_offered" });
    expect(lookupTool(NOTION_PROVIDER, "notion-delete-pages")).toEqual({ kind: "unknown" });
  });

  it("lists no vendor text: every description and schema is OnCue's own", () => {
    for (const tool of NOTION_PROVIDER.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description).not.toMatch(/notion-/);
    }
  });
});

describe("argument readers", () => {
  it("onlyKeys refuses non-objects and unlisted keys, and treats absent as empty", () => {
    expect(onlyKeys(undefined, ["a"])).toEqual({ ok: true, value: {} });
    expect(onlyKeys([], ["a"]).ok).toBe(false);
    expect(onlyKeys("x", ["a"]).ok).toBe(false);
    const extra = onlyKeys({ a: 1, b: 2 }, ["a"]);
    expect(extra.ok === false && extra.why).toContain("Not accepted: b");
  });

  it("text trims, bounds, refuses control characters, and allows an absent optional", () => {
    expect(text(undefined, "q", { max: 5, optional: true })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(text(undefined, "q", { max: 5 }).ok).toBe(false);
    expect(text(3, "q", { max: 5 }).ok).toBe(false);
    expect(text(" ab ", "q", { max: 5 })).toEqual({ ok: true, value: "ab" });
    expect(text("a\u0007b", "q", { max: 5 }).ok).toBe(false);
    expect(text("a\nb", "q", { max: 5 }).ok).toBe(true);
    expect(text("   ", "q", { max: 5 }).ok).toBe(false);
    expect(text("abcdef", "q", { max: 5 }).ok).toBe(false);
    expect(text("ab", "q", { min: 3, max: 5 }).ok).toBe(false);
  });

  it("wholeNumber and flag accept absent, refuse the wrong type and out of range", () => {
    expect(wholeNumber(undefined, "n", { min: 1, max: 3 })).toEqual({ ok: true, value: undefined });
    expect(wholeNumber(1.5, "n", { min: 1, max: 3 }).ok).toBe(false);
    expect(wholeNumber("2", "n", { min: 1, max: 3 }).ok).toBe(false);
    expect(wholeNumber(0, "n", { min: 1, max: 3 }).ok).toBe(false);
    expect(wholeNumber(4, "n", { min: 1, max: 3 }).ok).toBe(false);
    expect(wholeNumber(2, "n", { min: 1, max: 3 })).toEqual({ ok: true, value: 2 });
    expect(flag(undefined, "f")).toEqual({ ok: true, value: undefined });
    expect(flag("yes", "f").ok).toBe(false);
    expect(flag(false, "f")).toEqual({ ok: true, value: false });
  });
});

describe("Notion ids", () => {
  it.each([
    [PAGE, "page"],
    [PAGE_DASHED, "page"],
    [SOURCE, "data_source"],
    [`view://${PAGE_DASHED}`, "view"],
    [`https://www.notion.so/team/Spec-${PAGE}`, "page"],
    [`https://notion.so/${PAGE}`, "page"],
    [`https://acme.notion.site/Spec-${PAGE}`, "page"],
    [VIEW, "view"],
  ])("%s is a %s", (value, kind) => {
    expect(notionIdKind(value)).toBe(kind);
  });

  it.each([
    "memory",
    "notion://docs/notion-flavored-markdown-spec",
    `collection://${"z".repeat(32)}`,
    `collection://${"a".repeat(34)}`,
    `http://www.notion.so/${PAGE}`,
    `https://evil.example/${PAGE}`,
    `https://user@www.notion.so/${PAGE}`,
    "https://www.notion.so/no-id-here",
    "https://www.notion.so/",
    "not a url",
    `${PAGE}${"0".repeat(500)}`,
  ])("%s is refused", (value) => {
    expect(notionIdKind(value)).toBeNull();
  });
});

describe("Notion tool arguments", () => {
  it("search maps to Notion's names, defaults the size, and keeps search internal", () => {
    expect(check("search", { query: "payments" })).toEqual({
      ok: true,
      vendorArguments: { query: "payments", query_type: "internal", page_size: 10 },
    });
    expect(
      check("search", { query: "x", within_page: PAGE, within_data_source: SOURCE, limit: 25 }),
    ).toEqual({
      ok: true,
      vendorArguments: {
        query: "x",
        query_type: "internal",
        page_size: 25,
        page_url: PAGE,
        data_source_url: SOURCE,
      },
    });
  });

  it.each([
    [{ query: "x", filters: { title_only: true } }],
    [{ query: "x", query_type: "user" }],
    [{}],
    [{ query: "x", within_page: SOURCE }],
    [{ query: "x", within_page: 3 }],
    [{ query: "x", within_data_source: PAGE }],
    [{ query: "x", within_data_source: 3 }],
    [{ query: "x", limit: 26 }],
    ["x"],
  ])("search refuses %j", (args) => {
    expect(check("search", args).ok).toBe(false);
  });

  it("read_page never asks for file links or transcripts", () => {
    expect(check("read_page", { id: PAGE })).toEqual({
      ok: true,
      vendorArguments: {
        id: PAGE,
        include_discussions: false,
        include_file_urls: false,
        include_transcript: false,
      },
    });
    expect(check("read_page", { id: VIEW, include_comments: true })).toMatchObject({
      ok: true,
      vendorArguments: { include_discussions: true },
    });
  });

  it.each([
    [{ id: "memory" }],
    [{ id: "notion://docs/x" }],
    [{ id: PAGE, include_file_urls: true }],
    [{ id: PAGE, include_comments: "yes" }],
    [{ id: 3 }],
    [[]],
  ])("read_page refuses %j", (args) => {
    expect(check("read_page", args).ok).toBe(false);
  });

  it("read_comments takes a page, a discussion, and a cursor only with its discussion", () => {
    expect(check("read_comments", { page: PAGE })).toEqual({
      ok: true,
      vendorArguments: { page_id: PAGE },
    });
    expect(
      check("read_comments", { page: PAGE, discussion: "discussion://a/b/c", cursor: "abc-1" }),
    ).toEqual({
      ok: true,
      vendorArguments: { page_id: PAGE, discussion_id: "discussion://a/b/c", cursor: "abc-1" },
    });
  });

  it.each([
    [{ page: SOURCE }],
    [{ page: 1 }],
    [{ page: PAGE, discussion: "https://x" }],
    [{ page: PAGE, discussion: 1 }],
    [{ page: PAGE, cursor: "abc" }],
    [{ page: PAGE, discussion: "discussion://a", cursor: "has space" }],
    [{ page: PAGE, discussion: "discussion://a", cursor: 1 }],
    [{ page: PAGE, include_resolved: true }],
    [null],
  ])("read_comments refuses %j", (args) => {
    expect(check("read_comments", args).ok).toBe(false);
  });

  it("read_view runs a saved view in view mode, never SQL", () => {
    expect(check("read_view", { view: VIEW })).toEqual({
      ok: true,
      vendorArguments: { data: { mode: "view", view_url: VIEW, page_size: 50 } },
    });
    expect(check("read_view", { view: VIEW, limit: 5, cursor: "c1" })).toEqual({
      ok: true,
      vendorArguments: {
        data: { mode: "view", view_url: VIEW, page_size: 5, start_cursor: "c1" },
      },
    });
  });

  it.each([
    [{ view: PAGE }],
    [{ view: 2 }],
    [{ view: VIEW, limit: 101 }],
    [{ view: VIEW, cursor: "bad cursor" }],
    [{ view: VIEW, cursor: 2 }],
    [{ view: VIEW, query: "SELECT 1" }],
    [1],
  ])("read_view refuses %j", (args) => {
    expect(check("read_view", args).ok).toBe(false);
  });

  it("refuses every write until approvals exist, including Notion's own confirmation flag", () => {
    for (const name of ["create_page", "add_to_page", "edit_page", "set_properties", "comment"]) {
      expect(check(name, { user_confirmed: true })).toEqual({
        ok: false,
        why: "Changing Notion is not available in OnCue yet.",
      });
    }
  });
});
