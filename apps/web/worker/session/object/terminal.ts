// The owner's terminal in the session object (records 01, 02, and 13): the two
// commands, the bridge's reports, and the relay between the bridge and the
// one browser socket attached to the terminal.
//
// The relay is a hot path and reads and writes no storage: the route lives in
// the sockets' attachments (Cloudflare keeps them through hibernation; they
// are not storage), the generation in the bridge socket's tag, and the bounds
// in this instance's memory. Only the rare frames (an attach, the bridge's
// started, failed, or exited) and a typing mark every thirty seconds touch a
// row. Nothing here logs or stores what is typed or shown.

import {
  buildEvent,
  encodeTerminalFrame,
  encodeToBridgeTerminal,
  type ProtocolCommand,
  parseBridgeTerminalFrame,
  parseClientTerminalFrame,
  TERMINAL_CAPABILITY,
  TERMINAL_LIMITS,
  type TerminalDetachReason,
  type ToBridgeTerminal,
} from "@oncue/protocol";
import { log } from "../../log";
import type { SessionHost } from "./host";
import { readBridgeCapabilities } from "./model-change";
import { readAttachment, readStopRow } from "./store-lifecycle";
import type { BridgeAttachment, SessionRow } from "./types";

/** A starting terminal the bridge has not answered by now is taken as failed. */
export const TERMINAL_START_TIMEOUT_MS = 15_000;
/** Refused reports from one bridge socket before it is closed with 4001. */
export const MAX_TERMINAL_REFUSALS = 3;
/** Frames the object drops in one window (unviewed, oversized, past the window) before it counts a strike. */
const DROPS_PER_STRIKE = 64;

/** Where one browser socket's terminal frames go, kept in its attachment. */
export interface ViewerRoute {
  readonly terminalId: string;
  readonly generation: number;
  readonly viewerId: string;
  /** When this viewer's typing was last written as activity. */
  readonly markAtMs: number;
}

/**
 * A browser socket's attachment: the verified user, and the terminal it is
 * attached to. A plain string is the shape from before terminals, and reads
 * as a user with no terminal.
 */
export type ClientAttachment =
  | string
  | { readonly userId: string; readonly terminal: ViewerRoute | null };

interface Meter {
  windowStart: number;
  frames: number;
  bytes: number;
  drops: number;
  strikes: number;
  struck: boolean;
}

/** The terminal's memory on this instance; all of it is lost on eviction, which is safe. */
export class TerminalMemory {
  /** The newest typing mark of a generation, read once per wake; null when none. */
  inputAt: { readonly generation: number; atMs: number | null } | null = null;
  readonly bridgeMeters = new WeakMap<WebSocket, Meter>();
  readonly clientMeters = new WeakMap<WebSocket, Meter>();
  readonly refusals = new WeakMap<WebSocket, number>();
  /** Per terminal: the end of what was forwarded and the browser's acknowledgement. */
  readonly flow = new Map<string, { forwarded: number; acked: number }>();
}

export function clientUserIdOf(ws: WebSocket): string | null {
  const attachment = ws.deserializeAttachment() as ClientAttachment | null;
  if (typeof attachment === "string") {
    return attachment;
  }
  return attachment !== null &&
    typeof attachment === "object" &&
    typeof attachment.userId === "string"
    ? attachment.userId
    : null;
}

function routeOf(ws: WebSocket): ViewerRoute | null {
  const attachment = ws.deserializeAttachment() as ClientAttachment | null;
  return attachment !== null && typeof attachment === "object" ? attachment.terminal : null;
}

function setRoute(ws: WebSocket, route: ViewerRoute | null): void {
  const userId = clientUserIdOf(ws);
  if (userId !== null) {
    ws.serializeAttachment({ userId, terminal: route } satisfies ClientAttachment);
  }
}

function generationOfBridge(host: SessionHost, ws: WebSocket): number | null {
  const tag = host.objectCtx.getTags(ws).find((candidate) => candidate.startsWith("gen:"));
  const generation = tag === undefined ? Number.NaN : Number(tag.slice(4));
  return Number.isInteger(generation) ? generation : null;
}

/** The negotiated, open bridge socket of `generation`, found without a read. */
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

