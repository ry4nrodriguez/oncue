/**
 * Notion, through its hosted MCP server. Notion's grant acts with everything
 * the person can reach in the workspace they choose; OnCue narrows its use to
 * the tools listed here. Vendor argument names follow the live tool schemas
 * (`notion-search`, `notion-fetch`, `notion-get-comments`,
 * `notion-query-data-sources`); OnCue's names stay its own.
 *
 * Refused whatever the sandbox sends: every other Notion tool; an id that is
 * not a Notion page, database, data source, or view (fetch also opens the
 * person's memory, documentation, and connected apps); and every argument not
 * listed, such as file links, transcripts, SQL, or search filters.
 */

import { flag, onlyKeys, text, wholeNumber } from "../args";
import type { ArgumentCheck, CatalogueTool, ProviderEntry } from "../catalogue";

const UUID_DASHED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PLAIN = /^[0-9a-f]{32}$/i;
/** A Notion id inside a page address: thirty-two hex digits at the end of the last path part. */
const ID_IN_PATH = /(?:^|-)([0-9a-f]{32})$/i;
const SCHEMED = /^(collection|view):\/\/([0-9a-f-]{32,36})$/i;
const DISCUSSION = /^discussion:\/\/[A-Za-z0-9/_-]{1,300}$/;
const CURSOR = /^[A-Za-z0-9_=:/.+-]{1,200}$/;
const MAX_ID_CHARS = 500;

function isUuid(value: string): boolean {
  return UUID_DASHED.test(value) || UUID_PLAIN.test(value);
}

function isNotionHost(host: string): boolean {
  return host === "notion.so" || host === "www.notion.so" || host.endsWith(".notion.site");
}

/** A page address on Notion's own hosts whose last path part ends in an id. */
function notionUrlKind(value: string): "page" | "view" | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !isNotionHost(url.hostname) || url.username !== "") {
    return null;
  }
  const last =
    url.pathname
      .split("/")
      .filter((part) => part !== "")
      .pop() ?? "";
  if (!ID_IN_PATH.test(last)) {
    return null;
  }
  return url.searchParams.has("v") ? "view" : "page";
}

export type NotionIdKind = "page" | "data_source" | "view";

/**
 * What an id names, or null when it is not a Notion page, database, data
 * source, or view. A bare id may be any of the first three; Notion tells them
 * apart itself.
 */
export function notionIdKind(value: string): NotionIdKind | null {
  if (value.length > MAX_ID_CHARS) {
    return null;
  }
  if (isUuid(value)) {
    return "page";
  }
  const schemed = SCHEMED.exec(value);
  if (schemed !== null) {
    return isUuid(schemed[2] as string)
      ? (schemed[1] as string).toLowerCase() === "view"
        ? "view"
        : "data_source"
      : null;
  }
  return notionUrlKind(value);
}

const ID_WORDS =
  "a Notion page, database, or data source id, a collection:// address, or a notion.so page address";

function refuse(why: string): ArgumentCheck {
  return { ok: false, why };
}

function checkSearch(args: unknown): ArgumentCheck {
  const record = onlyKeys(args, ["query", "within_page", "within_data_source", "limit"]);
  if (!record.ok) {
    return record;
  }
  const query = text(record.value.query, "query", { max: 500 });
  if (!query.ok) {
    return query;
  }
  const withinPage = text(record.value.within_page, "within_page", {
    max: MAX_ID_CHARS,
    optional: true,
  });
  if (!withinPage.ok) {
    return withinPage;
  }
  if (withinPage.value !== undefined && notionIdKind(withinPage.value) !== "page") {
    return refuse("within_page must be a Notion page id or page address.");
  }
  const withinSource = text(record.value.within_data_source, "within_data_source", {
    max: MAX_ID_CHARS,
    optional: true,
  });
  if (!withinSource.ok) {
    return withinSource;
  }
  if (withinSource.value !== undefined && notionIdKind(withinSource.value) !== "data_source") {
    return refuse("within_data_source must be a collection:// address from a read_page result.");
  }
  const limit = wholeNumber(record.value.limit, "limit", { min: 1, max: 25 });
  if (!limit.ok) {
    return limit;
  }
  return {
    ok: true,
    vendorArguments: {
      query: query.value,
      query_type: "internal",
      page_size: limit.value ?? 10,
      ...(withinPage.value === undefined ? {} : { page_url: withinPage.value }),
      ...(withinSource.value === undefined ? {} : { data_source_url: withinSource.value }),
    },
  };
}

function checkReadPage(args: unknown): ArgumentCheck {
  const record = onlyKeys(args, ["id", "include_comments"]);
  if (!record.ok) {
    return record;
  }
  const id = text(record.value.id, "id", { max: MAX_ID_CHARS });
  if (!id.ok) {
    return id;
  }
  if (notionIdKind(id.value as string) === null) {
    return refuse(`id must be ${ID_WORDS}.`);
  }
  const comments = flag(record.value.include_comments, "include_comments");
  if (!comments.ok) {
    return comments;
  }
  return {
    ok: true,
    vendorArguments: {
      id: id.value,
      include_discussions: comments.value === true,
      // Signed file links would let the text carry working download addresses.
      include_file_urls: false,
      include_transcript: false,
    },
  };
}

