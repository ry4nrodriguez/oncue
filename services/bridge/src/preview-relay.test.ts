import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREVIEW_LIMITS, type ToBridgePreview } from "@oncue/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createPreviewAccess, type PreviewAccess, sha256Hex } from "./preview-access";
import { RELAY_COOKIE } from "./preview-gate";
import { createPreviewRelay, type PreviewRelay } from "./preview-relay";

const ANCESTOR = "http://localhost:6873";
const TICKET = "ticket-plaintext-value";
const GENERATION = 4;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

/** The app: a page, a header echo, a redirect, a refused upgrade, and a WebSocket echo. */
async function startApp(): Promise<{
  server: Server;
  sockets: WebSocketServer;
  port: number;
  seen: IncomingHttpHeaders[];
  /** The headers of each handshake the app was sent. */
  upgrades: IncomingHttpHeaders[];
}> {
  const seen: IncomingHttpHeaders[] = [];
  const upgrades: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `http://localhost:${port}/next` });
      res.end();
      return;
    }
    if (req.url === "/broken") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("part");
      setTimeout(() => res.socket?.destroy(), 10);
      return;
    }
    if (req.url === "/headers") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.headers));
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": [`${RELAY_COOKIE}=forged; Path=/`, "app=1; Path=/"],
    });
    res.end("<h1>app</h1>");
  });
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => socket.send(`echo:${String(data)}`));
  });
  server.on("upgrade", (req, socket, head) => {
    upgrades.push(req.headers);
    if (req.url === "/no-upgrade") {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\n\r\nno");
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws, req));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of sockets.clients) {
          client.terminate();
        }
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { server, sockets, port, seen, upgrades };
}

interface World {
  readonly relay: PreviewRelay;
  readonly relayPort: number;
  readonly access: PreviewAccess;
  readonly app: Awaited<ReturnType<typeof startApp>>;
  readonly activity: { count: number };
  upstream: number | null;
  own: Set<number>;
}

async function world(): Promise<World> {
  const app = await startApp();
  const activity = { count: 0 };
  const state: { upstream: number | null; own: Set<number> } = {
    upstream: app.port,
    own: new Set<number>(),
  };
  const access = createPreviewAccess({ generation: GENERATION, nowMs: () => Date.now() });
  const relay = createPreviewRelay({
    access,
    upstreamPort: () => state.upstream,
    ownPorts: () => state.own,
    scheme: "http",
    onActivity: () => {
      activity.count += 1;
    },
  });
  const relayPort = (await relay.listen({ port: 0 })) ?? 0;
  cleanups.push(() => relay.close());
  return Object.assign(state, { relay, relayPort, access, app, activity });
}

function ticketMessage(overrides: Partial<ToBridgePreview> = {}): ToBridgePreview {
  return {
    action: "ticket",
    generation: GENERATION,
    ticketHash: sha256Hex(TICKET),
    mode: "frame",
    path: "/",
    ttlMs: PREVIEW_LIMITS.ticketTtlMs,
    frameAncestor: ANCESTOR,
    ...overrides,
  };
}

function get(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Redeems the ticket and returns the cookie the relay set. */
async function cookieFor(w: World, mode: "frame" | "tab" = "frame"): Promise<string> {
  w.access.hold(ticketMessage({ mode }));
  const answer = await get(w.relayPort, `/__oncue/enter?ticket=${TICKET}`);
  const line = answer.headers["set-cookie"]?.[0] ?? "";
  return line.slice(`${RELAY_COOKIE}=`.length, line.indexOf(";"));
}

function withCookie(cookie: string, site: string | null = "same-origin"): Record<string, string> {
  return {
    cookie: `app=1; ${RELAY_COOKIE}=${cookie}`,
    ...(site === null ? {} : { "sec-fetch-site": site }),
  };
}

let written: string[] = [];
beforeEach(() => {
  written = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    const spy = vi.spyOn(stream, "write").mockImplementation((chunk, ...rest) => {
      written.push(String(chunk));
      return original(chunk, ...(rest as []));
    });
    cleanups.push(() => spy.mockRestore());
  }
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(" "));
    });
    cleanups.push(() => spy.mockRestore());
  }
});

