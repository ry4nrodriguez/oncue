/**
 * The smallest MCP client OnCue needs: one JSON-RPC request over Streamable
 * HTTP, with the vendor's token, for `tools/list` and `tools/call`. It tries
 * the stateless 2026-07-28 protocol first and falls back to the older
 * `initialize` handshake when the server answers as an older one would, which
 * is the order the specification's backward-compatibility section gives.
 *
 * No library: a Worker request on the free plan has 10 ms of CPU, OnCue
 * needs two methods, and every answer is read through `vendorRequest` so its
 * host, size, and redirect limits hold.
 */

import { asRecord } from "./args";
import {
  type FetchLike,
  parseJson,
  type VendorAnswer,
  type VendorTarget,
  vendorRequest,
} from "./http";

export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSION = "2025-11-25";
const CLIENT_INFO = { name: "OnCue", version: "1" } as const;

/** The 2026 errors that prove a modern server, so OnCue must not fall back. */
const MODERN_ERROR_CODES = new Set([-32020, -32021]);
const UNSUPPORTED_VERSION = -32022;

export type McpOutcome =
  | { readonly kind: "result"; readonly result: Record<string, unknown> }
  /** A JSON-RPC error from the server, such as an unknown tool. Its text is not kept. */
  | { readonly kind: "rpc_error"; readonly code: number }
  /** The token was refused (401): refresh once, then the person reconnects. */
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number | null }
  | { readonly kind: "too_large" }
  | { readonly kind: "timed_out" }
  /** Anything else: unreachable, a 5xx, a redirect, or an answer that is not MCP. */
  | { readonly kind: "unavailable" };

export interface McpRequest {
  readonly method: "tools/list" | "tools/call";
  readonly params: Record<string, unknown>;
  /** The tool's name for `tools/call`, sent as the `Mcp-Name` header. */
  readonly name?: string;
}

/** Which protocol each vendor answered with, so later calls skip the probe. Per isolate. */
const eras = new Map<string, "modern" | "legacy">();

/** For tests, which share one isolate. */
export function forgetMcpEras(): void {
  eras.clear();
}

function retryAfter(headers: Headers): number | null {
  const value = headers.get("retry-after");
  if (value === null || !/^\d{1,6}$/.test(value.trim())) {
    return null;
  }
  return Number(value.trim());
}

/**
 * The JSON-RPC message answering `id`, from a JSON body or an event stream.
 * A stream may carry notifications first; only the response counts.
 */
export function readRpcAnswer(
  contentType: string,
  body: string,
  id: number,
): Record<string, unknown> | null {
  if (contentType.startsWith("text/event-stream")) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      const message = asRecord(parseJson(data));
      if (message !== null && message.id === id) {
        return message;
      }
    }
    return null;
  }
  const message = asRecord(parseJson(body));
  return message !== null && message.id === id ? message : null;
}

function outcomeOf(answer: VendorAnswer, id: number): McpOutcome {
  if (answer.kind === "too_large" || answer.kind === "timed_out") {
    return { kind: answer.kind };
  }
  if (answer.kind !== "answered") {
    return { kind: "unavailable" };
  }
  if (answer.status === 401) {
    return { kind: "unauthorized" };
  }
  if (answer.status === 403) {
    return { kind: "forbidden" };
  }
  if (answer.status === 429) {
    return { kind: "rate_limited", retryAfterSeconds: retryAfter(answer.headers) };
  }
  const message = readRpcAnswer(answer.contentType, answer.body, id);
  if (message === null) {
    return { kind: "unavailable" };
  }
  const error = asRecord(message.error);
  if (error !== null) {
    return { kind: "rpc_error", code: typeof error.code === "number" ? error.code : 0 };
  }
  const result = asRecord(message.result);
  return result === null || answer.status !== 200
    ? { kind: "unavailable" }
    : { kind: "result", result };
}

interface Exchange {
  readonly fetchImpl: FetchLike;
  readonly target: VendorTarget;
  readonly accessToken: string;
  readonly timeoutMs: number;
}

function post(
  exchange: Exchange,
  headers: Record<string, string>,
  message: Record<string, unknown>,
): Promise<VendorAnswer> {
  return vendorRequest(exchange.fetchImpl, exchange.target, exchange.target.resource, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${exchange.accessToken}`,
      ...headers,
    },
    body: JSON.stringify(message),
    timeoutMs: exchange.timeoutMs,
  });
}

/** Whether a 400 came from a server that does not know the 2026 protocol. */
function speaksOlderProtocol(answer: VendorAnswer): boolean {
  if (answer.kind !== "answered" || answer.status !== 400) {
    return false;
  }
  const error = asRecord(asRecord(parseJson(answer.body))?.error);
  if (error === null || typeof error.code !== "number") {
    return true;
  }
  if (error.code === UNSUPPORTED_VERSION) {
    const supported = asRecord(error.data)?.supported;
    return !(Array.isArray(supported) && supported.includes(MODERN_VERSION));
  }
  return !MODERN_ERROR_CODES.has(error.code);
}

function modern(exchange: Exchange, request: McpRequest): Promise<VendorAnswer> {
  return post(
    exchange,
    {
      "mcp-protocol-version": MODERN_VERSION,
      "mcp-method": request.method,
      ...(request.name === undefined ? {} : { "mcp-name": request.name }),
    },
    {
      jsonrpc: "2.0",
      id: 1,
      method: request.method,
      params: {
        ...request.params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
          "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  );
}

/** The 2025 handshake, then the request in the session it opened. */
async function legacy(exchange: Exchange, request: McpRequest): Promise<McpOutcome> {
  const opened = await post(
    exchange,
    {},
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    },
  );
  const started = outcomeOf(opened, 1);
  if (started.kind !== "result" || opened.kind !== "answered") {
    return started;
  }
  const version =
    typeof started.result.protocolVersion === "string"
      ? started.result.protocolVersion
      : LEGACY_VERSION;
  const session = opened.headers.get("mcp-session-id");
  const headers: Record<string, string> = {
    "mcp-protocol-version": version,
    ...(session === null ? {} : { "mcp-session-id": session }),
  };
  const initialized = await post(exchange, headers, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  if (initialized.kind !== "answered" || initialized.status >= 300) {
    return outcomeOf(initialized, 2);
  }
  return outcomeOf(
    await post(exchange, headers, {
      jsonrpc: "2.0",
      id: 2,
      method: request.method,
      params: request.params,
    }),
    2,
  );
}

/** One MCP request. `timeoutMs` bounds each HTTP request, not the whole exchange. */
export async function mcpRequest(
  fetchImpl: FetchLike,
  target: VendorTarget,
  accessToken: string,
  request: McpRequest,
  timeoutMs: number,
): Promise<McpOutcome> {
  const exchange: Exchange = { fetchImpl, target, accessToken, timeoutMs };
  if (eras.get(target.issuer) === "legacy") {
    return legacy(exchange, request);
  }
  const answer = await modern(exchange, request);
  if (speaksOlderProtocol(answer)) {
    eras.set(target.issuer, "legacy");
    return legacy(exchange, request);
  }
  const outcome = outcomeOf(answer, 1);
  if (outcome.kind === "result") {
    eras.set(target.issuer, "modern");
  }
  return outcome;
}
