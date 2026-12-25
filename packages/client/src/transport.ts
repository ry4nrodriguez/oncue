import {
  type CommittedEvent,
  type EphemeralEventType,
  type FoldEntry,
  isEventType,
  type ProtocolEventOf,
  parseCommittedEvent,
  parseEvent,
  specOf,
} from "@oncue/protocol";

/**
 * A committed entry this build cannot read, kept as it arrived: a newer
 * build of the app may read it. The fold steps over its sequence.
 */
export type UnreadableEntry = {
  readonly kind: "unreadable";
  readonly sessionSequence: number;
  readonly raw: unknown;
};

/** What a frame commits, in sequence order: an event, or one this build steps over. */
export type HeldEvent = CommittedEvent | UnreadableEntry;

export function isUnreadableEntry(entry: HeldEvent | FoldEntry): entry is UnreadableEntry {
  return (entry as Partial<UnreadableEntry>).kind === "unreadable";
}

/**
 * The frames the Durable Object broadcasts (`worker/session/replay.ts`): a
 * replay batch, a caught-up marker, or a bare event, committed when it
 * carries a session sequence.
 */
export type Frame =
  | {
      readonly kind: "replay";
      readonly through: number;
      readonly events: readonly HeldEvent[];
    }
  | { readonly kind: "caught_up"; readonly through: number }
  | { readonly kind: "committed"; readonly event: HeldEvent }
  | { readonly kind: "live"; readonly event: ProtocolEventOf<EphemeralEventType> }
  | { readonly kind: "unknown" };

/** The five states record 13 requires the interface to distinguish. */
export const CONNECTION_STATES = [
  "connecting",
  "live",
  "reconnecting",
  "caught_up",
  "offline",
] as const;

export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** The session sequence an entry claims, when it is a whole number from 1. */
function sequenceOf(input: unknown): number | null {
  if (typeof input !== "object" || input === null) {
    return null;
  }
  const sequence = (input as { sessionSequence?: unknown }).sessionSequence;
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0
    ? sequence
    : null;
}

/**
 * An entry that carries a session sequence. One this build cannot parse, a
 * newer type or shape, is stepped over rather than dropped: dropping it
 * would leave a hole the client waits on for ever.
 */
export function heldFrom(input: unknown): HeldEvent | null {
  const parsed = parseCommittedEvent(input);
  if (parsed.ok) {
    return parsed.value;
  }
  const sessionSequence = sequenceOf(input);
  return sessionSequence === null ? null : { kind: "unreadable", sessionSequence, raw: input };
}

/** Frames are untrusted: every event goes through the protocol parser, and failures are dropped. */
export function parseFrame(raw: string): Frame {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { kind: "unknown" };
  }
  if (typeof data !== "object" || data === null) {
    return { kind: "unknown" };
  }

  const record = data as Record<string, unknown>;

  if (record.type === "replay_batch") {
    const through = typeof record.through === "number" ? record.through : 0;
    const list = Array.isArray(record.events) ? record.events : [];
    const events: HeldEvent[] = [];
    for (const entry of list) {
      const held = heldFrom(entry);
      if (held !== null) {
        events.push(held);
      }
    }
    return { kind: "replay", through, events };
  }

  if (record.type === "caught_up") {
    return { kind: "caught_up", through: typeof record.through === "number" ? record.through : 0 };
  }

  // A committed broadcast carries the sequence the Durable Object assigned;
  // an ephemeral one never does. A sequenced type this build does not know is
  // still committed history, so it is stepped over, not dropped.
  if (record.sessionSequence !== undefined) {
    const held = heldFrom(data);
    return held === null ? { kind: "unknown" } : { kind: "committed", event: held };
  }

  if (typeof record.type !== "string" || !isEventType(record.type)) {
    return { kind: "unknown" };
  }

  // A durable type without a sequence is malformed and dropped.
  const spec = specOf(record.type);
  if (spec.durability !== "ephemeral") {
    return { kind: "unknown" };
  }
  const parsed = parseEvent(data, spec.origin);
  return parsed.ok
    ? { kind: "live", event: parsed.value as ProtocolEventOf<EphemeralEventType> }
    : { kind: "unknown" };
}

/** Reconnect backoff, capped so a long outage does not stop trying. */
export function backoffDelay(attempt: number): number {
  return Math.min(500 * 2 ** Math.max(0, attempt - 1), 8000);
}

export function socketUrl(sessionId: string, after: number, origin: string): string {
  const base = origin.replace(/^http/, "ws");
  return `${base}/ws/sessions/${encodeURIComponent(sessionId)}/client?after=${after}`;
}
