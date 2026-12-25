import { describe, expect, it, vi } from "vitest";
import { answerHighlighter } from "./answer-highlighter";
import { CODE_THEMES } from "./code-block";

const THEMES = answerHighlighter.getThemes();

describe("the highlighter for a fence in an answer", () => {
  it("names itself as the renderer expects and offers the bundled grammars", () => {
    expect(answerHighlighter.name).toBe("shiki");
    expect(answerHighlighter.type).toBe("code-highlighter");
    expect(THEMES).toEqual([...CODE_THEMES]);
    expect(answerHighlighter.getSupportedLanguages()).toContain("typescript");
  });

  it("knows a grammar by its name or alias, and nothing else", () => {
    expect(answerHighlighter.supportsLanguage("ts")).toBe(true);
    expect(answerHighlighter.supportsLanguage(" TypeScript ")).toBe(true);
    expect(answerHighlighter.supportsLanguage("no-such-language")).toBe(false);
    // A name from a model's message is never read off the prototype.
    expect(answerHighlighter.supportsLanguage("constructor")).toBe(false);
  });

  it("answers later with tokens that carry both themes, then at once from then on", async () => {
    const options = { code: "const budget = 5;", language: "ts", themes: THEMES };
    const heard = vi.fn();
    expect(answerHighlighter.highlight(options, heard)).toBeNull();
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));

    const result = heard.mock.calls[0]?.[0];
    const tokens = result.tokens.flat();
    expect(tokens.map((token: { content: string }) => token.content).join("")).toBe(options.code);
    // The dark theme's colour rides beside the light one's, for `dark:` to pick.
    expect(
      tokens.some(
        (token: { htmlStyle?: Record<string, string> }) =>
          token.htmlStyle?.color !== undefined && token.htmlStyle["--shiki-dark"] !== undefined,
      ),
    ).toBe(true);

    const again = vi.fn();
    expect(answerHighlighter.highlight(options, again)).toBe(result);
    expect(again).not.toHaveBeenCalled();
  });

  it("highlights one block once, however many callers ask while it is in hand", async () => {
    const options = { code: "let shared = 1;", language: "ts", themes: THEMES };
    const first = vi.fn();
    const second = vi.fn();
    expect(answerHighlighter.highlight(options, first)).toBeNull();
    expect(answerHighlighter.highlight(options, second)).toBeNull();
    // A caller with nothing to tell is not an error.
    expect(answerHighlighter.highlight(options)).toBeNull();
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second.mock.calls[0]?.[0]).toBe(first.mock.calls[0]?.[0]);
  });

  it("finishes without a listener", async () => {
    const options = { code: "let quiet = 2;", language: "ts", themes: THEMES };
    expect(answerHighlighter.highlight(options)).toBeNull();
    await vi.waitFor(() => expect(answerHighlighter.highlight(options)).not.toBeNull());
  });

  it("leaves an unknown language plain and tells no one", () => {
    const heard = vi.fn();
    expect(
      answerHighlighter.highlight(
        { code: "x", language: "no-such-language", themes: THEMES },
        heard,
      ),
    ).toBeNull();
    expect(heard).not.toHaveBeenCalled();
  });

  it("keeps a bounded number of finished highlights", async () => {
    const first = { code: "const kept = 0;", language: "ts", themes: THEMES };
    expect(answerHighlighter.highlight(first)).toBeNull();
    await vi.waitFor(() => expect(answerHighlighter.highlight(first)).not.toBeNull());
    // Enough new blocks to push the first one out.
    const later = Array.from({ length: 200 }, (_, index) => ({
      code: `const n${index} = ${index};`,
      language: "ts",
      themes: THEMES,
    }));
    for (const options of later) {
      answerHighlighter.highlight(options);
    }
    const last = later[later.length - 1];
    await vi.waitFor(() => expect(last && answerHighlighter.highlight(last)).not.toBeNull());
    await vi.waitFor(() => expect(answerHighlighter.highlight(later[0] ?? first)).not.toBeNull());
    // Asked again, the first is highlighted afresh rather than found.
    expect(answerHighlighter.highlight(first)).toBeNull();
  });
});
