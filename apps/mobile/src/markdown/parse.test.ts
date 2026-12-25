import { describe, expect, it } from "@jest/globals";
import { growingMarkdown, parseMarkdown } from "./parse";

describe("the Markdown reader", () => {
  it("reads paragraphs with bold, italic, inline code, and safe links", () => {
    expect(
      parseMarkdown(
        "Run **this** _now_ with `pnpm test`, see [docs](https://example.com) or [x](javascript:alert(1)).",
      ),
    ).toEqual([
      {
        kind: "paragraph",
        spans: [
          { text: "Run " },
          { text: "this", bold: true },
          { text: " " },
          { text: "now", italic: true },
          { text: " with " },
          { text: "pnpm test", code: true },
          { text: ", see " },
          { text: "docs", href: "https://example.com" },
          { text: " or [x](javascript:alert(1))." },
        ],
      },
    ]);
  });

  it("shows a link that is not http or https as plain text", () => {
    expect(parseMarkdown("[mail](mailto:someone@example.com)")).toEqual([
      { kind: "paragraph", spans: [{ text: "mail" }] },
    ]);
  });

  it("keeps a fenced code block whole, with its language, for a sideways scroll", () => {
    expect(parseMarkdown("```ts\nconst a = 1;\nconst b = 2;\n```")).toEqual([
      { kind: "code", text: "const a = 1;\nconst b = 2;", language: "ts" },
    ]);
  });

  it("reads headings, lists, quotes, tables, and rules", () => {
    const blocks = parseMarkdown(
      "# Title\n\n3. three\n4. four\n\n- a\n- b\n\n> quoted\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---",
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      "heading",
      "list",
      "list",
      "quote",
      "table",
      "rule",
    ]);
    expect(blocks[1]).toMatchObject({ ordered: true, start: 3 });
    expect(blocks[4]).toMatchObject({
      rows: [
        [[{ text: "a" }], [{ text: "b" }]],
        [[{ text: "1" }], [{ text: "2" }]],
      ],
    });
  });

  it("leaves raw HTML as text", () => {
    expect(parseMarkdown("<b>hi</b>")).toEqual([
      { kind: "paragraph", spans: [{ text: "<b>hi</b>" }] },
    ]);
  });
});

describe("the Markdown reader for a text that grows", () => {
  const ANSWER = [
    "# What changed",
    "The retry loop in `queue.ts` now waits **longer** each time.",
    "It stops after *five* tries. See [the docs](https://example.com/retry).",
    "",
    "- one item",
    "- another, with `code`",
    "",
    "- a third after a blank line",
    "",
    "  with a second paragraph",
    "",
    "1. first",
    "",
    "2. second",
    "3. third",
    "",
    "> quoted words",
    "> over two lines",
    "",
    "```ts",
    "const tries = 5;",
    "",
    "- not a list: it is code",
    "```",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "Heading by underline",
    "---",
    "",
    "[ref]: https://example.com/ref",
    "",
    "A [reference][ref], a line",
    "#hash that is not a heading",
    "",
    "***",
    "",
    "    indented code",
    "",
    "The end.",
  ].join("\n");

  it("reads the same as the whole text at every length, one character at a time or in pieces", () => {
    for (const size of [1, 3, 7, 40]) {
      const read = growingMarkdown();
      for (let at = size; at < ANSWER.length + size; at += size) {
        const text = ANSWER.slice(0, at);
        expect(read(text)).toEqual(parseMarkdown(text));
      }
    }
  });

  it("keeps the blocks before the end as the same objects", () => {
    const read = growingMarkdown();
    const before = read("one\n\ntwo\n\nthree\n\nfo");
    const after = read("one\n\ntwo\n\nthree\n\nfour");
    expect(after.slice(0, 3).every((block, index) => block === before[index])).toBe(true);
    expect(after[3]).not.toBe(before[3]);
  });

  it("finds a link defined after its use once the text is done, keeping the rest as it was", () => {
    const text = "See [it][late].\n\ntwo\n\nthree\n\n[late]: https://example.com/late\n";
    const read = growingMarkdown();
    let growing = read("");
    for (let at = 1; at <= text.length; at += 1) {
      growing = read(text.slice(0, at));
    }
    const settled = read(text, true);
    expect(settled).toEqual(parseMarkdown(text));
    expect(settled[1]).toBe(growing[1]);
  });

  it("starts over for a text that is not the last one with more at its end", () => {
    const read = growingMarkdown();
    read("one\n\ntwo\n\nthree\n\nfour");
    expect(read("# Another")).toEqual(parseMarkdown("# Another"));
    expect(read("a\r\n\r\nb\r\n\r\nc")).toEqual(parseMarkdown("a\r\n\r\nb\r\n\r\nc"));
  });
});
