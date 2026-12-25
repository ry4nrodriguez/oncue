/**
 * The bridge's preview relay (record 09, "Previews"). It listens on a Unix
 * socket the supervisor splices the public tunnel's connections to, and is
 * the only gate between the internet and the app: a request is forwarded to
 * the app on loopback only with a cookie bought by a ticket the session
 * object minted, and only when the browser says it came from the preview's
 * own origin. The only body it reads or changes is an HTML page loaded in
 * OnCue's panel, which gets one script tag for the annotation picker within
 * fixed bounds (`preview-inject.ts`); every other body streams through
 * untouched. It logs nothing about a request: never a URL, header, ticket,
 * or cookie.
 */

import { chmodSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { brotliDecompress, gunzip, inflate, inflateRaw } from "node:zlib";
import type { CookieGrant, PreviewAccess } from "./preview-access";
import {
  bouncePage,
  downstreamResponseHeaders,
  ENTER_PATH,
  fetchMetadataAllows,
  RESERVED_PREFIX,
  type RelayRefusal,
  rawHeaderLines,
  refusalPage,
  relayCookiesOf,
  type Scheme,
  setCookieHeader,
  upstreamPortAllowed,
  upstreamRequestHeaders,
  webSocketOriginAllowed,
} from "./preview-gate";
import {
  ANNOTATE_PATH,
  annotateScriptFor,
  annotateScriptHeaders,
  type BodyEncoding,
  INJECT_LIMITS,
  injectableEncoding,
  injectedHeaders,
  isPanelNavigation,
  withAnnotateTag,
} from "./preview-inject";

/** The relay's own bounds: it shares the bridge's process. */
export const RELAY_LIMITS = {
  maxConnections: 64,
  headersTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
  maxHeaderBytes: 16 * 1024,
} as const;

export interface PreviewRelayDeps {
  readonly access: PreviewAccess;
  /** The port the project file shows (`preview.port`, else `start.port`), or null when it names none. */
  readonly upstreamPort: () => number | null;
  /** Every loopback port the bridge itself listens on; the relay never forwards to one. */
  readonly ownPorts: () => ReadonlySet<number>;
  /** `https` behind Modal's tunnel; `http` on a local stack. */
  readonly scheme: Scheme;
  /** Called for each request the browser makes and each WebSocket frame it sends. */
  readonly onActivity: () => void;
  /** Where the app listens; 127.0.0.1 unless a test says otherwise. */
  readonly upstreamHost?: string;
  /**
   * The bundled annotation picker, still naming its parent by the token
   * `annotateScriptFor` replaces. Absent or null, no page gets the picker.
   */
  readonly annotateScript?: string | null;
  /** How long a page may take to arrive before it passes through without the picker; for tests. */
  readonly injectWaitMs?: number;
}

export interface PreviewRelay {
  readonly server: Server;
  /** Listens on a Unix socket path (mode 0600) or, in a test, on a loopback port. */
  listen(target: { readonly path: string } | { readonly port: number }): Promise<number | null>;
  close(): Promise<void>;
}

type Refused = { readonly kind: "refused"; readonly refusal: RelayRefusal };

type Authorized =
  | {
      readonly kind: "authorized";
      readonly grant: CookieGrant;
      /** The `Host` the browser sent: the preview's own host. */
      readonly host: string;
    }
  | Refused;

type Admission =
  | {
      readonly kind: "admitted";
      readonly grant: CookieGrant;
      readonly port: number;
      readonly host: string;
    }
  | Refused;

function pathOf(url: string): string {
  const query = url.indexOf("?");
  return query < 0 ? url : url.slice(0, query);
}

function ticketOf(url: string): string | null {
  const query = url.indexOf("?");
  if (query < 0) {
    return null;
  }
  const ticket = new URLSearchParams(url.slice(query + 1)).get("ticket");
  return ticket === null || ticket.length === 0 || ticket.length > 256 ? null : ticket;
}

/** A socket error the relay has nothing to add to: the socket's close does the rest. */
function ignoreError(): void {}

function sendRefusal(res: ServerResponse, refusal: RelayRefusal): void {
  const page = refusalPage(refusal);
  res.writeHead(page.status, page.headers);
  res.end(page.body);
}

function rawStatus(code: number, message: string): string {
  return `HTTP/1.1 ${code} ${message}\r\n`;
}

/** Undoes a body's encoding within the relay's bound; null when it cannot. */
function decodeBody(
  raw: Buffer,
  encoding: BodyEncoding,
  done: (decoded: Buffer | null) => void,
): void {
  const options = { maxOutputLength: INJECT_LIMITS.maxBytes };
  const settle = (error: Error | null, out: Buffer) => done(error === null ? out : null);
  switch (encoding) {
    case "identity":
      done(raw);
      return;
    case "gzip":
      gunzip(raw, options, settle);
      return;
    case "br":
      brotliDecompress(raw, options, settle);
      return;
    case "deflate":
      // `deflate` is meant to be zlib-wrapped; some servers send it raw.
      inflate(raw, options, (error, out) =>
        error === null ? done(out) : inflateRaw(raw, options, settle),
      );
      return;
  }
}

/**
 * Holds a panel page until it has all arrived, then sends it with the
 * picker's tag. A page past the size bound or the time bound, or one that
 * cannot be decoded, goes to the browser exactly as the app sent it.
 */
function sendWithPicker(
  answer: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: OutgoingHttpHeaders,
  encoding: BodyEncoding,
  waitMs: number,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const passThrough = (): void => {
    settled = true;
    clearTimeout(timer);
    res.writeHead(status, headers);
    for (const chunk of chunks) {
      res.write(chunk);
    }
    chunks.length = 0;
    answer.pipe(res);
  };
  const timer = setTimeout(passThrough, waitMs);
  res.on("close", () => clearTimeout(timer));
  answer.on("data", (chunk: Buffer) => {
    if (settled) {
      return;
    }
    chunks.push(chunk);
    size += chunk.length;
    if (size > INJECT_LIMITS.maxBytes) {
      passThrough();
    }
  });
  answer.on("end", () => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    const raw = Buffer.concat(chunks);
    decodeBody(raw, encoding, (decoded) => {
      const changed = decoded === null ? null : withAnnotateTag(decoded);
      if (changed === null) {
        res.writeHead(status, headers);
        res.end(raw);
        return;
      }
      res.writeHead(status, injectedHeaders(headers, changed.length));
      res.end(changed);
    });
  });
}

