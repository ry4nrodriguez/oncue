/**
 * Markdown as a small tree the screen draws with React Native's own views.
 * markdown-it is pure JavaScript, so it runs in Expo Go; only its tokenizer is
 * used, never its HTML output, and raw HTML in the text stays text. There is
 * no syntax highlighting.
 */
import MarkdownIt from "markdown-it";

type Token = ReturnType<InstanceType<typeof MarkdownIt>["parse"]>[number];

export type Span = {
  readonly text: string;
  readonly bold?: true;
  readonly italic?: true;
  readonly strike?: true;
  readonly code?: true;
  /** Only an http or https link is kept; anything else is shown as its text. */
  readonly href?: string;
};

export type Block =
  | { readonly kind: "paragraph"; readonly spans: readonly Span[] }
  | { readonly kind: "heading"; readonly level: number; readonly spans: readonly Span[] }
  | { readonly kind: "code"; readonly text: string; readonly language: string | null }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly (readonly Block[])[];
    }
  | { readonly kind: "quote"; readonly blocks: readonly Block[] }
  | { readonly kind: "table"; readonly rows: readonly (readonly (readonly Span[])[])[] }
  | { readonly kind: "rule" };

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: false });

function safeHref(href: string | number | null): string | undefined {
  if (typeof href !== "string") {
    return undefined;
  }
  return /^https?:\/\//i.test(href) ? href : undefined;
}

type Style = {
  bold: number;
  italic: number;
  strike: number;
  links: (string | undefined)[];
};

function spanOf(text: string, style: Style, code = false): Span {
  const href = style.links.at(-1);
  return {
    text,
    ...(style.bold > 0 ? { bold: true as const } : {}),
    ...(style.italic > 0 ? { italic: true as const } : {}),
    ...(style.strike > 0 ? { strike: true as const } : {}),
    ...(code ? { code: true as const } : {}),
    ...(href === undefined ? {} : { href }),
  };
}

export function inlineSpans(children: readonly Token[] | null): Span[] {
  const spans: Span[] = [];
  const style: Style = { bold: 0, italic: 0, strike: 0, links: [] };
  for (const token of children ?? []) {
    switch (token.type) {
      case "text":
      case "html_inline":
        if (token.content.length > 0) {
          spans.push(spanOf(token.content, style));
        }
        break;
      case "code_inline":
        spans.push(spanOf(token.content, style, true));
        break;
      case "softbreak":
        spans.push(spanOf(" ", style));
        break;
      case "hardbreak":
        spans.push(spanOf("\n", style));
        break;
      case "image":
        spans.push(spanOf(token.content.length > 0 ? token.content : "image", style));
        break;
      case "strong_open":
        style.bold += 1;
        break;
      case "strong_close":
        style.bold -= 1;
        break;
      case "em_open":
        style.italic += 1;
        break;
      case "em_close":
        style.italic -= 1;
        break;
      case "s_open":
        style.strike += 1;
        break;
      case "s_close":
        style.strike -= 1;
        break;
      case "link_open":
        style.links.push(safeHref(token.attrGet("href")));
        break;
      case "link_close":
        style.links.pop();
        break;
      default:
        break;
    }
  }
  return spans;
}

