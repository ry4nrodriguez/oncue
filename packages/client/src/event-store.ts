import {
  applyEvent,
  applyLiveEvent,
  type CommittedEvent,
  discardLive,
  type EphemeralEventType,
  emptyView,
  foldEvents,
  type ProtocolEventOf,
  type SessionView,
  stepOver,
} from "@oncue/protocol";
import { type HeldEvent, isUnreadableEntry } from "./transport";

/**
 * A thin binding around the protocol's fold (`view.ts`), which the Durable
 * Object shares, so ordering and deduplication rules live there, not here.
 */
export type SessionStore = {
  readonly view: SessionView;
};

export function emptyStore(): SessionStore {
  return { view: emptyView() };
}

/**
 * Durable history. Ordering, deduplication and gap-filling belong to the
 * fold; an entry this build cannot read only advances the sequence.
 */
export function commitEvent(store: SessionStore, event: HeldEvent): SessionStore {
  const view = isUnreadableEntry(event)
    ? stepOver(store.view, event.sessionSequence)
    : applyEvent(store.view, event as CommittedEvent);
  return view === store.view ? store : { view };
}

/** The whole batch in one fold, because folding one event at a time copies the view's maps for each. */
export function commitEvents(store: SessionStore, events: Iterable<HeldEvent>): SessionStore {
  const view = foldEvents(events, store.view);
  return view === store.view ? store : { view };
}

/** Transient deltas. Never history, and discarded rather than reconciled. */
export function liveEvent(
  store: SessionStore,
  event: ProtocolEventOf<EphemeralEventType>,
): SessionStore {
  const view = applyLiveEvent(store.view, event);
  return view === store.view ? store : { view };
}

/** Called before replay; the replayed committed events carry everything durable. */
export function dropLive(store: SessionStore): SessionStore {
  const view = discardLive(store.view);
  return view === store.view ? store : { view };
}

/** The sequence to ask the server to replay from, or null when caught up. */
export function resumeFrom(store: SessionStore): number {
  return store.view.appliedThrough;
}