function viewersOf(host: SessionHost, terminalId: string): WebSocket[] {
  return host.objectCtx
    .getWebSockets("client")
    .filter((ws) => routeOf(ws)?.terminalId === terminalId);
}

function sendClient(ws: WebSocket, terminalId: string, reason: TerminalDetachReason): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(encodeTerminalFrame({ type: "terminal.detached", terminalId, reason }));
  }
}

function sendBridge(ws: WebSocket | null, message: ToBridgeTerminal): void {
  if (ws !== null && ws.readyState === WebSocket.OPEN) {
    ws.send(encodeToBridgeTerminal(message));
  }
}

function meterOf(map: WeakMap<WebSocket, Meter>, ws: WebSocket, now: number): Meter {
  let meter = map.get(ws);
  if (meter === undefined || now - meter.windowStart >= TERMINAL_LIMITS.objectWindowMs) {
    meter = {
      windowStart: now,
      frames: 0,
      bytes: 0,
      drops: 0,
      strikes: meter?.strikes ?? 0,
      struck: false,
    };
    map.set(ws, meter);
  }
  return meter;
}

/** Counts a strike at most once a window; true when the strikes are spent. */
function strike(meter: Meter): boolean {
  if (!meter.struck) {
    meter.struck = true;
    meter.strikes += 1;
  }
  return meter.strikes >= TERMINAL_LIMITS.strikesToClose;
}

function decodedLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function logTerminal(host: SessionHost, result: string, errorCategory: string): void {
  log({
    timestamp: new Date().toISOString(),
    severity: "warn",
    service: "session-object",
    release: host.objectEnv.ONCUE_RELEASE,
    environment: host.objectEnv.ONCUE_ENV,
    operation: "session.terminal",
    result,
    errorCategory,
  });
}

// The bridge's frames.

/**
 * A bridge frame starting with `TERMINAL_FRAME_PREFIX`. Output and resets are
 * relayed with no read; the reports are rare and read their row.
 */
export function relayBridgeTerminalFrame(host: SessionHost, ws: WebSocket, raw: string): void {
  const attachment = ws.deserializeAttachment() as BridgeAttachment | null;
  const generation = generationOfBridge(host, ws);
  if (attachment?.negotiated !== true || generation === null) {
    return;
  }
  const frame = parseBridgeTerminalFrame(raw);
  const now = Date.now();
  const meter = meterOf(host.terminalMemory.bridgeMeters, ws, now);
  if (frame === null) {
    dropBridgeFrame(host, ws, meter, null, generation);
    return;
  }
  if (frame.type !== "terminal.output" && frame.type !== "terminal.reset") {
    admitBridgeReport(host, ws, generation, frame);
    return;
  }
  meter.frames += 1;
  const bytes = frame.type === "terminal.output" ? decodedLength(frame.data) : 0;
  meter.bytes += bytes;
  if (
    meter.frames > TERMINAL_LIMITS.objectFramesPerWindow ||
    meter.bytes > TERMINAL_LIMITS.objectBytesPerWindow
  ) {
    dropBridgeFrame(host, ws, meter, frame.terminalId, generation);
    return;
  }
  const viewer = viewersOf(host, frame.terminalId).find(
    (candidate) => routeOf(candidate)?.generation === generation,
  );
  if (viewer === undefined) {
    // A frame in flight when the browser detached is honest; a stream of them is not.
    dropBridgeFrame(host, ws, meter, frame.terminalId, generation);
    return;
  }
  const flow = host.terminalMemory.flow.get(frame.terminalId) ?? { forwarded: 0, acked: 0 };
  if (frame.type === "terminal.reset") {
    flow.forwarded = frame.offset;
    flow.acked = frame.offset;
  } else {
    if (frame.offset + bytes - flow.acked > TERMINAL_LIMITS.objectInFlightBytes) {
      dropBridgeFrame(host, ws, meter, frame.terminalId, generation);
      return;
    }
    flow.forwarded = Math.max(flow.forwarded, frame.offset + bytes);
  }
  host.terminalMemory.flow.set(frame.terminalId, flow);
  if (viewer.readyState === WebSocket.OPEN) {
    // Rebuilt from the parsed fields, so nothing the bridge added rides along.
    viewer.send(encodeTerminalFrame(frame));
  }
}

