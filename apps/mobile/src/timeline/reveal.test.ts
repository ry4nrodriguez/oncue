import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, renderHook } from "@testing-library/react-native";
import { AccessibilityInfo } from "react-native";
import { MOST_BEHIND, nextShown, SETTLED_TRAIL_MS, STEP_MS, TRAIL_MS, useRevealed } from "./reveal";

describe("how much of a growing text to show next", () => {
  it("always moves on, faster the further behind it is, and never past the end", () => {
    expect(nextShown("abc", 2, STEP_MS)).toBe(3);
    expect(nextShown("a".repeat(100), 0, STEP_MS)).toBeGreaterThan(
      nextShown("a".repeat(20), 0, STEP_MS),
    );
    expect(nextShown("a".repeat(100), 0, TRAIL_MS * 4)).toBe(100);
    expect(nextShown("abc", 3, STEP_MS)).toBe(3);
    // Settled text catches up sooner.
    expect(nextShown("a".repeat(100), 0, STEP_MS, SETTLED_TRAIL_MS)).toBeGreaterThan(
      nextShown("a".repeat(100), 0, STEP_MS),
    );
  });

  it("shows text arriving in lumps at a steady pace, never more than the trail behind", () => {
    const steps: number[] = [];
    let whole = "";
    let shown = 0;
    // Forty-two characters every batch, as a model of 30 deltas a second gives.
    for (let at = 0; at < 3_000; at += STEP_MS) {
      if (at % 100 < STEP_MS) {
        whole += "a".repeat(42);
      }
      const next = nextShown(whole, shown, STEP_MS);
      if (at > 1_000) {
        steps.push(next - shown);
        expect(whole.length - next).toBeLessThan(42 * 4);
      }
      shown = next;
    }
    expect(Math.min(...steps)).toBeGreaterThan(8);
    expect(Math.max(...steps)).toBeLessThan(22);
  });

  it("jumps ahead when far behind", () => {
    const text = "a".repeat(5_000);
    expect(nextShown(text, 10, STEP_MS)).toBeGreaterThan(text.length - MOST_BEHIND);
  });

  it("never cuts inside a character: surrogates, accents, skin tones, joined emoji", () => {
    for (const character of [
      "\u{1F600}",
      "e\u0301",
      "\u{1F44D}\u{1F3FD}",
      "\u{1F469}\u200D\u{1F4BB}",
      "\u2764\uFE0F",
    ]) {
      const whole = `ab${character}${character}cd`;
      const whereAllowed = new Set([0, 1, 2, 2 + character.length]);
      for (let at = 2 + 2 * character.length; at <= whole.length; at += 1) {
        whereAllowed.add(at);
      }
      for (let shown = 0; shown < whole.length; shown = nextShown(whole, shown, 1)) {
        expect(whereAllowed.has(shown)).toBe(true);
      }
    }
  });
});

describe("the text a row draws", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const pass = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
    });

  it("shows what is there at first whole, and paces only what is added", async () => {
    const hook = await renderHook((props: { text: string }) => useRevealed(props.text, true), {
      initialProps: { text: "Already here." },
    });
    expect(hook.result.current).toBe("Already here.");

    const longer = `Already here. ${"More words. ".repeat(10)}`;
    await hook.rerender({ text: longer });
    expect(hook.result.current).toBe("Already here.");
    await pass(100);
    const partly = hook.result.current;
    expect(partly.length).toBeGreaterThan("Already here.".length);
    expect(partly.length).toBeLessThan(longer.length);
    expect(longer.startsWith(partly)).toBe(true);
    await pass(3_000);
    expect(hook.result.current).toBe(longer);

    // Caught up, it starts again for the next words.
    await hook.rerender({ text: `${longer}And the end.` });
    await pass(1_000);
    expect(hook.result.current).toBe(`${longer}And the end.`);
  });

  it("shows text that was replaced rather than extended at once", async () => {
    const hook = await renderHook((props: { text: string }) => useRevealed(props.text, true), {
      initialProps: { text: "One text" },
    });
    await hook.rerender({ text: "Quite another, and longer" });
    expect(hook.result.current).toBe("Quite another, and longer");
    await hook.rerender({ text: "Quite another, and longer still" });
    await pass(1_000);
    expect(hook.result.current).toBe("Quite another, and longer still");
  });

  it("paces nothing when the person asked for less motion", async () => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    const hook = await renderHook((props: { text: string }) => useRevealed(props.text, true), {
      initialProps: { text: "a" },
    });
    await pass(0);
    await hook.rerender({ text: "a whole sentence" });
    expect(hook.result.current).toBe("a whole sentence");
  });
});
