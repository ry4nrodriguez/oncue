/**
 * The live preview's frames and limits (record 09, "Previews"). Preview
 * traffic itself never reaches the session object: the browser talks to the
 * sandbox's tunnel, and the bridge's relay checks every request. What does
 * cross the bridge's socket is a ticket's hash (object to bridge), the
 * bridge's answer that it holds it, and a coalesced note that someone used
 * the preview. None is an event; the object relays them before it reads any
 * row, the way it relays the terminal's frames.
 *
 * Every parser here is total and hand-written, because the object runs them
 * on its hot path.
 */

/** What a bridge names on `runtime.connected` when the supervisor holds the preview port and the relay listens. */
export const PREVIEW_CAPABILITY = "preview";

/**
 * The sandbox port the supervisor holds and Modal's tunnel reaches. It sits
 * beside OpenCode's 4096 and below the kernel's ephemeral range, so none of
 * the bridge's own kernel-chosen listeners can land on it.
 */
export const PREVIEW_RELAY_PORT = 4097;

/** How the bridge's preview frames start on the wire; nothing else does. */
export const PREVIEW_FRAME_PREFIX = '{"type":"preview.';
/** How the object's preview frames to the bridge start. */
export const BRIDGE_PREVIEW_FRAME_PREFIX = '{"type":"bridge.preview"';

export const PREVIEW_LIMITS = {
  /** How long a ticket waits to be redeemed, on the bridge's own clock from when it arrives. */
  ticketTtlMs: 60_000,
  /** Unredeemed tickets the relay keeps; the oldest goes first. */
  ticketsHeld: 16,
  /** Live cookies the relay keeps; the oldest goes first. */
  cookiesHeld: 32,
  /** A cookie's life, and its `Max-Age`; the sandbox generation's end comes first if sooner. */
  cookieLifeMs: 12 * 60 * 60 * 1000,
  /** How long the object waits for the bridge to say it holds a ticket. */
  ticketAckTimeoutMs: 5_000,
  /** Tickets one session object mints in a minute. */
  ticketsPerMinute: 30,
  /** The relay reports use at most this often, and the object writes it at most this often. */
  activityIntervalMs: 30_000,
  /**
   * Preview use holds off the idle stop for at most this long past the
   * session's last other activity, so an app that polls in the background
   * cannot keep a sandbox running.
   */
  activityCapMs: 15 * 60 * 1000,
  /** The longest path a ticket may carry. */
  maxPathBytes: 2048,
} as const;

/** Where the preview is shown: inside OnCue's panel, or as a page of its own. */
export type PreviewMode = "frame" | "tab";
export const PREVIEW_MODES: readonly PreviewMode[] = ["frame", "tab"];

/** Why a bridge would not hold a ticket. */
export type PreviewTicketRefusal = "wrong_generation" | "unavailable";
const TICKET_REFUSALS: readonly string[] = ["wrong_generation", "unavailable"];

/** What the object tells the bridge, as `{ "type": "bridge.preview", ... }`. */
export interface ToBridgePreview {
  readonly action: "ticket";
  readonly generation: number;
  /** The SHA-256 of the ticket, lowercase hex. The ticket itself never reaches the bridge's socket. */
  readonly ticketHash: string;
  readonly mode: PreviewMode;
  /** Where the redeemed ticket lands, on the preview's own origin. */
  readonly path: string;
  readonly ttlMs: number;
  /** OnCue's own origin, the only page allowed to frame the preview. */
  readonly frameAncestor: string;
}

/** What the bridge sends about the preview. */
export type BridgePreviewFrame =
  | { readonly type: "preview.ticket"; readonly ticketHash: string; readonly outcome: "held" }
  | {
      readonly type: "preview.ticket";
      readonly ticketHash: string;
      readonly outcome: "refused";
      readonly reason: PreviewTicketRefusal;
    }
  | { readonly type: "preview.activity" };

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_FRAME_CHARS = 4096;

type Fields = Record<string, unknown>;

export function isTicketHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

/**
 * A path the relay may send a redeemed ticket to: absolute on the preview's
 * own origin, never protocol-relative, and printable ASCII only (a browser
 * percent-encodes anything else first), so no backslash, space, or control
 * character can make a browser read another origin or a second header.
 */
export function isPreviewPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= PREVIEW_LIMITS.maxPathBytes &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    /^[\x21-\x5b\x5d-\x7e]+$/.test(value)
  );
}

const HTTPS_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::[0-9]{1,5})?$/;
const LOOPBACK_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]{1,5}$/;

/**
 * An origin that may frame the preview: https with a lowercase host and no
 * path, or, for a local stack, http on a loopback name with a port.
 */
export function isFrameAncestor(value: unknown): value is string {
  return typeof value === "string" && (HTTPS_ORIGIN.test(value) || LOOPBACK_ORIGIN.test(value));
}

function isGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function fieldsOf(raw: string): Fields | null {
  if (raw.length > MAX_FRAME_CHARS) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

/** A bridge frame starting with `PREVIEW_FRAME_PREFIX`, or null. */
export function parseBridgePreviewFrame(raw: string): BridgePreviewFrame | null {
  const fields = fieldsOf(raw);
  if (fields === null) {
    return null;
  }
  switch (fields.type) {
    case "preview.activity":
      return { type: "preview.activity" };
    case "preview.ticket": {
      const { ticketHash, outcome, reason } = fields;
      if (!isTicketHash(ticketHash)) {
        return null;
      }
      if (outcome === "held") {
        return { type: "preview.ticket", ticketHash, outcome: "held" };
      }
      return outcome === "refused" && typeof reason === "string" && TICKET_REFUSALS.includes(reason)
        ? {
            type: "preview.ticket",
            ticketHash,
            outcome: "refused",
            reason: reason as PreviewTicketRefusal,
          }
        : null;
    }
    default:
      return null;
  }
}

/** The bridge's reading of a `bridge.preview` frame it already parsed as JSON. */
export function parseToBridgePreview(value: unknown): ToBridgePreview | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const { type, action, generation, ticketHash, mode, path, ttlMs, frameAncestor } =
    value as Fields;
  if (type !== "bridge.preview" || action !== "ticket") {
    return null;
  }
  if (
    !isGeneration(generation) ||
    !isTicketHash(ticketHash) ||
    !PREVIEW_MODES.includes(mode as PreviewMode) ||
    !isPreviewPath(path) ||
    typeof ttlMs !== "number" ||
    !Number.isInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > PREVIEW_LIMITS.ticketTtlMs ||
    !isFrameAncestor(frameAncestor)
  ) {
    return null;
  }
  return {
    action: "ticket",
    generation,
    ticketHash,
    mode: mode as PreviewMode,
    path,
    ttlMs,
    frameAncestor,
  };
}

/** Every bridge preview frame on the wire, `type` first, rebuilt from its own fields. */
export function encodePreviewFrame(frame: BridgePreviewFrame): string {
  if (frame.type === "preview.activity") {
    return JSON.stringify({ type: frame.type });
  }
  return frame.outcome === "held"
    ? JSON.stringify({ type: frame.type, ticketHash: frame.ticketHash, outcome: frame.outcome })
    : JSON.stringify({
        type: frame.type,
        ticketHash: frame.ticketHash,
        outcome: frame.outcome,
        reason: frame.reason,
      });
}

export function encodeToBridgePreview(message: ToBridgePreview): string {
  return JSON.stringify({
    type: "bridge.preview",
    action: message.action,
    generation: message.generation,
    ticketHash: message.ticketHash,
    mode: message.mode,
    path: message.path,
    ttlMs: message.ttlMs,
    frameAncestor: message.frameAncestor,
  });
}
