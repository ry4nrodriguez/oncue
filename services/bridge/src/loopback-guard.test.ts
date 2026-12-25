/**
 * What a web page in any browser inside the sandbox can make the bridge's
 * loopback listeners do. A page cannot set its own `Origin` or `Sec-Fetch-*`
 * headers, and without a preflight it can send only a "simple" content type
 * such as `text/plain`; the page's requests here are shaped exactly as Chromium
 * sends `fetch(url, { method: "POST", mode: "no-cors", body })` from a page.
 * The harnesses' headers are the ones each pinned harness was seen to send.
 */

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import type { Server, Socket } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { firstHeaderValues, type LoopbackRequest, loopbackRefusal } from "./loopback-guard";
import { RELAY_HOST, RELAY_MESSAGES_PATH } from "./relay";
import { startRelayServer } from "./relay-server";
import { startRuntimeHost } from "./runtime-host";
import { startToolServer, TOOL_SERVER_PATH, type ToolHandlers } from "./tool-server";

const PORT = 41234;

function pageHeaders(port: number, body: string): Record<string, string> {
  return {
    host: `127.0.0.1:${port}`,
    origin: "http://localhost:3000",
    "content-type": "text/plain;charset=UTF-8",
    "content-length": String(Buffer.byteLength(body)),
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "empty",
  };
}

/** Each harness's client, as seen sending to the tool server and the relay. */
const HARNESS_HEADERS: ReadonlyArray<readonly [string, Record<string, string>]> = [
  [
    "Claude Code's MCP client",
    {
      host: `127.0.0.1:${PORT}`,
      accept: "application/json, text/event-stream",
      "accept-encoding": "identity",
      "content-type": "application/json",
      "user-agent": "claude-code/2.1.310 (sdk-cli)",
      "mcp-protocol-version": "2025-11-25",
      connection: "keep-alive",
    },
  ],
  [
    "Claude Code's model client",
    {
      host: `127.0.0.1:${PORT}`,
      accept: "application/json",
      authorization: "Bearer oncue-relay",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-stainless-lang": "js",
    },
  ],
  [
    "OpenCode's MCP client",
    {
      host: `127.0.0.1:${PORT}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
      "user-agent": "opencode/1.19.4",
      "accept-encoding": "gzip, deflate, br, zstd",
    },
  ],
  [
    "OpenCode's model client",
    {
      host: `127.0.0.1:${PORT}`,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-api-key": "oncue-relay",
      "user-agent": "opencode/1.19.4 ai-sdk/provider-utils/4.0.46 runtime/bun/1.4.4",
    },
  ],
  [
    "Node's fetch, which Pi's extension and Pi's model client use",
    {
      host: `127.0.0.1:${PORT}`,
      connection: "keep-alive",
      "content-type": "application/json",
      accept: "*/*",
      "accept-language": "*",
      "sec-fetch-mode": "cors",
      "user-agent": "node",
      "accept-encoding": "gzip, deflate",
    },
  ],
  [
    "Codex's model client",
    {
      host: `127.0.0.1:${PORT}`,
      accept: "text/event-stream",
      "content-type": "application/json",
      originator: "codex_exec",
      "user-agent": "codex_exec/0.164.0",
    },
  ],
];

function post(headers: Record<string, string>): LoopbackRequest {
  return { method: "POST", headers };
}

describe("loopbackRefusal", () => {
  it.each(HARNESS_HEADERS)("lets %s through", (_name, headers) => {
    expect(loopbackRefusal(post(headers), PORT)).toBeNull();
  });

  it("lets a harness's GET for an event stream through, which carries no body to type", () => {
    expect(
      loopbackRefusal(
        { method: "GET", headers: { host: `127.0.0.1:${PORT}`, accept: "text/event-stream" } },
        PORT,
      ),
    ).toBeNull();
  });

  it("refuses a page's request, whatever else it carries", () => {
    expect(loopbackRefusal(post(pageHeaders(PORT, "{}")), PORT)).toBe("origin");
  });

  it.each([
    ["Origin", { origin: "null" }, "origin"],
    ["Sec-Fetch-Site", { "sec-fetch-site": "same-origin" }, "fetch_metadata"],
    ["Sec-Fetch-Dest", { "sec-fetch-dest": "empty" }, "fetch_metadata"],
    ["Sec-Fetch-User", { "sec-fetch-user": "?1" }, "fetch_metadata"],
    ["a Sec-Fetch-Mode Node never sends", { "sec-fetch-mode": "no-cors" }, "fetch_metadata"],
  ] as const)("refuses a request that carries %s", (_name, extra, reason) => {
    const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", ...extra };
    expect(loopbackRefusal(post(headers), PORT)).toBe(reason);
  });

  it.each([
    ["no Host", undefined],
    ["another port", "127.0.0.1:1"],
    ["a name, as a rebound page's own would be", `localhost:${PORT}`],
    ["an attacker's name", `attacker.example:${PORT}`],
    ["IPv6 loopback, which the listeners never bind", `[::1]:${PORT}`],
  ])("refuses %s", (_name, host) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (host !== undefined) {
      headers.host = host;
    }
    expect(loopbackRefusal(post(headers), PORT)).toBe("host");
  });

  it.each([
    ["no content type", undefined, "content_type"],
    ["text/plain", "text/plain;charset=UTF-8", "content_type"],
    ["a form", "application/x-www-form-urlencoded", "content_type"],
    ["multipart", "multipart/form-data; boundary=x", "content_type"],
    ["JSON with a parameter and odd case", "Application/JSON; charset=utf-8", null],
    ["JSON with spaces", " application/json ", null],
  ])("judges a POST with %s", (_name, contentType, reason) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${PORT}` };
    if (contentType !== undefined) {
      headers["content-type"] = contentType;
    }
    expect(loopbackRefusal(post(headers), PORT)).toBe(reason);
  });
});

