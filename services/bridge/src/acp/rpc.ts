/**
 * JSON-RPC 2.0 over one line channel, as the Agent Client Protocol frames it:
 * one message per line, requests in both directions. Everything here is
 * bounded on the bridge's side: each request the bridge sends either has a
 * timeout or is one the turn itself ends (`session/prompt`), every request is
 * rejected when the channel closes, and the agent can hold at most
 * `MAX_INBOUND_REQUESTS` of its own requests open at once.
 */

import type { LineChannel } from "../codex-client";

/** JSON-RPC's own error codes, and the one ACP adds for a cancelled request. */
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const RPC_REQUEST_CANCELLED = -32800;

/** Requests the agent may hold open at once; one past it is refused at once. */
export const MAX_INBOUND_REQUESTS = 64;
/** Raw text kept from a line that is not JSON-RPC, for the debug row. */
export const GARBLED_RAW_CHARS = 2_000;

export type RpcId = string | number;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export interface RpcHandlers {
  /** A request from the agent. Answer it with `respond` or `fail`, now or later, exactly once. */
  onRequest(id: RpcId, method: string, params: unknown): void;
  onNotification(method: string, params: unknown): void;
  /** A line that is not a JSON-RPC message the bridge understands. */
  onGarbled(raw: string): void;
  /** The channel closed. Every request the bridge sent has already been rejected. */
  onClose(): void;
}

export interface RpcConnection {
  /** Sends a request; `timeoutMs` null waits until the answer or the channel's end. */
  request(method: string, params: unknown, timeoutMs: number | null): Promise<unknown>;
  notify(method: string, params: unknown): void;
  respond(id: RpcId, result: unknown): void;
  fail(id: RpcId, code: number, message: string): void;
  /** Whether the agent's request `id` is still waiting for the bridge's answer. */
  isOpen(id: RpcId): boolean;
  readonly closed: boolean;
  close(): void;
}

interface Waiting {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isId(value: unknown): value is RpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** A request's key in the open set, so `1` and `"1"` stay apart. */
function keyOf(id: RpcId): string {
  return `${typeof id}:${id}`;
}

export function createRpcConnection(channel: LineChannel, handlers: RpcHandlers): RpcConnection {
  let nextId = 1;
  let closed = false;
  const waiting = new Map<number, Waiting>();
  const inbound = new Set<string>();

  function write(message: Record<string, unknown>): void {
    if (!closed) {
      channel.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
    }
  }

  function settle(id: number): Waiting | undefined {
    const entry = waiting.get(id);
    if (entry !== undefined) {
      waiting.delete(id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
    }
    return entry;
  }

  function onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      handlers.onGarbled(line.slice(0, GARBLED_RAW_CHARS));
      return;
    }
    const message = asRecord(parsed);
    if (message === null) {
      handlers.onGarbled(line.slice(0, GARBLED_RAW_CHARS));
      return;
    }
    const method = message.method;
    if (typeof method === "string") {
      if (!("id" in message)) {
        handlers.onNotification(method, message.params);
        return;
      }
      const id = message.id;
      if (!isId(id)) {
        handlers.onGarbled(line.slice(0, GARBLED_RAW_CHARS));
        return;
      }
      if (inbound.size >= MAX_INBOUND_REQUESTS) {
        write({ id, error: { code: RPC_INTERNAL_ERROR, message: "too many open requests" } });
        return;
      }
      inbound.add(keyOf(id));
      handlers.onRequest(id, method, message.params);
      return;
    }
    const id = message.id;
    const entry = typeof id === "number" ? settle(id) : undefined;
    if (entry === undefined) {
      // An answer to nothing the bridge is waiting on: late past its timeout, or not ours.
      handlers.onGarbled(line.slice(0, GARBLED_RAW_CHARS));
      return;
    }
    const error = asRecord(message.error);
    if (error !== null) {
      const code = typeof error.code === "number" ? error.code : RPC_INTERNAL_ERROR;
      const text = typeof error.message === "string" ? error.message : `${entry.method} failed`;
      entry.reject(new RpcError(code, text));
      return;
    }
    entry.resolve(message.result);
  }

  function shut(): void {
    if (closed) {
      return;
    }
    closed = true;
    inbound.clear();
    for (const id of [...waiting.keys()]) {
      settle(id)?.reject(new RpcError(RPC_INTERNAL_ERROR, "the agent's connection closed"));
    }
    handlers.onClose();
  }

  channel.onLine(onLine);
  channel.onClose(shut);

  function answered(id: RpcId): boolean {
    return inbound.delete(keyOf(id));
  }

  return {
    request(method, params, timeoutMs) {
      if (closed) {
        return Promise.reject(new RpcError(RPC_INTERNAL_ERROR, "the agent's connection closed"));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer =
          timeoutMs === null
            ? null
            : setTimeout(() => {
                settle(id);
                reject(
                  new RpcError(RPC_INTERNAL_ERROR, `${method} got no answer in ${timeoutMs} ms`),
                );
              }, timeoutMs);
        waiting.set(id, { method, resolve, reject, timer });
        write({ id, method, params });
      });
    },
    notify(method, params) {
      write({ method, params });
    },
    respond(id, result) {
      if (answered(id)) {
        write({ id, result });
      }
    },
    fail(id, code, message) {
      if (answered(id)) {
        write({ id, error: { code, message } });
      }
    },
    isOpen: (id) => inbound.has(keyOf(id)),
    get closed() {
      return closed;
    },
    close() {
      channel.close();
      shut();
    },
  };
}