function dropBridgeFrame(
  host: SessionHost,
  ws: WebSocket,
  meter: Meter,
  terminalId: string | null,
  generation: number,
): void {
  meter.drops += 1;
  if (
    meter.drops <= DROPS_PER_STRIKE &&
    meter.frames <= TERMINAL_LIMITS.objectFramesPerWindow &&
    meter.bytes <= TERMINAL_LIMITS.objectBytesPerWindow
  ) {
    return;
  }
  if (!strike(meter)) {
    return;
  }
  // The bridge kept past the relay's bounds for three windows: the terminal
  // is closed, which costs one commit; the frames before it cost no reads.
  logTerminal(host, "refused", "rate_exceeded");
  meter.strikes = 0;
  const open = terminalId ?? openTerminalOf(host, generation);
  if (open !== null) {
    closeTerminal(host, open, "rate_exceeded", null, null, ws);
  }
}

function openTerminalOf(host: SessionHost, generation: number): string | null {
  const row = host.objectCtx.storage.sql
    .exec<{ terminal_id: string }>(
      "SELECT terminal_id FROM terminal WHERE generation = ? AND state IN ('starting', 'open') LIMIT 1",
      generation,
    )
    .toArray()[0];
  return row?.terminal_id ?? null;
}

interface TerminalRow {
  readonly terminalId: string;
  readonly generation: number;
  readonly state: "starting" | "open" | "closed";
  readonly rows: number;
  readonly cols: number;
  readonly requestedAt: string;
}

function readTerminal(host: SessionHost, terminalId: string): TerminalRow | null {
  const row = host.objectCtx.storage.sql
    .exec<{
      terminal_id: string;
      generation: number;
      state: string;
      rows: number;
      cols: number;
      requested_at: string;
    }>(
      "SELECT terminal_id, generation, state, rows, cols, requested_at FROM terminal WHERE terminal_id = ?",
      terminalId,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        terminalId: row.terminal_id,
        generation: row.generation,
        state: row.state as TerminalRow["state"],
        rows: row.rows,
        cols: row.cols,
        requestedAt: row.requested_at,
      };
}

function refuseReport(host: SessionHost, ws: WebSocket): void {
  const count = (host.terminalMemory.refusals.get(ws) ?? 0) + 1;
  host.terminalMemory.refusals.set(ws, count);
  logTerminal(host, "refused", "unrequested_report");
  if (count > MAX_TERMINAL_REFUSALS) {
    ws.close(4001, "terminal report refused");
  }
}

function admitBridgeReport(
  host: SessionHost,
  ws: WebSocket,
  generation: number,
  frame: Exclude<
    ReturnType<typeof parseBridgeTerminalFrame>,
    null | { type: "terminal.output" } | { type: "terminal.reset" }
  >,
): void {
  const row = readTerminal(host, frame.terminalId);
  if (row === null || row.generation !== generation) {
    refuseReport(host, ws);
    return;
  }
  // A bridge socket's object has its session: the socket was refused otherwise.
  const session = host.readSession() as SessionRow;
  const now = new Date().toISOString();
  switch (frame.type) {
    case "terminal.started":
      if (row.state !== "starting") {
        // A repeated open answered again: already recorded.
        if (row.state === "closed") {
          sendBridge(ws, { action: "close", terminalId: row.terminalId });
        }
        return;
      }
      host.commitControlEvents(
        session,
        [
          buildEvent("terminal.opened", {
            eventId: crypto.randomUUID(),
            sessionId: session.id,
            runId: null,
            sandboxGeneration: generation,
            runtimeSequence: null,
            occurredAt: now,
            payload: { terminalId: row.terminalId, rows: row.rows, cols: row.cols },
          }),
        ],
        now,
        () => {
          host.objectCtx.storage.sql.exec(
            "UPDATE terminal SET state = 'open', opened_at = ? WHERE terminal_id = ?",
            now,
            row.terminalId,
          );
        },
      );
      return;
    case "terminal.failed":
      if (row.state !== "starting") {
        refuseReport(host, ws);
        return;
      }
      closeTerminal(host, row.terminalId, "failed_to_start", null, null, null);
      return;
    case "terminal.exited":
      if (row.state === "closed") {
        // The owner's close or a stop recorded it first.
        return;
      }
      closeTerminal(host, row.terminalId, "exited", frame.exitCode, frame.signal, null);
      return;
  }
}

