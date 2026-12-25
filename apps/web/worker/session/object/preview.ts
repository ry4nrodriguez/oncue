// The live preview's half in the session object (record 09, "Previews").
// No preview byte passes through here: the browser talks to the sandbox's
// tunnel, where the bridge's relay checks every request. The object mints a
// ticket after the route's ownership check, sends only its hash to the
// generation's bridge, and answers the browser once the bridge holds it.
// The bridge's two frames back are relayed before any row is read (record
// 01, "Read cost"); preview use is written as activity at most every 30
// seconds, one keyed row.

import {
  encodeToBridgePreview,
  isPreviewPath,
  PREVIEW_CAPABILITY,
  PREVIEW_LIMITS,
  type PreviewMode,
  type PreviewTicketRefusal,
  parseBridgePreviewFrame,
} from "@oncue/protocol";
import { encodeBase64Url } from "../../base64url";
import type { AttachmentFact } from "../lifecycle";
import type { SessionHost } from "./host";
import { readBridgeCapabilities } from "./model-change";
import { readAttachment, readStopRow } from "./store-lifecycle";
import type { BridgeAttachment, SessionRow } from "./types";

/** The operator's kill switch: `off` declares no tunnel at create, so the sandbox has no preview. */
export function previewsEnabled(env: Env): boolean {
  return (env as { readonly ONCUE_PREVIEWS?: string | undefined }).ONCUE_PREVIEWS !== "off";
}

type TicketAnswer = "held" | PreviewTicketRefusal | "timed_out";

/** What the object keeps of the preview between frames: memory alone, lost on eviction. */
export class PreviewMemory {
  /** A ticket whose hash went to the bridge, waiting for the bridge to hold it. */
  readonly waiters = new Map<
    string,
    { readonly generation: number; readonly settle: (answer: TicketAnswer) => void }
  >();
  /** When each of the last minute's tickets was minted. */
  minted: number[] = [];
  /** The tunnel's origin for one generation, read from its row or asked of the driver once. */
  origin: { readonly generation: number; readonly origin: string } | null = null;
  /** The newest preview use of a generation and when it was last written; read once a wake. */
  traffic: { readonly generation: number; atMs: number | null; writtenAtMs: number | null } | null =
    null;
}

export interface PreviewTicketBody {
  readonly mode: PreviewMode;
  readonly path: string;
  /** OnCue's own origin, the only page that may frame the preview. */
  readonly appOrigin: string;
}

export type PreviewTicketResult =
  | {
      readonly kind: "issued";
      readonly url: string;
      readonly generation: number;
      readonly expiresInMs: number;
    }
  | {
      readonly kind: "refused";
      readonly reason:
        | "no_sandbox"
        | "sandbox_starting"
        | "preview_unsupported"
        | "rate_limited"
        | "bridge_unavailable";
    };

function generationOfBridge(host: SessionHost, ws: WebSocket): number | null {
  const tag = host.objectCtx.getTags(ws).find((candidate) => candidate.startsWith("gen:"));
  const generation = tag === undefined ? Number.NaN : Number(tag.slice(4));
  return Number.isInteger(generation) ? generation : null;
}

function bridgeOf(host: SessionHost, generation: number): WebSocket | null {
  for (const ws of host.objectCtx.getWebSockets("bridge")) {
    const attachment = ws.deserializeAttachment() as BridgeAttachment | null;
    if (
      attachment?.negotiated === true &&
      ws.readyState === WebSocket.OPEN &&
      generationOfBridge(host, ws) === generation
    ) {
      return ws;
    }
  }
  return null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newTicket(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

/** The generation's tunnel origin: memory, its row, or one driver call written once. */
async function tunnelOrigin(
  host: SessionHost,
  session: SessionRow,
  attachment: AttachmentFact,
): Promise<string | null> {
  const generation = session.sandboxGeneration;
  const memory = host.previewMemory;
  if (memory.origin?.generation === generation) {
    return memory.origin.origin;
  }
  const sql = host.objectCtx.storage.sql;
  const row = sql
    .exec<{ origin: string }>("SELECT origin FROM preview WHERE generation = ?", generation)
    .toArray()[0];
  if (row !== undefined) {
    memory.origin = { generation, origin: row.origin };
    return row.origin;
  }
  const driver = host.driverForGeneration(attachment, await host.openCredential(session));
  if (driver === null) {
    return null;
  }
  const answered = await driver.previewTunnel({ sessionId: session.id, generation });
  if (answered.kind !== "ok") {
    return null;
  }
  sql.exec(
    "INSERT INTO preview (generation, origin, fetched_at) VALUES (?, ?, ?) ON CONFLICT (generation) DO UPDATE SET origin = excluded.origin",
    generation,
    answered.value.origin,
    new Date().toISOString(),
  );
  memory.origin = { generation, origin: answered.value.origin };
  return answered.value.origin;
}

function waitForBridge(
  host: SessionHost,
  ticketHash: string,
  generation: number,
): Promise<TicketAnswer> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      host.previewMemory.waiters.delete(ticketHash);
      resolve("timed_out");
    }, PREVIEW_LIMITS.ticketAckTimeoutMs);
    host.previewMemory.waiters.set(ticketHash, {
      generation,
      settle: (answer) => {
        clearTimeout(timer);
        host.previewMemory.waiters.delete(ticketHash);
        resolve(answer);
      },
    });
  });
}

