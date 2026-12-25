import { describe, expect, it } from "@jest/globals";
import { hearWords, NOTHING_HEARD, settleWords, type Transcript, wordsOf } from "./transcript";

const interim = (words: string) => ({ words, final: false });
const final = (words: string) => ({ words, final: true });

function hear(...events: { readonly words: string; readonly final: boolean }[]): Transcript {
  return events.reduce(hearWords, NOTHING_HEARD);
}

describe("the words heard", () => {
  it("shows interim words and replaces them with the next interim", () => {
    expect(wordsOf(hear(interim("fix"), interim("fix the")))).toBe("fix the");
  });

  it("adds a second segment after a final without doubling the first", () => {
    const heard = hear(
      interim("Fix the test"),
      final("Fix the test."),
      interim(" Then"),
      interim(" Then push"),
      final(" Then push."),
    );
    expect(wordsOf(heard)).toBe("Fix the test. Then push.");
  });

  it("puts one space between segments that bring none", () => {
    expect(wordsOf(hear(final("one"), interim("two")))).toBe("one two");
  });

  it("keeps the interim words when the final is empty, and when dictation ends without one", () => {
    expect(wordsOf(hear(interim("half a thought"), final("")))).toBe("half a thought");
    expect(wordsOf(settleWords(hear(interim("half a thought"))))).toBe("half a thought");
    expect(settleWords(NOTHING_HEARD)).toBe(NOTHING_HEARD);
  });

  it("ignores an empty interim", () => {
    expect(wordsOf(hear(interim("kept"), interim(" ")))).toBe("kept");
  });

  it("drops a final that repeats the last segment with no interim between", () => {
    expect(wordsOf(hear(interim("done"), final("done"), final(" done")))).toBe("done");
  });

  it("keeps a word said twice when an interim came between", () => {
    expect(wordsOf(hear(final("very"), interim(" very"), final(" very")))).toBe("very very");
  });
});