/**
 * Records a terminal's end once: its row, its `terminal.closed`, every viewer
 * let go, and the bridge told to hang up (`tellBridge`, or the current one).
 */
function closeTerminal(
  host: SessionHost,
  terminalId: string,
  reason: "user" | "exited" | "failed_to_start" | "sandbox_stopping" | "rate_exceeded",
  exitCode: number | null,
  signal: string | null,
  tellBridge: WebSocket | null,
): void {
  const row = readTerminal(host, terminalId);
  if (row === null || row.state === "closed") {
    return;
  }
  const session = host.readSession() as SessionRow;
  const now = new Date().toISOString();
  host.commitControlEvents(
    session,
    [
      buildEvent("terminal.closed", {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        runId: null,
        sandboxGeneration: row.generation,
        runtimeSequence: null,
        occurredAt: now,
        payload: { terminalId, reason, exitCode, signal },
      }),
    ],
    now,
    () => {
      host.objectCtx.storage.sql.exec(
        "UPDATE terminal SET state = 'closed', closed_at = ?, close_reason = ? WHERE terminal_id = ?",
        now,
        reason,
        terminalId,
      );
    },
  );
  host.terminalMemory.flow.delete(terminalId);
  for (const viewer of viewersOf(host, terminalId)) {
    setRoute(viewer, null);
  }
  if (reason !== "exited" && reason !== "failed_to_start") {
    sendBridge(tellBridge ?? bridgeOf(host, row.generation), { action: "close", terminalId });
  }
}

// The browser's frames.

/** A browser frame starting with `TERMINAL_FRAME_PREFIX`. Only an attach reads a row. */
export function relayClientTerminalFrame(host: SessionHost, ws: WebSocket, raw: string): void {
  if (clientUserIdOf(ws) === null) {
    return;
  }
  const frame = parseClientTerminalFrame(raw);
  if (frame === null) {
    return;
  }
  const now = Date.now();
  const meter = meterOf(host.terminalMemory.clientMeters, ws, now);
  meter.frames += 1;
  if (meter.frames > TERMINAL_LIMITS.clientFramesPerWindow) {
    if (strike(meter)) {
      meter.strikes = 0;
      const route = routeOf(ws);
      if (route !== null) {
        sendBridge(bridgeOf(host, route.generation), {
          action: "detach",
          terminalId: route.terminalId,
          viewerId: route.viewerId,
        });
        setRoute(ws, null);
        sendClient(ws, route.terminalId, "rate_exceeded");
      }
    }
    return;
  }
  if (frame.type === "terminal.attach") {
    attach(host, ws, frame);
    return;
  }
  const route = routeOf(ws);
  if (route === null || route.terminalId !== frame.terminalId) {
    // Input for a terminal this socket is not attached to goes nowhere.
    return;
  }
  const bridge = bridgeOf(host, route.generation);
  if (bridge === null) {
    setRoute(ws, null);
    sendClient(ws, route.terminalId, "bridge_disconnected");
    return;
  }
  switch (frame.type) {
    case "terminal.detach":
      if (frame.viewerId === route.viewerId) {
        setRoute(ws, null);
        sendBridge(bridge, {
          action: "detach",
          terminalId: route.terminalId,
          viewerId: route.viewerId,
        });
      }
      return;
    case "terminal.input":
      noteTyping(host, ws, route, now);
      sendBridge(bridge, { action: "input", terminalId: route.terminalId, data: frame.data });
      return;
    case "terminal.resize":
      sendBridge(bridge, {
        action: "resize",
        terminalId: route.terminalId,
        rows: frame.rows,
        cols: frame.cols,
      });
      return;
    case "terminal.ack": {
      const flow = host.terminalMemory.flow.get(route.terminalId);
      if (flow !== undefined) {
        flow.acked = Math.max(flow.acked, Math.min(frame.offset, flow.forwarded));
      }
      sendBridge(bridge, { action: "ack", terminalId: route.terminalId, offset: frame.offset });
      return;
    }
  }
}