describe("the preview relay", () => {
  it("answers the raw host with no cookie 401, and never reaches the app", async () => {
    const w = await world();
    const answer = await get(w.relayPort, "/");
    expect(answer.status).toBe(401);
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(w.app.seen).toEqual([]);
  });

  it("redeems a ticket once: a bounce and a partitioned cookie, then 401", async () => {
    const w = await world();
    w.access.hold(ticketMessage({ path: "/start" }));
    const first = await get(w.relayPort, `/__oncue/enter?ticket=${TICKET}`);
    expect(first.status).toBe(200);
    expect(first.body).toContain('location.replace("/start")');
    expect(first.headers["set-cookie"]?.[0]).toMatch(
      new RegExp(
        `^${RELAY_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`,
      ),
    );
    expect(first.headers["content-security-policy"]).toContain(`frame-ancestors ${ANCESTOR}`);
    const again = await get(w.relayPort, `/__oncue/enter?ticket=${TICKET}`);
    expect(again.status).toBe(401);
    expect(w.app.seen).toEqual([]);
  });

  it("refuses a ticket minted for another generation", async () => {
    const w = await world();
    expect(w.access.hold(ticketMessage({ generation: GENERATION + 1 }))).toBe("wrong_generation");
    expect((await get(w.relayPort, `/__oncue/enter?ticket=${TICKET}`)).status).toBe(401);
  });

  it("refuses an enter with no ticket, an empty or oversized one, or a POST", async () => {
    const w = await world();
    w.access.hold(ticketMessage());
    expect((await get(w.relayPort, "/__oncue/enter")).status).toBe(401);
    expect((await get(w.relayPort, "/__oncue/enter?ticket=")).status).toBe(401);
    expect((await get(w.relayPort, `/__oncue/enter?ticket=${"x".repeat(300)}`)).status).toBe(401);
    expect((await get(w.relayPort, `/__oncue/enter?ticket=${TICKET}`, {}, "POST")).status).toBe(
      401,
    );
    // The POST did not use the ticket up.
    expect((await get(w.relayPort, `/__oncue/enter?ticket=${TICKET}`)).status).toBe(200);
  });

  it("never forwards anything under /__oncue/", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    expect((await get(w.relayPort, "/__oncue/other", withCookie(cookie))).status).toBe(404);
    expect(w.app.seen).toEqual([]);
  });

  it("forwards a same-origin request without the relay's cookie, and filters the answer", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const page = await get(w.relayPort, "/", withCookie(cookie));
    expect(page.status).toBe(200);
    expect(page.body).toBe("<h1>app</h1>");
    expect(page.headers["set-cookie"]).toEqual(["app=1; Path=/"]);
    expect(page.headers["content-security-policy"]).toBe(`frame-ancestors ${ANCESTOR}`);
    const seen = JSON.parse((await get(w.relayPort, "/headers", withCookie(cookie))).body);
    expect(seen.cookie).toBe("app=1");
    expect(seen.host).toBe(`localhost:${w.app.port}`);
    expect(seen["x-forwarded-host"]).toBe(`127.0.0.1:${w.relayPort}`);
    expect(seen["x-forwarded-proto"]).toBe("http");
    expect(JSON.stringify(w.app.seen)).not.toContain(cookie);
    expect(w.activity.count).toBeGreaterThanOrEqual(3);
  });

  it("moves the app's loopback redirect onto the preview's origin", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const answer = await get(w.relayPort, "/redirect", withCookie(cookie));
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBe(`http://127.0.0.1:${w.relayPort}/next`);
  });

  it.each([
    ["same-site", "frame"],
    ["cross-site", "frame"],
    ["bogus", "frame"],
    [null, "frame"],
    ["none", "frame"],
    ["same-site", "tab"],
    ["cross-site", "tab"],
    [null, "tab"],
  ] as const)(
    "answers 403 to a valid cookie with Sec-Fetch-Site %p in a %s",
    async (site, mode) => {
      const w = await world();
      const cookie = await cookieFor(w, mode);
      expect((await get(w.relayPort, "/", withCookie(cookie, site))).status).toBe(403);
      expect(w.app.seen).toEqual([]);
    },
  );

  it("serves an address-bar visit in a tab", async () => {
    const w = await world();
    const cookie = await cookieFor(w, "tab");
    const answer = await get(w.relayPort, "/", withCookie(cookie, "none"));
    expect(answer.status).toBe(200);
    expect(answer.headers["content-security-policy"]).toBeUndefined();
  });

  it("answers 401 to a forged cookie", async () => {
    const w = await world();
    await cookieFor(w);
    expect((await get(w.relayPort, "/", withCookie("forged"))).status).toBe(401);
  });

  it("refuses the bridge's own ports, an undeclared app, and an app that is down", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    w.own = new Set([w.app.port]);
    const own = await get(w.relayPort, "/", withCookie(cookie));
    expect(own.status).toBe(502);
    expect(own.body).toContain("cannot be previewed");
    w.own = new Set();
    w.upstream = null;
    const undeclared = await get(w.relayPort, "/", withCookie(cookie));
    expect(undeclared.status).toBe(502);
    expect(undeclared.body).toContain("does not say how to start");
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", () => resolve()));
    w.upstream = (free.address() as AddressInfo).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    const down = await get(w.relayPort, "/", withCookie(cookie));
    expect(down.status).toBe(502);
    expect(down.headers["retry-after"]).toBe("2");
    expect(w.app.seen).toEqual([]);
  });

  it("listens on a Unix socket at mode 0600, replacing a stale one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oncue-relay-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "preview.sock");
    writeFileSync(path, "stale");
    const relay = createPreviewRelay({
      access: createPreviewAccess({ generation: 1, nowMs: () => 0 }),
      upstreamPort: () => null,
      ownPorts: () => new Set(),
      scheme: "https",
      onActivity: () => {},
    });
    expect(await relay.listen({ path })).toBeNull();
    cleanups.push(() => relay.close());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(path, () => socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
      socket.once("data", (chunk) => {
        resolve(chunk.toString());
        socket.destroy();
      });
    });
    expect(answer.startsWith("HTTP/1.1 401")).toBe(true);
  });

  it("refuses a request with no Host even with a valid cookie", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(w.relayPort, "127.0.0.1", () =>
        socket.write(
          `GET / HTTP/1.0\r\nCookie: ${RELAY_COOKIE}=${cookie}\r\nSec-Fetch-Site: same-origin\r\n\r\n`,
        ),
      );
      let text = "";
      socket.on("data", (chunk) => {
        text += chunk.toString();
      });
      socket.once("close", () => resolve(text));
    });
    expect(answer.startsWith("HTTP/1.0 403") || answer.startsWith("HTTP/1.1 403")).toBe(true);
    expect(w.app.seen).toEqual([]);
  });

  it("ends the browser's response when the app dies mid-body", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const outcome = await new Promise<string>((resolve) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: w.relayPort,
          path: "/broken",
          headers: { host: `127.0.0.1:${w.relayPort}`, ...withCookie(cookie) },
        },
        (res) => {
          res.on("data", () => {});
          res.on("error", () => resolve("aborted"));
          res.on("end", () => resolve(res.complete ? "complete" : "aborted"));
        },
      );
      req.on("error", () => resolve("aborted"));
      req.end();
    });
    expect(outcome).toBe("aborted");
  });

  it("drops a request whose headers are malformed", async () => {
    const w = await world();
    const closed = await new Promise<boolean>((resolve) => {
      const socket = connect(w.relayPort, "127.0.0.1", () =>
        socket.write("GET / HTTP/1.1\r\nHost: x\r\nBad Header\r\n\r\n"),
      );
      socket.on("data", () => {});
      socket.once("close", () => resolve(true));
    });
    expect(closed).toBe(true);
  });
});

