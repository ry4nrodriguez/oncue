/**
 * Words being written appear a few at a time on the screen's own clock. They
 * reach the phone in uneven pieces, and the screen applies those in batches,
 * so showing each batch whole would make the text jump; the row catches up
 * with what has arrived instead, faster the further behind it is.
 */
import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "../ui/motion";

/** How long the shown text trails what arrived: long enough to bridge two batches, short enough not to feel late. */
export const TRAIL_MS = 250;
/** Once the answer is whole, so its last words do not land well after the marks that say it is finished. */
export const SETTLED_TRAIL_MS = 100;
/** The fewest characters a step adds, so the last few do not dribble in. */
const LEAST_STEP = 2;
/** The shortest time between two steps: thirty a second read as continuous at half the cost of every frame. */
export const STEP_MS = 30;
/** Further behind than this (a long gap in the link, the app coming back) the text jumps ahead. */
export const MOST_BEHIND = 600;

/** Marks that belong to the character before them: accents, emoji presentation, keycaps, skin tones. */
const JOINED: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f],
  [0x200d, 0x200d],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
  [0x1f3fb, 0x1f3ff],
];

/** Whether a cut at `at` would split one character as the reader sees it. */
function splitsCharacter(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) {
    return false;
  }
  const next = text.codePointAt(at) ?? 0;
  return (
    (next >= 0xdc00 && next <= 0xdfff) ||
    text.charCodeAt(at - 1) === 0x200d ||
    JOINED.some(([from, to]) => next >= from && next <= to)
  );
}

/** How much of `text` to show next, `elapsed` ms after showing `shown` characters of it. */
export function nextShown(
  text: string,
  shown: number,
  elapsed: number,
  trail: number = TRAIL_MS,
): number {
  const from = Math.max(shown, text.length - MOST_BEHIND);
  const behind = text.length - from;
  const step = Math.max(LEAST_STEP, Math.ceil(behind * Math.min(1, elapsed / trail)));
  let at = Math.min(text.length, from + step);
  while (splitsCharacter(text, at)) {
    at += 1;
  }
  return at;
}

/**
 * The part of `text` to draw now. Only words that arrive after the row appears
 * are paced, so opening a session or scrolling back never replays an answer.
 */
export function useRevealed(text: string, writing: boolean): string {
  const still = useReducedMotion();
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  latest.current = text;
  const trail = writing ? TRAIL_MS : SETTLED_TRAIL_MS;
  const paced = !still && shown.length < text.length && text.startsWith(shown);

  useEffect(() => {
    if (!paced) {
      setShown(text);
    }
  }, [paced, text]);

  useEffect(() => {
    if (!paced) {
      return;
    }
    let last = Date.now();
    let frame = requestAnimationFrame(function step() {
      frame = requestAnimationFrame(step);
      const elapsed = Date.now() - last;
      if (elapsed < STEP_MS) {
        return;
      }
      last += elapsed;
      setShown((current) => {
        const whole = latest.current;
        return whole.startsWith(current)
          ? whole.slice(0, nextShown(whole, current.length, elapsed, trail))
          : whole;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [paced, trail]);

  return paced ? shown : text;
}