/**
 * Typing is activity for the idle stop (record 11). It is held in memory at
 * once and written at most every `activityWriteIntervalMs`, the time of the
 * last write kept in the socket's attachment so a wake does not write again.
 */
function noteTyping(host: SessionHost, ws: WebSocket, route: ViewerRoute, now: number): void {
  const memory = host.terminalMemory;
  if (memory.inputAt === null || memory.inputAt.generation === route.generation) {
    memory.inputAt = { generation: route.generation, atMs: now };
  }
  if (now - route.markAtMs < TERMINAL_LIMITS.activityWriteIntervalMs) {
    return;
  }
  host.objectCtx.storage.sql.exec(
    "UPDATE terminal SET last_input_at = ? WHERE terminal_id = ?",
    new Date(now).toISOString(),
    route.terminalId,
  );
  setRoute(ws, { ...route, markAtMs: now });
}

function attach(
  host: SessionHost,
  ws: WebSocket,
  frame: Extract<ReturnType<typeof parseClientTerminalFrame>, { type: "terminal.attach" }>,
): void {
  const session = host.readSession() as SessionRow;
  const row = readTerminal(host, frame.terminalId);
  if (row === null || row.state !== "open" || row.generation !== session.sandboxGeneration) {
    sendClient(ws, frame.terminalId, "not_open");
    return;
  }
  const bridge = bridgeOf(host, row.generation);
  if (bridge === null) {
    sendClient(ws, frame.terminalId, "bridge_disconnected");
    return;
  }
  // One viewer at a time: the newest attach takes the terminal over.
  for (const other of viewersOf(host, frame.terminalId)) {
    if (other !== ws) {
      setRoute(other, null);
      sendClient(other, frame.terminalId, "attached_elsewhere");
    }
  }
  const previous = routeOf(ws);
  setRoute(ws, {
    terminalId: frame.terminalId,
    generation: row.generation,
    viewerId: frame.viewerId,
    markAtMs: previous?.terminalId === frame.terminalId ? previous.markAtMs : 0,
  });
  const from = frame.resumeFrom ?? 0;
  host.terminalMemory.flow.set(frame.terminalId, { forwarded: from, acked: from });
  sendBridge(bridge, {
    action: "attach",
    terminalId: frame.terminalId,
    viewerId: frame.viewerId,
    rows: frame.rows,
    cols: frame.cols,
    resumeFrom: frame.resumeFrom,
  });
}

// Sockets closing.

/** A browser socket that closed while attached lets the bridge's terminal run detached. */
export function detachClosedSocket(host: SessionHost, ws: WebSocket): void {
  const tags = host.objectCtx.getTags(ws);
  if (tags.includes("bridge")) {
    // Its viewers wait for a bridge that reconnects; they attach again then.
    const generation = generationOfBridge(host, ws);
    for (const viewer of host.objectCtx.getWebSockets("client")) {
      const route = routeOf(viewer);
      if (route !== null && route.generation === generation) {
        setRoute(viewer, null);
        sendClient(viewer, route.terminalId, "bridge_disconnected");
      }
    }
    return;
  }
  const route = routeOf(ws);
  if (route !== null) {
    sendBridge(bridgeOf(host, route.generation), {
      action: "detach",
      terminalId: route.terminalId,
      viewerId: route.viewerId,
    });
  }
}

// Commands.