function checkReadComments(args: unknown): ArgumentCheck {
  const record = onlyKeys(args, ["page", "discussion", "cursor"]);
  if (!record.ok) {
    return record;
  }
  const page = text(record.value.page, "page", { max: MAX_ID_CHARS });
  if (!page.ok) {
    return page;
  }
  if (notionIdKind(page.value as string) !== "page") {
    return refuse("page must be a Notion page id or page address.");
  }
  const discussion = text(record.value.discussion, "discussion", { max: 320, optional: true });
  if (!discussion.ok) {
    return discussion;
  }
  if (discussion.value !== undefined && !DISCUSSION.test(discussion.value)) {
    return refuse("discussion must be a discussion:// address from an earlier result.");
  }
  const cursor = text(record.value.cursor, "cursor", { max: 200, optional: true });
  if (!cursor.ok) {
    return cursor;
  }
  if (
    cursor.value !== undefined &&
    (discussion.value === undefined || !CURSOR.test(cursor.value))
  ) {
    return refuse("cursor must be a next-cursor value, sent with its discussion.");
  }
  return {
    ok: true,
    vendorArguments: {
      page_id: page.value,
      ...(discussion.value === undefined ? {} : { discussion_id: discussion.value }),
      ...(cursor.value === undefined ? {} : { cursor: cursor.value }),
    },
  };
}

function checkReadView(args: unknown): ArgumentCheck {
  const record = onlyKeys(args, ["view", "limit", "cursor"]);
  if (!record.ok) {
    return record;
  }
  const view = text(record.value.view, "view", { max: MAX_ID_CHARS });
  if (!view.ok) {
    return view;
  }
  if (notionIdKind(view.value as string) !== "view") {
    return refuse("view must be a saved view's address (with ?v=) or a view:// address.");
  }
  const limit = wholeNumber(record.value.limit, "limit", { min: 1, max: 100 });
  if (!limit.ok) {
    return limit;
  }
  const cursor = text(record.value.cursor, "cursor", { max: 200, optional: true });
  if (!cursor.ok) {
    return cursor;
  }
  if (cursor.value !== undefined && !CURSOR.test(cursor.value)) {
    return refuse("cursor must be the next_cursor value from an earlier result.");
  }
  return {
    ok: true,
    vendorArguments: {
      // View mode: it has no plan quota of its own, unlike SQL.
      data: {
        mode: "view",
        view_url: view.value,
        page_size: limit.value ?? 50,
        ...(cursor.value === undefined ? {} : { start_cursor: cursor.value }),
      },
    },
  };
}

/** Listed so the refusal names them; offered only once writes ask the person first. */
function notYetOffered(): ArgumentCheck {
  return refuse("Changing Notion is not available in OnCue yet.");
}

const WRITE_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;

export const NOTION_TOOLS: readonly CatalogueTool[] = [
  {
    name: "search",
    vendorTool: "notion-search",
    kind: "read",
    description:
      "Search the connected Notion workspace's pages and databases by content. Returns titles, addresses, and short highlights.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Short, specific keywords." },
        within_page: { type: "string", description: "Only this page and the pages under it." },
        within_data_source: {
          type: "string",
          description: "Only this data source, a collection:// address from read_page.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "At most this many results; default 10.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    check: checkSearch,
  },
  {
    name: "read_page",
    vendorTool: "notion-fetch",
    kind: "read",
    description:
      "Read one Notion page, database, data source, or saved view by id or address. Long pages come back marked as truncated.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: `The id or address: ${ID_WORDS}.` },
        include_comments: {
          type: "boolean",
          description: "Also list where the page's discussions are, for read_comments.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    check: checkReadPage,
  },
  {
    name: "read_comments",
    vendorTool: "notion-get-comments",
    kind: "read",
    description: "Read the comments and discussions on a Notion page.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "string", description: "The page's id or address." },
        discussion: {
          type: "string",
          description: "One discussion:// address, for its full thread.",
        },
        cursor: {
          type: "string",
          description: "A discussion's next-cursor, for its older comments.",
        },
      },
      required: ["page"],
      additionalProperties: false,
    },
    check: checkReadComments,
  },
  {
    name: "read_view",
    vendorTool: "notion-query-data-sources",
    kind: "read",
    description:
      "Read the rows of a saved Notion database view, with its own filters and sorts, such as a task board.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          description: "The view's address, with ?v=, or a view:// address.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Rows per page; default 50.",
        },
        cursor: { type: "string", description: "next_cursor from the previous page." },
      },
      required: ["view"],
      additionalProperties: false,
    },
    check: checkReadView,
  },
  {
    name: "create_page",
    vendorTool: "notion-create-pages",
    kind: "write",
    description: "Create one Notion page.",
    inputSchema: WRITE_SCHEMA,
    check: notYetOffered,
  },
  {
    name: "add_to_page",
    vendorTool: "notion-update-page",
    kind: "write",
    description: "Add content to a Notion page.",
    inputSchema: WRITE_SCHEMA,
    check: notYetOffered,
  },
  {
    name: "edit_page",
    vendorTool: "notion-update-page",
    kind: "write",
    description: "Replace text in a Notion page.",
    inputSchema: WRITE_SCHEMA,
    check: notYetOffered,
  },
  {
    name: "set_properties",
    vendorTool: "notion-update-page",
    kind: "write",
    description: "Set a Notion page's properties.",
    inputSchema: WRITE_SCHEMA,
    check: notYetOffered,
  },
  {
    name: "comment",
    vendorTool: "notion-create-comment",
    kind: "write",
    description: "Comment on a Notion page.",
    inputSchema: WRITE_SCHEMA,
    check: notYetOffered,
  },
];

export const NOTION_PROVIDER: ProviderEntry = {
  id: "notion",
  name: "Notion",
  resource: "https://mcp.notion.com/mcp",
  issuer: "https://mcp.notion.com",
  allowedHosts: ["mcp.notion.com"],
  maxGrantDays: 180,
  untrustedSource: "notion",
  removeAccessHint: "In Notion, open Settings, then Connections, and remove OnCue.",
  blurb: "Let a session read your Notion pages, comments, and database views.",
  tools: NOTION_TOOLS,
};
