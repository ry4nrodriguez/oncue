import { KEEPALIVE_REPLY } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { continueFrom } from "./sequence";
import { parseFrame } from "./transport";

const at = (...sequences: number[]) => sequences.map((sessionSequence) => ({ sessionSequence }));
const sequencesOf = (result: ReturnType<typeof continueFrom>) =>
  result.kind === "next" ? result.events.map((event) => event.sessionSequence) : result;

describe("continueFrom", () => {
  it("keeps what follows the log in order", () => {
    expect(sequencesOf(continueFrom(0, at(1, 2, 3)))).toEqual([1, 2, 3]);
    expect(sequencesOf(continueFrom(3, at(4)))).toEqual([4]);
  });

  it("drops what is already held, so a batch replayed twice adds nothing", () => {
    expect(sequencesOf(continueFrom(3, at(1, 2, 3)))).toEqual([]);
    expect(sequencesOf(continueFrom(2, at(1, 2, 3, 4)))).toEqual([3, 4]);
  });

  it("puts a batch that arrives out of order in order, and drops repeats inside it", () => {
    expect(sequencesOf(continueFrom(0, at(3, 1, 2, 2)))).toEqual([1, 2, 3]);
  });

  it("refuses the whole offer when it would leave a hole", () => {
    expect(continueFrom(2, at(4, 5))).toEqual({ kind: "gap", expected: 3, found: 4 });
    expect(continueFrom(0, at(1, 2, 4))).toEqual({ kind: "gap", expected: 3, found: 4 });
  });

  it("takes an empty offer as nothing to add", () => {
    expect(sequencesOf(continueFrom(7, []))).toEqual([]);
  });
});

describe("the keepalive's reply on the socket", () => {
  it("is not a frame the store reads", () => {
    expect(parseFrame(KEEPALIVE_REPLY)).toEqual({ kind: "unknown" });
  });
});