/**
 * Mints a ticket for the session's running sandbox. The route has already
 * checked that the caller owns the session. The ticket is bound to this
 * generation: its hash exists only in this generation's relay, and the URL
 * names this generation's tunnel host.
 */
export async function issuePreviewTicket(
  host: SessionHost,
  body: PreviewTicketBody,
): Promise<PreviewTicketResult> {
  const session = host.readSession();
  if (session === null || session.sandboxGeneration === 0 || session.state !== "active") {
    return { kind: "refused", reason: "no_sandbox" };
  }
  const generation = session.sandboxGeneration;
  const sql = host.objectCtx.storage.sql;
  const attachment = readAttachment(sql, generation);
  if (
    attachment === null ||
    readStopRow(sql, generation) !== null ||
    ["stopped", "failed", "replaced", "checkpointing"].includes(attachment.state)
  ) {
    return { kind: "refused", reason: "no_sandbox" };
  }
  const bridge = bridgeOf(host, generation);
  if (attachment.state !== "active" || bridge === null) {
    return { kind: "refused", reason: "sandbox_starting" };
  }
  if (readBridgeCapabilities(sql, generation)?.includes(PREVIEW_CAPABILITY) !== true) {
    return { kind: "refused", reason: "preview_unsupported" };
  }
  const now = Date.now();
  const memory = host.previewMemory;
  memory.minted = memory.minted.filter((at) => now - at < 60_000);
  if (memory.minted.length >= PREVIEW_LIMITS.ticketsPerMinute) {
    return { kind: "refused", reason: "rate_limited" };
  }
  const origin = await tunnelOrigin(host, session, attachment);
  if (origin === null) {
    return { kind: "refused", reason: "preview_unsupported" };
  }
  memory.minted.push(now);
  const ticket = newTicket();
  const ticketHash = await sha256Hex(ticket);
  const answer = waitForBridge(host, ticketHash, generation);
  try {
    bridge.send(
      encodeToBridgePreview({
        action: "ticket",
        generation,
        ticketHash,
        mode: body.mode,
        path: body.path,
        ttlMs: PREVIEW_LIMITS.ticketTtlMs,
        frameAncestor: body.appOrigin,
      }),
    );
  } catch {
    // The socket closed during the awaits above; nothing will answer.
    host.previewMemory.waiters.get(ticketHash)?.settle("unavailable");
  }
  if ((await answer) !== "held") {
    return { kind: "refused", reason: "bridge_unavailable" };
  }
  return {
    kind: "issued",
    url: `${origin}/__oncue/enter?ticket=${ticket}`,
    generation,
    expiresInMs: PREVIEW_LIMITS.ticketTtlMs,
  };
}

/** Whether a body is one the route may pass on: a mode and a path the relay will accept. */
export function isPreviewTicketRequest(
  value: unknown,
): value is { readonly mode: PreviewMode; readonly path: string } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { mode, path } = value as Record<string, unknown>;
  return (mode === "frame" || mode === "tab") && isPreviewPath(path);
}

/**
 * A bridge frame starting `{"type":"preview.`, handled before anything reads
 * the session: a ticket answer settles its waiter, and preview use is kept
 * in memory and written at most every `activityIntervalMs`.
 */
export function relayBridgePreviewFrame(host: SessionHost, ws: WebSocket, raw: string): void {
  const attachment = ws.deserializeAttachment() as BridgeAttachment | null;
  const generation = generationOfBridge(host, ws);
  const frame = parseBridgePreviewFrame(raw);
  if (attachment?.negotiated !== true || generation === null || frame === null) {
    return;
  }
  if (frame.type === "preview.ticket") {
    const waiter = host.previewMemory.waiters.get(frame.ticketHash);
    if (waiter !== undefined && waiter.generation === generation) {
      waiter.settle(frame.outcome === "held" ? "held" : frame.reason);
    }
    return;
  }
  notePreviewTraffic(host, generation, Date.now());
}

function notePreviewTraffic(host: SessionHost, generation: number, now: number): void {
  const memory = host.previewMemory;
  if (memory.traffic === null || memory.traffic.generation !== generation) {
    memory.traffic = { generation, atMs: null, writtenAtMs: null };
  }
  const traffic = memory.traffic;
  traffic.atMs = now;
  if (
    traffic.writtenAtMs !== null &&
    now - traffic.writtenAtMs < PREVIEW_LIMITS.activityIntervalMs
  ) {
    return;
  }
  // A row only exists once a ticket was issued, which any preview use follows.
  host.objectCtx.storage.sql.exec(
    "UPDATE preview SET last_traffic_at = ? WHERE generation = ?",
    new Date(now).toISOString(),
    generation,
  );
  traffic.writtenAtMs = now;
}

/** The generation's newest preview use, read once a wake and held in memory after. */
export function previewTrafficAtMs(host: SessionHost, generation: number): number | null {
  const memory = host.previewMemory;
  if (memory.traffic?.generation === generation) {
    return memory.traffic.atMs;
  }
  const row = host.objectCtx.storage.sql
    .exec<{ at: string | null }>(
      "SELECT last_traffic_at AS at FROM preview WHERE generation = ?",
      generation,
    )
    .toArray()[0];
  const atMs = row?.at == null ? null : Date.parse(row.at);
  memory.traffic = { generation, atMs, writtenAtMs: atMs };
  return atMs;
}
