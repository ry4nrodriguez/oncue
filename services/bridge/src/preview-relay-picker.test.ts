import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { PREVIEW_LIMITS, type ToBridgePreview } from "@oncue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createPreviewAccess, type PreviewAccess, sha256Hex } from "./preview-access";
import { RELAY_COOKIE } from "./preview-gate";
import { ANNOTATE_PATH, ANNOTATE_TAG, INJECT_LIMITS, PARENT_ORIGIN_TOKEN } from "./preview-inject";
import { createPreviewRelay } from "./preview-relay";

const ANCESTOR = "http://localhost:6873";
const GENERATION = 2;
const PAGE = "<!doctype html><html><body><h1>app</h1></body></html>";
const BUNDLE = `(()=>{const parent="${PARENT_ORIGIN_TOKEN}";})();`;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function html(res: ServerResponse, body: Buffer, headers: Record<string, string> = {}): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(body);
}

/** An app with a page in every shape the relay has to decide about. */
async function startApp() {
  const seen: IncomingHttpHeaders[] = [];
  const page = Buffer.from(PAGE);
  const server = createServer((req, res) => {
    seen.push(req.headers);
    switch (req.url) {
      case "/gzip":
        return html(res, gzipSync(page), { "content-encoding": "gzip", etag: '"v1"' });
      case "/deflate":
        return html(res, deflateSync(page), { "content-encoding": "deflate" });
      case "/deflate-raw":
        return html(res, deflateRawSync(page), { "content-encoding": "deflate" });
      case "/br":
        return html(res, brotliCompressSync(page), { "content-encoding": "br" });
      case "/bad-gzip":
        return html(res, Buffer.from("not gzip at all"), { "content-encoding": "gzip" });
      case "/bomb":
        return html(res, gzipSync(Buffer.alloc(INJECT_LIMITS.maxBytes + 10, 32)), {
          "content-encoding": "gzip",
        });
      case "/zstd":
        return html(res, Buffer.from("zstd bytes"), { "content-encoding": "zstd" });
      case "/json":
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"a":1}');
        return;
      case "/utf16":
        return html(res, Buffer.from([0xff, 0xfe, 0x3c, 0x00]), {
          "content-type": "text/html",
        });
      case "/big": {
        res.writeHead(200, { "content-type": "text/html" });
        const chunk = Buffer.alloc(256 * 1024, 97);
        for (let sent = 0; sent <= INJECT_LIMITS.maxBytes; sent += chunk.length) {
          res.write(chunk);
        }
        res.end("</html>");
        return;
      }
      case "/slow":
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<html><body>first");
        setTimeout(() => res.end(" then the rest</body></html>"), 150);
        return;
      case "/dies":
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<html>part");
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      default:
        return html(res, page, {
          "set-cookie": `${RELAY_COOKIE}=forged; Path=/`,
          "content-length": String(page.length),
        });
    }
  });
  const sockets = new WebSocketServer({ noServer: true });
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => socket.send(`echo:${String(data)}`));
  });
  server.on("upgrade", (req, socket, head) => {
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws, req));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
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
  return { port: (server.address() as AddressInfo).port, seen };
}

async function world(options: { script?: string | null; waitMs?: number } = {}) {
  const app = await startApp();
  const access = createPreviewAccess({ generation: GENERATION, nowMs: () => Date.now() });
  const relay = createPreviewRelay({
    access,
    upstreamPort: () => app.port,
    ownPorts: () => new Set(),
    scheme: "http",
    onActivity: () => undefined,
    annotateScript: options.script === undefined ? BUNDLE : options.script,
    ...(options.waitMs === undefined ? {} : { injectWaitMs: options.waitMs }),
  });
  const relayPort = (await relay.listen({ port: 0 })) ?? 0;
  cleanups.push(() => relay.close());
  return { app, access, relayPort };
}