/** A refusal on a socket that asked to upgrade: the same fixed page, then closed. */
function refuseUpgrade(socket: Duplex, refusal: RelayRefusal): void {
  const page = refusalPage(refusal);
  socket.end(
    `${rawStatus(page.status, page.reason)}${rawHeaderLines({
      ...page.headers,
      "content-length": String(Buffer.byteLength(page.body)),
      connection: "close",
    })}\r\n${page.body}`,
  );
}

export function createPreviewRelay(deps: PreviewRelayDeps): PreviewRelay {
  const upstreamHost = deps.upstreamHost ?? "127.0.0.1";

  /** Cookie first (401), then Fetch Metadata and the host (403). */
  function authorize(req: IncomingMessage, upgrade: boolean): Authorized {
    let grant: CookieGrant | null = null;
    for (const value of relayCookiesOf(req.headers.cookie)) {
      grant = deps.access.check(value);
      if (grant !== null) {
        break;
      }
    }
    if (grant === null) {
      return { kind: "refused", refusal: "unauthenticated" };
    }
    const host = req.headers.host;
    if (
      !fetchMetadataAllows(grant.mode, req.headers["sec-fetch-site"], upgrade) ||
      host === undefined
    ) {
      return { kind: "refused", refusal: "forbidden" };
    }
    if (upgrade && !webSocketOriginAllowed(req.headers.origin, host, deps.scheme)) {
      return { kind: "refused", refusal: "forbidden" };
    }
    return { kind: "authorized", grant, host };
  }

  /** `authorize`, then the app's port. */
  function admit(req: IncomingMessage, upgrade: boolean): Admission {
    const authorized = authorize(req, upgrade);
    if (authorized.kind === "refused") {
      return authorized;
    }
    const { grant, host } = authorized;
    const port = deps.upstreamPort();
    if (port === null) {
      return { kind: "refused", refusal: "app_not_declared" };
    }
    if (!upstreamPortAllowed(port, deps.ownPorts())) {
      return { kind: "refused", refusal: "app_port_refused" };
    }
    return { kind: "admitted", grant, port, host };
  }

  function responseOptions(admitted: Extract<Admission, { kind: "admitted" }>) {
    return {
      mode: admitted.grant.mode,
      frameAncestor: admitted.grant.frameAncestor,
      previewOrigin: `${deps.scheme}://${admitted.host}`,
      upstreamPort: admitted.port,
    };
  }

  function upstreamFor(
    req: IncomingMessage,
    url: string,
    admitted: Extract<Admission, { kind: "admitted" }>,
    upgrade: boolean,
    identityEncoding = false,
  ) {
    return httpRequest({
      host: upstreamHost,
      port: admitted.port,
      method: req.method,
      path: url,
      headers: upstreamRequestHeaders(req.headers, {
        port: admitted.port,
        previewHost: admitted.host,
        scheme: deps.scheme,
        upgrade,
        identityEncoding,
      }),
    });
  }

  /** The picker, behind the same cookie and Fetch Metadata rules as the app; only in the panel. */
  function serveAnnotateScript(req: IncomingMessage, res: ServerResponse): void {
    const authorized = authorize(req, false);
    if (authorized.kind === "refused") {
      sendRefusal(res, authorized.refusal);
      return;
    }
    const bundle = deps.annotateScript ?? null;
    const body =
      bundle === null || req.method !== "GET" || authorized.grant.mode !== "frame"
        ? null
        : annotateScriptFor(bundle, authorized.grant.frameAncestor);
    if (body === null) {
      sendRefusal(res, "not_found");
      return;
    }
    res.writeHead(200, annotateScriptHeaders(body));
    res.end(body);
  }

  function redeem(req: IncomingMessage, res: ServerResponse, url: string): void {
    const ticket = req.method === "GET" ? ticketOf(url) : null;
    const redeemed = ticket === null ? null : deps.access.redeem(ticket);
    if (redeemed === null) {
      sendRefusal(res, "unauthenticated");
      return;
    }
    const page = bouncePage(redeemed.grant.path, redeemed.grant.mode, redeemed.grant.frameAncestor);
    res.writeHead(200, {
      ...page.headers,
      "set-cookie": setCookieHeader(redeemed.cookie, redeemed.grant.mode),
    });
    res.end(page.body);
  }

  function onRequest(req: IncomingMessage, res: ServerResponse): void {
    deps.onActivity();
    // A server request always has a URL; only a client response lacks one.
    const url = req.url as string;
    const path = pathOf(url);
    if (path === ENTER_PATH) {
      redeem(req, res, url);
      return;
    }
    if (path === ANNOTATE_PATH) {
      serveAnnotateScript(req, res);
      return;
    }
    if (path.startsWith(RESERVED_PREFIX)) {
      sendRefusal(res, "not_found");
      return;
    }
    const admission = admit(req, false);
    if (admission.kind === "refused") {
      sendRefusal(res, admission.refusal);
      return;
    }
    const pickerWanted =
      (deps.annotateScript ?? null) !== null &&
      isPanelNavigation(req.method, req.headers, admission.grant.mode);
    const upstream = upstreamFor(req, url, admission, false, pickerWanted);
    upstream.on("response", (answer) => {
      // A parsed client response always has a status code.
      const status = answer.statusCode as number;
      const headers = downstreamResponseHeaders(answer.headers, {
        ...responseOptions(admission),
        upgrade: false,
      });
      // Once an answer began, an app that dies mid-body ends the browser's
      // response through the answer's own error.
      upstream.off("error", beforeAnswer);
      upstream.on("error", ignoreError);
      answer.on("error", () => res.destroy());
      const encoding = pickerWanted ? injectableEncoding(status, answer.headers) : null;
      if (encoding === null) {
        res.writeHead(status, headers);
        answer.pipe(res);
        return;
      }
      sendWithPicker(
        answer,
        res,
        status,
        headers,
        encoding,
        deps.injectWaitMs ?? INJECT_LIMITS.maxWaitMs,
      );
    });
    const beforeAnswer = (): void => sendRefusal(res, "app_not_running");
    upstream.on("error", beforeAnswer);
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", ignoreError);
    deps.onActivity();
    const url = req.url as string;
    if (pathOf(url).startsWith(RESERVED_PREFIX)) {
      refuseUpgrade(socket, "not_found");
      return;
    }
    const admission = admit(req, true);
    if (admission.kind === "refused") {
      refuseUpgrade(socket, admission.refusal);
      return;
    }
    const upstream = upstreamFor(req, url, admission, true);
    upstream.on("upgrade", (answer, appSocket, appHead) => {
      appSocket.on("error", () => socket.destroy());
      socket.on("error", () => appSocket.destroy());
      socket.write(
        `${rawStatus(101, "Switching Protocols")}${rawHeaderLines(
          downstreamResponseHeaders(answer.headers, {
            ...responseOptions(admission),
            upgrade: true,
          }),
        )}\r\n`,
      );
      // Bytes either side sent with the handshake; usually none.
      socket.write(appHead);
      appSocket.write(head);
      socket.on("data", () => deps.onActivity());
      socket.pipe(appSocket);
      appSocket.pipe(socket);
      socket.once("close", () => appSocket.destroy());
      appSocket.once("close", () => socket.destroy());
    });
    upstream.on("response", (answer) => {
      // The app declined the upgrade: its answer, as it is, then closed.
      socket.write(
        `${rawStatus(answer.statusCode as number, String(answer.statusMessage))}${rawHeaderLines({
          ...downstreamResponseHeaders(answer.headers, {
            ...responseOptions(admission),
            upgrade: false,
          }),
          connection: "close",
        })}\r\n`,
      );
      answer.pipe(socket);
    });
    upstream.on("error", () => refuseUpgrade(socket, "app_not_running"));
    socket.once("close", () => upstream.destroy());
    upstream.end();
  }

  const server = createServer({
    headersTimeout: RELAY_LIMITS.headersTimeoutMs,
    requestTimeout: 0,
    keepAliveTimeout: RELAY_LIMITS.keepAliveTimeoutMs,
    maxHeaderSize: RELAY_LIMITS.maxHeaderBytes,
  });
  server.maxConnections = RELAY_LIMITS.maxConnections;
  server.on("request", onRequest);
  server.on("upgrade", onUpgrade);
  server.on("clientError", (_error, socket) => socket.destroy());

  return {
    server,
    listen(target) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        if ("path" in target) {
          // A socket left by an earlier bridge process in this container.
          rmSync(target.path, { force: true });
          server.listen(target.path, () => {
            server.off("error", reject);
            chmodSync(target.path, 0o600);
            resolve(null);
          });
          return;
        }
        server.listen(target.port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