/** Reads blocks from `index` until the token closing them (`close`), or the end. */
function readBlocks(
  tokens: readonly Token[],
  index: number,
  close: string | null,
): { readonly blocks: Block[]; readonly next: number } {
  const blocks: Block[] = [];
  let at = index;
  while (at < tokens.length) {
    const token = tokens[at] as Token;
    if (close !== null && token.type === close) {
      return { blocks, next: at + 1 };
    }
    switch (token.type) {
      case "paragraph_open": {
        const inline = tokens[at + 1];
        blocks.push({ kind: "paragraph", spans: inlineSpans(inline?.children ?? null) });
        at += 3;
        continue;
      }
      case "heading_open": {
        const inline = tokens[at + 1];
        blocks.push({
          kind: "heading",
          level: Number(token.tag.slice(1)) || 1,
          spans: inlineSpans(inline?.children ?? null),
        });
        at += 3;
        continue;
      }
      case "fence":
      case "code_block": {
        const language = token.info.trim().split(/\s+/)[0] ?? "";
        blocks.push({
          kind: "code",
          text: token.content.replace(/\n$/, ""),
          language: language.length > 0 ? language : null,
        });
        at += 1;
        continue;
      }
      case "bullet_list_open":
      case "ordered_list_open": {
        const ordered = token.type === "ordered_list_open";
        const closeList = ordered ? "ordered_list_close" : "bullet_list_close";
        const start = Number(token.attrGet("start") ?? 1) || 1;
        const items: Block[][] = [];
        at += 1;
        while (at < tokens.length && tokens[at]?.type !== closeList) {
          if (tokens[at]?.type === "list_item_open") {
            const item = readBlocks(tokens, at + 1, "list_item_close");
            items.push(item.blocks);
            at = item.next;
          } else {
            at += 1;
          }
        }
        blocks.push({ kind: "list", ordered, start, items });
        at += 1;
        continue;
      }
      case "blockquote_open": {
        const quote = readBlocks(tokens, at + 1, "blockquote_close");
        blocks.push({ kind: "quote", blocks: quote.blocks });
        at = quote.next;
        continue;
      }
      case "table_open": {
        const rows: Span[][][] = [];
        let row: Span[][] | null = null;
        at += 1;
        while (at < tokens.length && tokens[at]?.type !== "table_close") {
          const cell = tokens[at] as Token;
          if (cell.type === "tr_open") {
            row = [];
          } else if (cell.type === "tr_close" && row !== null) {
            rows.push(row);
            row = null;
          } else if (cell.type === "inline" && row !== null) {
            row.push(inlineSpans(cell.children));
          }
          at += 1;
        }
        blocks.push({ kind: "table", rows });
        at += 1;
        continue;
      }
      case "hr":
        blocks.push({ kind: "rule" });
        at += 1;
        continue;
      case "html_block":
        blocks.push({ kind: "paragraph", spans: [{ text: token.content.trimEnd() }] });
        at += 1;
        continue;
      default:
        at += 1;
    }
  }
  return { blocks, next: at };
}

export function parseMarkdown(text: string): readonly Block[] {
  return readBlocks(markdown.parse(text, {}), 0, null).blocks;
}

/** Reads a text that grows, such as an answer being written; `done` reads it whole once it is finished. */
export type GrowingMarkdown = (text: string, done?: boolean) => readonly Block[];

/**
 * Like `parseMarkdown`, for a text read again each time words are added to
 * its end: only the end is parsed, and a block that came out as it was before
 * is the same object, so the screen draws it once. New words can change how
 * the last block reads, and can join it to the one before, so parsing starts
 * again two blocks back, each after a blank line. A link defined after its
 * use is found only by the whole reading at the end.
 */
export function growingMarkdown(): GrowingMarkdown {
  let text = "";
  let blocks: readonly Block[] = [];
  /** Where parsing starts again, and how many blocks stand before it. */
  let resume = { offset: 0, count: 0 };
  // The link definitions before that point, which later blocks may use. One still being written is not among them.
  let references: NonNullable<Parameters<typeof markdown.parse>[1]["references"]> = {};

  return (next, done = false) => {
    if (next === text && !done) {
      return blocks;
    }
    if (done || !next.startsWith(text) || next.includes("\r")) {
      resume = { offset: 0, count: 0 };
      references = {};
    }
    const tail = next.slice(resume.offset);
    const tokens = markdown.parse(tail, { references: { ...references } });
    const read = readBlocks(tokens, 0, null).blocks;
    const before = blocks;
    const { count } = resume;
    const end = read.map((block, index) => {
      const held = before[count + index];
      return held !== undefined && JSON.stringify(held) === JSON.stringify(block) ? held : block;
    });
    blocks = [...before.slice(0, count), ...end];
    text = next;

    // Every block opens with one token at the top level that says its first line.
    const lines = tail.split("\n");
    const starts: { readonly line: number; readonly index: number }[] = [];
    let index = 0;
    for (const token of tokens) {
      if (token.level === 0 && token.nesting !== -1 && token.map !== null) {
        const line = token.map[0];
        if (line === 0 || lines[line - 1]?.trim() === "") {
          starts.push({ line, index });
        }
        index += 1;
      }
    }
    const start = starts.at(-2);
    if (start !== undefined && start.line > 0 && index === read.length) {
      const skipped = lines.slice(0, start.line).reduce((sum, line) => sum + line.length + 1, 0);
      markdown.parse(tail.slice(0, skipped), { references });
      resume = { offset: resume.offset + skipped, count: resume.count + start.index };
    }
    return blocks;
  };
}
