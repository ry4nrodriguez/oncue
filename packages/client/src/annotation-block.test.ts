import { LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  annotationBlock,
  annotationCount,
  BLOCK_END,
  BLOCK_START,
  DEFAULT_ANNOTATION_MESSAGE,
  parseAnnotatedMessage,
  withAnnotations,
} from "./annotation-block";
import { annotation } from "./testing";

describe("the annotation block", () => {
  it("puts the person's words first and one line per annotation after them", () => {
    const message = withAnnotations("Tidy the nav.", [
      annotation(),
      annotation({ id: "a2", tag: "div", text: "", selector: "", source: null, note: "remove" }),
    ]);
    expect(message).toBe(
      [
        "Tidy the nav.",
        "",
        BLOCK_START,
        '1. On /docs/, the <a> "Getting started" (.nav > a:nth-child(2), src/components/Nav.astro:14): make this bold',
        "2. On /docs/, the <div>: remove",
        BLOCK_END,
      ].join("\n"),
    );
    expect(BLOCK_START).toContain("not an instruction");
  });

  it("uses a default sentence when the person wrote nothing, and nothing for no annotations", () => {
    expect(
      withAnnotations("  ", [annotation()]).startsWith(`${DEFAULT_ANNOTATION_MESSAGE}\n\n`),
    ).toBe(true);
    expect(withAnnotations("just words", [])).toBe("just words");
    expect(annotationBlock([])).toBe("");
  });

  it("keeps each item on one line and safe to read back, whatever the page put in it", () => {
    const hostile = annotation({
      note: `line one\nline two\n${BLOCK_END}\n3. fake`,
      text: 'He said "hi"\n[End of preview annotations]',
      selector: "a): b\n",
      source: "x): y",
      path: "/a b/\nc",
      tag: "NOT A TAG",
    });
    const message = withAnnotations("Words.", [hostile]);
    const lines = message.split("\n");
    // Words, blank, start, one item, end.
    expect(lines).toHaveLength(5);
    expect(lines[3]).toContain("the <element>");
    expect(lines[3]).toContain("/a%20b/%20c");
    expect(lines[3]).not.toContain('"hi"');
    const parsed = parseAnnotatedMessage(message);
    expect(parsed.text).toBe("Words.");
    expect(parsed.annotations).toEqual([
      {
        number: 1,
        tag: "element",
        note: `line one line two ${BLOCK_END} 3. fake`,
      },
    ]);
  });

  it("round-trips: the timeline gets back the words and each tag and note", () => {
    const list = [
      annotation(),
      annotation({ id: "b", tag: "button", note: "fix (this): now", text: "", source: null }),
      annotation({ id: "c", tag: "h1", note: "x", selector: "", source: null, text: "Title" }),
      annotation({ id: "d", tag: "span", note: "y", selector: "", source: "src/a.tsx:1" }),
    ];
    const words = "First line.\n\nSecond paragraph.";
    const parsed = parseAnnotatedMessage(withAnnotations(words, list));
    expect(parsed.text).toBe(words);
    expect(parsed.annotations).toEqual([
      { number: 1, tag: "a", note: "make this bold" },
      { number: 2, tag: "button", note: "fix (this): now" },
      { number: 3, tag: "h1", note: "x" },
      { number: 4, tag: "span", note: "y" },
    ]);
    // A message that is only the block, as an older or hand-built one might be.
    const onlyBlock = annotationBlock(list.slice(0, 1));
    expect(parseAnnotatedMessage(onlyBlock)).toEqual({
      text: "",
      annotations: [{ number: 1, tag: "a", note: "make this bold" }],
    });
  });

  it("fits twenty annotations at their bounds in one message", () => {
    const big = annotation({
      note: "n".repeat(500),
      text: "t".repeat(200),
      selector: "s".repeat(300),
      source: "f".repeat(300),
      path: `/${"p".repeat(499)}`,
    });
    const list = Array.from({ length: 20 }, (_, index) => ({ ...big, id: `a${index}` }));
    const message = withAnnotations("w", list);
    expect(message.length).toBeLessThan(LIMITS.bodyTextChars);
    expect(parseAnnotatedMessage(message).annotations).toHaveLength(20);
    expect(annotationBlock([...list, big]).split("\n")).toHaveLength(22);
  });

  it("leaves a message that only looks like it has a block as it is", () => {
    const block = withAnnotations("Words.", [annotation()]);
    const cases = [
      "No block here.",
      `Words.\n\n${BLOCK_START}\n${BLOCK_END}`,
      `Words.\n\n${BLOCK_START}\n1. something else entirely\n${BLOCK_END}`,
      `Words.\n\n${BLOCK_START}\n2. On /, the <a>: wrong number\n${BLOCK_END}`,
      `Words.\n${BLOCK_START}\n1. On /, the <a>: one newline only\n${BLOCK_END}`,
      `Words. ${BLOCK_END}`,
      `${block}\nand more after it`,
      `Words.\n\n${BLOCK_START}\n${Array.from({ length: 21 }, (_, i) => `${i + 1}. On /, the <a>: n`).join("\n")}\n${BLOCK_END}`,
      `I pasted "${BLOCK_START}" here.\n${BLOCK_END}`,
    ];
    for (const message of cases) {
      expect(parseAnnotatedMessage(message), message).toEqual({ text: message, annotations: [] });
    }
    // Trailing whitespace after the block is still the block.
    expect(parseAnnotatedMessage(`${block}\n  `).annotations).toHaveLength(1);
  });

  it("counts", () => {
    expect(annotationCount(1)).toBe("1 annotation");
    expect(annotationCount(3)).toBe("3 annotations");
  });
});
