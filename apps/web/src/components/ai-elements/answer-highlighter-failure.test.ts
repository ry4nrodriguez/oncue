import { describe, expect, it, vi } from "vitest";

// Only the tokenizer is stood in for, to make a grammar fail to load.
const codeToTokens = vi.hoisted(() => vi.fn());
vi.mock("shiki", async (original) => ({
  ...(await original<typeof import("shiki")>()),
  codeToTokens,
}));

import { answerHighlighter } from "./answer-highlighter";

describe("a grammar that fails to load", () => {
  it("leaves the code plain, tells no one, and is tried again when asked again", async () => {
    const options = {
      code: "const broken = true;",
      language: "ts",
      themes: answerHighlighter.getThemes(),
    };
    const heard = vi.fn();
    codeToTokens.mockRejectedValueOnce(new Error("grammar did not load"));
    expect(answerHighlighter.highlight(options, heard)).toBeNull();
    await vi.waitFor(() => expect(codeToTokens).toHaveBeenCalledTimes(1));
    // Let the rejection settle before asking again.
    await Promise.resolve();
    await Promise.resolve();
    expect(heard).not.toHaveBeenCalled();

    codeToTokens.mockResolvedValueOnce({ tokens: [[{ content: options.code }]] });
    expect(answerHighlighter.highlight(options, heard)).toBeNull();
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    expect(codeToTokens).toHaveBeenCalledTimes(2);
  });
});
