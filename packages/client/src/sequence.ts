/**
 * The rule a client that keeps its own copy of the event log follows: it
 * holds every session sequence from 1 to its last with none missing and none
 * twice. The phone's socket and its local cache both apply it, so the cache
 * and the view on screen always end at the same sequence.
 */

/** Anything that carries the session sequence the Durable Object assigned. */
export type Sequenced = { readonly sessionSequence: number };

export type Continuation<E extends Sequenced> =
  /** What extends the log, in order; empty when everything offered was already held. */
  | { readonly kind: "next"; readonly events: readonly E[] }
  /** Something offered would leave a hole after `through`: nothing of it may be kept. */
  | { readonly kind: "gap"; readonly expected: number; readonly found: number };

/**
 * The events that follow a log held through `through`. Ones at or below it,
 * and repeats inside `events`, are dropped as already held; the rest are put
 * in order and must then run on from `through + 1` with no hole, or the
 * whole offer is a gap.
 */
export function continueFrom<E extends Sequenced>(
  through: number,
  events: readonly E[],
): Continuation<E> {
  const fresh = events
    .filter((event) => event.sessionSequence > through)
    .sort((a, b) => a.sessionSequence - b.sessionSequence);
  const kept: E[] = [];
  let next = through + 1;
  for (const event of fresh) {
    if (event.sessionSequence < next) {
      continue;
    }
    if (event.sessionSequence !== next) {
      return { kind: "gap", expected: next, found: event.sessionSequence };
    }
    kept.push(event);
    next += 1;
  }
  return { kind: "next", events: kept };
}
