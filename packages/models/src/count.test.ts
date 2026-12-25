import { describe, expect, it } from "vitest";
import { countCall, inputSide, withoutOutput } from "./count";

describe("countCall", () => {
  it("takes Anthropic's 1-hour writes out of its write total", () => {
    expect(
      countCall("anthropic", { cacheWriteTokens: 10, cacheWriteLongTokens: 4, inputTokens: 1 }),
    ).toMatchObject({ input: 1, cacheWriteShort: 6, cacheWriteLong: 4 });
  });

  it("reads a write total smaller than its long part as that part", () => {
    expect(countCall("anthropic", { cacheWriteTokens: 2, cacheWriteLongTokens: 5 })).toMatchObject({
      cacheWriteShort: 0,
      cacheWriteLong: 5,
    });
  });

  it("reads missing counters as zero", () => {
    const none = {
      input: 0,
      cacheRead: 0,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      output: 0,
      reasoning: 0,
    };
    expect(countCall("anthropic", {})).toEqual(none);
    expect(countCall("openai-responses", {})).toEqual(none);
  });

  it("holds at zero an OpenAI report whose parts exceed their total", () => {
    expect(
      countCall("openai-responses", {
        inputTokens: 5,
        cacheReadTokens: 4,
        cacheWriteTokens: 3,
        outputTokens: 1,
        reasoningTokens: 2,
      }),
    ).toMatchObject({ input: 0, output: 0, reasoning: 2 });
  });

  it("splits OpenAI's long cache writes from its short ones", () => {
    expect(
      countCall("openai-responses", {
        inputTokens: 100,
        cacheWriteTokens: 30,
        cacheWriteLongTokens: 10,
      }),
    ).toMatchObject({ input: 70, cacheWriteShort: 20, cacheWriteLong: 10 });
  });
});

describe("inputSide and withoutOutput", () => {
  const call = countCall("anthropic", {
    inputTokens: 1,
    cacheReadTokens: 2,
    cacheWriteTokens: 7,
    cacheWriteLongTokens: 4,
    outputTokens: 9,
  });

  it("sums every kind of input", () => {
    expect(inputSide(call)).toBe(10);
  });

  it("drops what an answer cut short had not reported", () => {
    expect(withoutOutput({ ...call, reasoning: 3 })).toEqual({ ...call, output: 0, reasoning: 0 });
  });
});