function request(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

let ticketCount = 0;
async function cookieFor(
  w: { access: PreviewAccess; relayPort: number },
  overrides: Partial<ToBridgePreview> = {},
): Promise<string> {
  ticketCount += 1;
  const ticket = `ticket-${ticketCount}`;
  w.access.hold({
    action: "ticket",
    generation: GENERATION,
    ticketHash: sha256Hex(ticket),
    mode: "frame",
    path: "/",
    ttlMs: PREVIEW_LIMITS.ticketTtlMs,
    frameAncestor: ANCESTOR,
    ...overrides,
  });
  const answer = await request(w.relayPort, `/__oncue/enter?ticket=${ticket}`);
  const line = answer.headers["set-cookie"]?.[0] ?? "";
  return line.slice(`${RELAY_COOKIE}=`.length, line.indexOf(";"));
}

function page(cookie: string, dest = "iframe", site = "same-origin"): Record<string, string> {
  return {
    cookie: `${RELAY_COOKIE}=${cookie}`,
    "sec-fetch-site": site,
    "sec-fetch-dest": dest,
    "accept-encoding": "gzip, br",
  };
}

function countTags(body: Buffer): number {
  return body.toString("utf8").split(ANNOTATE_TAG).length - 1;
}

describe("the relay's picker tag", () => {
  it("adds the tag once to a page loaded in the panel, with headers to match", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const answer = await request(w.relayPort, "/", page(cookie));
    expect(answer.status).toBe(200);
    expect(countTags(answer.body)).toBe(1);
    expect(answer.body.toString()).toBe(`${PAGE}\n${ANNOTATE_TAG}\n`);
    expect(answer.headers["content-length"]).toBe(String(answer.body.length));
    // The relay's own rules still hold on the changed page.
    expect(answer.headers["content-security-policy"]).toBe(`frame-ancestors ${ANCESTOR}`);
    expect(answer.headers["set-cookie"]).toBeUndefined();
    // The app was asked for an unencoded body.
    expect(w.app.seen.at(-1)?.["accept-encoding"]).toBe("identity");
    const document = await request(w.relayPort, "/", page(cookie, "document"));
    expect(countTags(document.body)).toBe(1);
  });

  it("decodes gzip, deflate (wrapped or raw) and brotli before adding it", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    for (const path of ["/gzip", "/deflate", "/deflate-raw", "/br"]) {
      const answer = await request(w.relayPort, path, page(cookie));
      expect(answer.body.toString(), path).toBe(`${PAGE}\n${ANNOTATE_TAG}\n`);
      expect(answer.headers["content-encoding"], path).toBeUndefined();
      expect(answer.headers["content-length"], path).toBe(String(answer.body.length));
    }
    const gzip = await request(w.relayPort, "/gzip", page(cookie));
    expect(gzip.headers.etag).toBe('W/"v1"');
  });

  it("passes a page it cannot decode, or that decodes past the bound, through untouched", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const bad = await request(w.relayPort, "/bad-gzip", page(cookie));
    expect(bad.body.toString()).toBe("not gzip at all");
    expect(bad.headers["content-encoding"]).toBe("gzip");
    const bomb = await request(w.relayPort, "/bomb", page(cookie));
    expect(bomb.headers["content-encoding"]).toBe("gzip");
    expect(countTags(bomb.body)).toBe(0);
    const zstd = await request(w.relayPort, "/zstd", page(cookie));
    expect(zstd.body.toString()).toBe("zstd bytes");
    expect(zstd.headers["content-encoding"]).toBe("zstd");
  });

  it("leaves other content, UTF-16 pages, and oversized or slow pages as the app sent them", async () => {
    const w = await world({ waitMs: 50 });
    const cookie = await cookieFor(w);
    const json = await request(w.relayPort, "/json", page(cookie));
    expect(json.body.toString()).toBe('{"a":1}');
    const utf16 = await request(w.relayPort, "/utf16", page(cookie));
    expect([...utf16.body]).toEqual([0xff, 0xfe, 0x3c, 0x00]);
    const big = await request(w.relayPort, "/big", page(cookie));
    expect(big.body.length).toBeGreaterThan(INJECT_LIMITS.maxBytes);
    expect(big.body.toString("utf8").endsWith("</html>")).toBe(true);
    expect(countTags(big.body)).toBe(0);
    const slow = await request(w.relayPort, "/slow", page(cookie));
    expect(slow.body.toString()).toBe("<html><body>first then the rest</body></html>");
  });

  it("ends the browser's answer when the app dies while the page is held", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    await expect(request(w.relayPort, "/dies", page(cookie))).rejects.toThrow();
  });

  it("never touches a request that is not a page load in the panel", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    for (const dest of ["empty", "script", "image"]) {
      const answer = await request(w.relayPort, "/", page(cookie, dest));
      expect(answer.body.toString(), dest).toBe(PAGE);
      expect(w.app.seen.at(-1)?.["accept-encoding"], dest).toBe("gzip, br");
    }
    const post = await request(w.relayPort, "/", page(cookie), "POST");
    expect(post.body.toString()).toBe(PAGE);
    const tab = await cookieFor(w, { mode: "tab" });
    const inTab = await request(w.relayPort, "/", page(tab, "document", "none"));
    expect(inTab.body.toString()).toBe(PAGE);
  });

  it("adds nothing and serves no picker when the bridge has none", async () => {
    const w = await world({ script: null });
    const cookie = await cookieFor(w);
    const answer = await request(w.relayPort, "/", page(cookie));
    expect(answer.body.toString()).toBe(PAGE);
    expect(w.app.seen.at(-1)?.["accept-encoding"]).toBe("gzip, br");
    const script = await request(w.relayPort, ANNOTATE_PATH, page(cookie, "script"));
    expect(script.status).toBe(404);
  });

  it("leaves a WebSocket alone", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const origin = `http://127.0.0.1:${w.relayPort}`;
    const socket = new WebSocket(`ws://127.0.0.1:${w.relayPort}/ws`, {
      headers: { cookie: `${RELAY_COOKIE}=${cookie}`, origin },
    });
    cleanups.push(() => socket.terminate());
    const reply = await new Promise<string>((resolve, reject) => {
      socket.on("open", () => socket.send("hi"));
      socket.on("message", (data) => resolve(String(data)));
      socket.on("error", reject);
    });
    expect(reply).toBe("echo:hi");
  });
});