/** Why `terminal.open` or `terminal.close` cannot be done now, in the owner's words, or null. */
export function terminalRefusal(
  host: SessionHost,
  session: SessionRow,
  command: ProtocolCommand,
): string | null {
  if (command.type === "terminal.close") {
    const row = readTerminal(host, command.payload.terminalId);
    return row === null || row.state === "closed" ? "That terminal is not open." : null;
  }
  if (command.type !== "terminal.open") {
    return null;
  }
  // The operator's switch: `ONCUE_TERMINAL=off` refuses every open.
  if ((host.objectEnv as { readonly ONCUE_TERMINAL?: string }).ONCUE_TERMINAL === "off") {
    return "Terminals are turned off on this deployment.";
  }
  const generation = session.sandboxGeneration;
  const sql = host.objectCtx.storage.sql;
  const attachment = generation === 0 ? null : readAttachment(sql, generation);
  if (attachment === null || attachment.state !== "active") {
    return "The terminal opens in a running sandbox, and none is running now.";
  }
  if (readStopRow(sql, generation) !== null) {
    return "The sandbox is stopping.";
  }
  if (bridgeOf(host, generation) === null) {
    return "The sandbox is not connected yet. Try again in a moment.";
  }
  if (readBridgeCapabilities(sql, generation)?.includes(TERMINAL_CAPABILITY) !== true) {
    return "This sandbox was started from an image with no terminal. The next sandbox will have one.";
  }
  const rows = sql
    .exec<{ terminal_id: string; state: string; requested_at: string }>(
      "SELECT terminal_id, state, requested_at FROM terminal WHERE generation = ? LIMIT ?",
      generation,
      TERMINAL_LIMITS.opensPerGeneration + 1,
    )
    .toArray();
  if (rows.length >= TERMINAL_LIMITS.opensPerGeneration) {
    return `This sandbox has opened its ${TERMINAL_LIMITS.opensPerGeneration} terminals. The next sandbox can open more.`;
  }
  const now = Date.now();
  for (const row of rows) {
    if (row.state === "open") {
      return "A terminal is already open in this sandbox.";
    }
    if (row.state === "starting") {
      if (now - Date.parse(row.requested_at) < TERMINAL_START_TIMEOUT_MS) {
        return "A terminal is already starting.";
      }
      // The bridge never answered it; it opened nothing, so no event marks it.
      sql.exec(
        "UPDATE terminal SET state = 'closed', closed_at = ?, close_reason = 'failed_to_start' WHERE terminal_id = ?",
        new Date(now).toISOString(),
        row.terminal_id,
      );
    }
  }
  return null;
}

/** An admitted `terminal.open` or `terminal.close`: the row, the event, and the word to the bridge. */
export function applyTerminalCommand(
  host: SessionHost,
  session: SessionRow,
  command: Extract<ProtocolCommand, { type: "terminal.open" | "terminal.close" }>,
  now: string,
): void {
  if (command.type === "terminal.close") {
    closeTerminal(host, command.payload.terminalId, "user", null, null, null);
    return;
  }
  const terminalId = crypto.randomUUID();
  host.objectCtx.storage.sql.exec(
    "INSERT INTO terminal (terminal_id, generation, state, opened_by, rows, cols, requested_at) VALUES (?, ?, 'starting', ?, ?, ?, ?)",
    terminalId,
    session.sandboxGeneration,
    command.issuedByUserId,
    command.payload.rows,
    command.payload.cols,
    now,
  );
  sendBridge(bridgeOf(host, session.sandboxGeneration), {
    action: "open",
    terminalId,
    rows: command.payload.rows,
    cols: command.payload.cols,
  });
}

// The stop and the idle deadline.

/**
 * A stop's first word: the generation's terminal closes before the sandbox
 * checkpoints, so nothing typed lands after the checkpoint and the owner
 * reads why. One indexed read of at most one row per stop step.
 */
export function closeTerminalForStop(host: SessionHost, generation: number): void {
  const open = openTerminalOf(host, generation);
  if (open !== null) {
    closeTerminal(host, open, "sandbox_stopping", null, null, null);
  }
}

/** The newest typing of `generation`, from memory after the first read of a wake. */
export function terminalInputAtMs(host: SessionHost, generation: number): number | null {
  const memory = host.terminalMemory;
  if (memory.inputAt?.generation === generation) {
    return memory.inputAt.atMs;
  }
  const at = host.objectCtx.storage.sql
    .exec<{ at: string | null }>(
      "SELECT MAX(last_input_at) AS at FROM terminal WHERE generation = ?",
      generation,
    )
    .one().at;
  memory.inputAt = { generation, atMs: at === null ? null : Date.parse(at) };
  return memory.inputAt.atMs;
}
