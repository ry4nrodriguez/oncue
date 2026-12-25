import { describe, expect, it } from "@jest/globals";
import { placeAt, placeWords, type Selection } from "./place";

const place = (text: string, selection: Selection | null, words: string) =>
  placeWords(placeAt(text, selection), words);

describe("where dictated words go", () => {
  it("appends to an empty draft, and to one ending in whitespace, without a separator", () => {
    expect(place("", null, "hello")).toBe("hello");
    expect(place("Say ", null, "hello")).toBe("Say hello");
    expect(place("Say\n", null, " hello")).toBe("Say\nhello");
  });

  it("adds a separator after a word, and before following text", () => {
    expect(place("Say", null, "hello")).toBe("Say hello");
    expect(place("Say now", { start: 3, end: 3 }, "hello")).toBe("Say hello now");
    expect(place("now", { start: 0, end: 0 }, "hello")).toBe("hello now");
  });

  it("replaces a selection, and keeps it when nothing is heard", () => {
    expect(place("Say this now", { start: 4, end: 8 }, "hello")).toBe("Say hello now");
    expect(place("Say this now", { start: 4, end: 8 }, " ")).toBe("Say this now");
  });

  it("clamps a selection past the end, and uses the end with none", () => {
    expect(place("Say", { start: 90, end: 99 }, "hello")).toBe("Say hello");
    expect(place("Say", { start: 1, end: 99 }, "o")).toBe("S o");
    expect(place("Say", null, "hello")).toBe("Say hello");
  });
});
