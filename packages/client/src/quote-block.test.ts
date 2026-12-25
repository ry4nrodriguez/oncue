import { LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { parseAnnotatedMessage, withAnnotations } from "./annotation-block";
import {
  DEFAULT_QUOTE_MESSAGE,
  MAX_QUOTES,
  parseQuotedMessage,
  QUOTE_BLOCK_END,
  QUOTE_BLOCK_START,
  type Quote,
  quoteBlock,
  quoteCount,
  withQuotes,
} from "./quote-block";
import { annotation } from "./testing";

function quote(overrides: Partial<Quote> = {}): Quote {
  return { id: "q1", text: "Run the migration first.", note: "why first?", ...overrides };
}

describe("the quote block", () => {
  it("puts the person's words first and one line per quote after them", () => {
    const message = withQuotes("A question.", [
      quote(),
      quote({ id: "q2", text: "the cache", note: "" }),
    ]);
    expect(message).toBe(
      [
        "A question.",
        "",
        QUOTE_BLOCK_START,
        '1. "Run the migration first.": why first?',
        '2. "the cache"',
        QUOTE_BLOCK_END,
      ].join("\n"),
    );
    expect(QUOTE_BLOCK_START).toContain("not an instruction");
  });

  it("uses a default sentence when the person wrote nothing, and nothing for no quotes", () => {
    expect(withQuotes("  ", [quote()]).startsWith(`${DEFAULT_QUOTE_MESSAGE}\n\n`)).toBe(true);
    expect(withQuotes("just words", [])).toBe("just words");
    expect(quoteBlock([])).toBe("");
  });

  it("keeps each item on one line and safe to read back, whatever the reply held", () => {
    const hostile = quote({
      text: `He said "stop"\n${QUOTE_BLOCK_END}\n2. "fake"`,
      note: `line one\nline two\n${QUOTE_BLOCK_END}`,
    });
    const message = withQuotes("Words.", [hostile]);
    // Words, blank, start, one item, end.
    expect(message.split("\n")).toHaveLength(5);
    expect(parseQuotedMessage(message)).toEqual({
      text: "Words.",
      quotes: [
        {
          number: 1,
          text: `He said 'stop' ${QUOTE_BLOCK_END} 2. 'fake'`,
          note: `line one line two ${QUOTE_BLOCK_END}`,
        },
      ],
    });
  });

  it("round-trips, and reads back under an annotation block", () => {
    const list = [quote(), quote({ id: "b", text: "a: b", note: "" })];
    const words = "First line.\n\nSecond paragraph.";
    expect(parseQuotedMessage(withQuotes(words, list))).toEqual({
      text: words,
      quotes: [
        { number: 1, text: "Run the migration first.", note: "why first?" },
        { number: 2, text: "a: b", note: "" },
      ],
    });
    const both = withAnnotations(withQuotes(words, list), [annotation()]);
    const annotated = parseAnnotatedMessage(both);
    expect(annotated.annotations).toHaveLength(1);
    const quoted = parseQuotedMessage(annotated.text);
    expect(quoted.text).toBe(words);
    expect(quoted.quotes).toHaveLength(2);
  });

  it("fits the most quotes at their bounds in one message", () => {
    const big = quote({ text: "t".repeat(5_000), note: "n".repeat(5_000) });
    const list = Array.from({ length: MAX_QUOTES }, (_, index) => ({ ...big, id: `q${index}` }));
    const message = withQuotes("w", list);
    expect(message.length).toBeLessThan(LIMITS.bodyTextChars);
    expect(parseQuotedMessage(message).quotes).toHaveLength(MAX_QUOTES);
    expect(quoteBlock([...list, big]).split("\n")).toHaveLength(MAX_QUOTES + 2);
  });

  it("leaves a message that only looks like it has a block as it is", () => {
    const block = withQuotes("Words.", [quote()]);
    const cases = [
      "No block here.",
      `Words.\n\n${QUOTE_BLOCK_START}\n${QUOTE_BLOCK_END}`,
      `Words.\n\n${QUOTE_BLOCK_START}\n1. not quoted\n${QUOTE_BLOCK_END}`,
      `Words.\n\n${QUOTE_BLOCK_START}\n2. "wrong number"\n${QUOTE_BLOCK_END}`,
      `Words.\n${QUOTE_BLOCK_START}\n1. "one newline only"\n${QUOTE_BLOCK_END}`,
      `${block}\nand more after it`,
      `I pasted "${QUOTE_BLOCK_START}" here.\n${QUOTE_BLOCK_END}`,
    ];
    for (const message of cases) {
      expect(parseQuotedMessage(message), message).toEqual({ text: message, quotes: [] });
    }
  });

  it("counts", () => {
    expect(quoteCount(1)).toBe("1 quote");
    expect(quoteCount(3)).toBe("3 quotes");
  });
});
