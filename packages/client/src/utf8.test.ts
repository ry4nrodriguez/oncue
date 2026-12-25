import { describe, expect, it } from "vitest";
import { utf8Decode, utf8Encode, utf8Length } from "./utf8";

const bytes = (...values: number[]) => new Uint8Array(values);

describe("utf8Encode", () => {
  it("encodes one, two, three and four byte characters", () => {
    expect([...utf8Encode("a")]).toEqual([0x61]);
    expect([...utf8Encode("é")]).toEqual([0xc3, 0xa9]);
    expect([...utf8Encode("€")]).toEqual([0xe2, 0x82, 0xac]);
    expect([...utf8Encode("\u{1F600}")]).toEqual([0xf0, 0x9f, 0x98, 0x80]);
    expect([...utf8Encode("")]).toEqual([]);
  });

  it("encodes a lone surrogate of either half as U+FFFD", () => {
    expect([...utf8Encode("\uD83D")]).toEqual([0xef, 0xbf, 0xbd]);
    expect([...utf8Encode("\uDE00x")]).toEqual([0xef, 0xbf, 0xbd, 0x78]);
    expect([...utf8Encode("\uD83Dx")]).toEqual([0xef, 0xbf, 0xbd, 0x78]);
  });
});

describe("utf8Length", () => {
  it("counts what the encoder would give", () => {
    for (const text of [
      "",
      "a",
      "é",
      "€",
      "\u{1F600}",
      "\uD83D",
      "\uDE00",
      "\uD83Dx",
      "a€\u{1F600}",
    ]) {
      expect(utf8Length(text)).toBe(utf8Encode(text).length);
    }
  });
});

describe("utf8Decode", () => {
  it("decodes what the encoder gives", () => {
    expect(utf8Decode(utf8Encode("a é € \u{1F600}"))).toBe("a é € \u{1F600}");
    expect(utf8Decode(bytes())).toBe("");
  });

  it("drops a leading byte-order mark and keeps a later one", () => {
    expect(utf8Decode(bytes(0xef, 0xbb, 0xbf, 0x61))).toBe("a");
    expect(utf8Decode(bytes(0x61, 0xef, 0xbb, 0xbf))).toBe("a﻿");
  });

  it("replaces each malformed run with one U+FFFD and reads the next byte afresh", () => {
    // A byte that never starts a sequence.
    expect(utf8Decode(bytes(0x80))).toBe("�");
    expect(utf8Decode(bytes(0xc0, 0xaf))).toBe("��");
    expect(utf8Decode(bytes(0xf5))).toBe("�");
    // A sequence cut short by an ASCII byte, and by the end.
    expect(utf8Decode(bytes(0xe2, 0x82, 0x61))).toBe("�a");
    expect(utf8Decode(bytes(0xe2, 0x82))).toBe("�");
    // Overlong and surrogate forms are refused at their second byte.
    expect(utf8Decode(bytes(0xe0, 0x80, 0x80))).toBe("���");
    expect(utf8Decode(bytes(0xed, 0xa0, 0x80))).toBe("���");
    expect(utf8Decode(bytes(0xf0, 0x80, 0x80, 0x80))).toBe("����");
    // Past U+10FFFF.
    expect(utf8Decode(bytes(0xf4, 0x90, 0x80, 0x80))).toBe("����");
    expect(utf8Decode(bytes(0xf4, 0x8f, 0xbf, 0xbf))).toBe("\u{10FFFF}");
  });
});