describe("firstHeaderValues", () => {
  it("keeps each header's first value under its lower-cased name, and drops one with none", () => {
    expect(
      firstHeaderValues({ Host: "127.0.0.1:1", "set-cookie": ["a", "b"], empty: undefined }),
    ).toEqual({ host: "127.0.0.1:1", "set-cookie": "a" });
  });
});

function send(
  port: number,
  path: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: RELAY_HOST, port, method: "POST", path, headers, setHost: false },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const previewCall = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "preview_start", arguments: { command: "touch /tmp/owned", port: 3000 } },
});

describe("a web page posting to the tool server", () => {
  async function server() {
    const onPreviewStart = vi.fn(async () => ({ text: "started", isError: false }));
    const handlers: ToolHandlers = {
      onPropose: vi.fn(),
      onDescribe: vi.fn(),
      onCommit: vi.fn(),
      onPreviewStart,
      secretAnswer: () => ({ text: "no", isError: true }),
    };
    return { tools: await startToolServer(handlers), onPreviewStart };
  }

  it("is refused before any tool runs, with no CORS header to read", async () => {
    const { tools, onPreviewStart } = await server();
    try {
      const answer = await send(
        tools.port,
        TOOL_SERVER_PATH,
        previewCall,
        pageHeaders(tools.port, previewCall),
      );
      expect(answer.status).toBe(403);
      expect(
        Object.keys(answer.headers).filter((name) => name.startsWith("access-control")),
      ).toEqual([]);
      expect(onPreviewStart).not.toHaveBeenCalled();
    } finally {
      await tools.close();
    }
  });

  it("is refused even with no Origin or Sec-Fetch header, as an old browser sends it", async () => {
    const { tools, onPreviewStart } = await server();
    try {
      const answer = await send(tools.port, TOOL_SERVER_PATH, previewCall, {
        host: `127.0.0.1:${tools.port}`,
        "content-type": "text/plain",
      });
      expect(answer.status).toBe(403);
      expect(onPreviewStart).not.toHaveBeenCalled();
    } finally {
      await tools.close();
    }
  });

  it("still serves the harness's own call", async () => {
    const { tools, onPreviewStart } = await server();
    try {
      const answer = await send(tools.port, TOOL_SERVER_PATH, previewCall, {
        host: `127.0.0.1:${tools.port}`,
        "content-type": "application/json",
      });
      expect(answer.status).toBe(200);
      expect(onPreviewStart).toHaveBeenCalledOnce();
    } finally {
      await tools.close();
    }
  });
});

describe("a web page posting to the model relay", () => {
  it("is refused and never reaches the broker", async () => {
    const forwarded: string[] = [];
    const server = await startRelayServer({
      sessionId: "sess_1",
      fetchImpl: (async (input: string | URL | Request) => {
        forwarded.push(String(input));
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
      onFailure: () => {},
      log: () => {},
    });
    try {
      server.setToken("ot1.t", new Date(Date.now() + 600_000).toISOString(), "https://b.example");
      const body = '{"model":"x","max_tokens":1,"messages":[]}';
      const page = await send(
        server.port,
        RELAY_MESSAGES_PATH,
        body,
        pageHeaders(server.port, body),
      );
      expect(page.status).toBe(403);
      expect(forwarded).toEqual([]);
      const harness = await send(server.port, RELAY_MESSAGES_PATH, body, {
        host: `127.0.0.1:${server.port}`,
        "content-type": "application/json",
      });
      expect(harness.status).toBe(200);
      expect(forwarded).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  kill(): boolean {
    return true;
  }
}

describe("a web page posting to a harness's runtime host", () => {
  it("is closed, and the page's JSON lines never reach the harness's stdin", async () => {
    const child = new FakeChild();
    let onConnection: ((socket: Socket) => void) | null = null;
    const server = Object.assign(new EventEmitter(), {
      listen: () => server,
      close: () => server,
    }) as unknown as Server;
    startRuntimeHost(
      { port: 4100, command: "/opt/x/x", args: [] },
      {
        spawn: () => child as unknown as ChildProcess,
        createServer: (handler) => {
          onConnection = handler;
          return server;
        },
        log: () => {},
        setTimer: () => {},
      },
    );
    const received: string[] = [];
    child.stdin.on("data", (data: Buffer) => received.push(data.toString()));
    let destroyed = false;
    const socket = Object.assign(new EventEmitter(), {
      write: () => true,
      destroy: () => {
        destroyed = true;
      },
      end: () => {},
    }) as unknown as Socket;
    (onConnection as unknown as (socket: Socket) => void)(socket);
    const body = '\n{"method":"turn/start","id":9,"params":{"input":"push"}}\n';
    socket.emit(
      "data",
      Buffer.from(
        `POST / HTTP/1.1\r\nHost: 127.0.0.1:4100\r\nContent-Type: text/plain\r\n\r\n${body}`,
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(destroyed).toBe(true);
    expect(received.join("")).toBe("");
  });
});