describe("the picker's own path", () => {
  it("serves the picker with the framing origin written in", async () => {
    const w = await world();
    const cookie = await cookieFor(w);
    const answer = await request(w.relayPort, ANNOTATE_PATH, page(cookie, "script"));
    expect(answer.status).toBe(200);
    expect(answer.body.toString()).toBe(`(()=>{const parent="${ANCESTOR}";})();`);
    expect(answer.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    expect(answer.headers["cache-control"]).toBe("no-store");
    // Never forwarded to the app.
    expect(w.app.seen).toHaveLength(0);
  });

  it("needs the cookie and the same Fetch Metadata as every request", async () => {
    const w = await world();
    expect((await request(w.relayPort, ANNOTATE_PATH)).status).toBe(401);
    const cookie = await cookieFor(w);
    for (const site of ["same-site", "cross-site", "none"]) {
      const answer = await request(w.relayPort, ANNOTATE_PATH, page(cookie, "script", site));
      expect(answer.status, site).toBe(403);
    }
    expect(w.app.seen).toHaveLength(0);
  });

  it("is not served to a tab, to another method, or for an origin that is not plain", async () => {
    const w = await world();
    const tab = await cookieFor(w, { mode: "tab" });
    expect((await request(w.relayPort, ANNOTATE_PATH, page(tab, "script"))).status).toBe(404);
    const cookie = await cookieFor(w);
    expect((await request(w.relayPort, ANNOTATE_PATH, page(cookie, "script"), "POST")).status).toBe(
      404,
    );
    const odd = await cookieFor(w, { frameAncestor: 'https://x.example";alert(1)//' });
    expect((await request(w.relayPort, ANNOTATE_PATH, page(odd, "script"))).status).toBe(404);
  });
});