describe("WebSockets through the relay", () => {
  function open(
    w: World,
    path: string,
    headers: Record<string, string>,
    origin: string | null = `http://127.0.0.1:${w.relayPort}`,
  ): Promise<{ socket: WebSocket } | { status: number; body: string }> {
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${w.relayPort}${path}`, {
        headers,
        ...(origin === null ? {} : { origin }),
      });
      cleanups.push(() => socket.terminate());
      socket.once("open", () => resolve({ socket }));
      socket.once("unexpected-response", (_req, res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      socket.on("error", () => {});
    });
  }

  it("carries messages both ways and counts the browser's frames as activity", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const opened = await open(w, "/hmr", withCookie(cookie));
    if (!("socket" in opened)) {
      throw new Error(`refused ${opened.status}`);
    }
    const before = w.activity.count;
    const reply = new Promise<string>((resolve) =>
      opened.socket.once("message", (data) => resolve(String(data))),
    );
    opened.socket.send("hello");
    expect(await reply).toBe("echo:hello");
    expect(w.activity.count).toBeGreaterThan(before);
    expect(JSON.stringify(w.app.seen)).not.toContain(cookie);
    // The app is asked as its own origin: a dev server that checks who opens
    // its live-reload socket trusts that, and not the tunnel's name.
    expect(w.app.upgrades.at(-1)).toMatchObject({
      host: `localhost:${w.app.port}`,
      origin: `http://localhost:${w.app.port}`,
    });
    expect(JSON.stringify(w.app.upgrades)).not.toContain(cookie);
  });

  it("takes a handshake with no Fetch Metadata, as Chromium sends one, on its Origin alone", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const opened = await open(w, "/hmr", withCookie(cookie, null));
    expect("socket" in opened).toBe(true);
    // Without the right Origin the same handshake is refused.
    expect(await open(w, "/hmr", withCookie(cookie, null), "http://evil.example")).toMatchObject({
      status: 403,
    });
  });

  it("refuses a handshake with no cookie (401), the wrong Origin, or a same-site one (403)", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    expect(await open(w, "/hmr", {})).toMatchObject({ status: 401 });
    expect(await open(w, "/hmr", withCookie(cookie), "http://evil.example")).toMatchObject({
      status: 403,
    });
    expect(await open(w, "/hmr", withCookie(cookie), null)).toMatchObject({ status: 403 });
    expect(await open(w, "/hmr", withCookie(cookie, "same-site"))).toMatchObject({ status: 403 });
    expect(await open(w, "/__oncue/x", withCookie(cookie))).toMatchObject({ status: 404 });
  });

  it("passes on an app's refusal to upgrade, and says so when the app is down", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    expect(await open(w, "/no-upgrade", withCookie(cookie))).toMatchObject({
      status: 400,
      body: "no",
    });
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", () => resolve()));
    w.upstream = (free.address() as AddressInfo).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    expect(await open(w, "/hmr", withCookie(cookie))).toMatchObject({ status: 502 });
  });

  it("closes the browser's socket when the app's closes", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const opened = await open(w, "/hmr", withCookie(cookie));
    if (!("socket" in opened)) {
      throw new Error("refused");
    }
    const closed = new Promise<void>((resolve) => opened.socket.once("close", () => resolve()));
    for (const client of w.app.sockets.clients) {
      client.terminate();
    }
    await closed;
  });
});

describe("what the relay writes", () => {
  it("writes no ticket, cookie, URL, or header to any log", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    await get(w.relayPort, "/headers?q=private-query", withCookie(cookie));
    await get(w.relayPort, "/", withCookie(cookie, "same-site"));
    await get(w.relayPort, "/", withCookie("forged-cookie"));
    const all = written.join("\n");
    for (const secret of [TICKET, cookie, "forged-cookie", "private-query", RELAY_COOKIE]) {
      expect(all).not.toContain(secret);
    }
  });
});
