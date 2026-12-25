/**
 * The relay's rules, as pure functions over headers (record 09, "Previews").
 * The relay in `preview-relay.ts` only moves bytes; everything it decides
 * about a request is decided here.
 *
 * Modal's tunnel hosts share one site (`modal.host` is not a public suffix),
 * so `SameSite` cannot keep another Modal user's page from sending the
 * preview a request with the user's cookie. Fetch Metadata can: a browser
 * says `Sec-Fetch-Site: same-site` for such a request, and the relay serves
 * only `same-origin` ones (and `none`, an address-bar visit, in a tab).
 */

import { createHash } from "node:crypto";
import type { IncomingHttpHeaders, OutgoingHttpHeader, OutgoingHttpHeaders } from "node:http";
import { PREVIEW_LIMITS, PREVIEW_RELAY_PORT, type PreviewMode } from "@oncue/protocol";
import { RESERVED_APP_PORTS } from "./repo-config";

/** The relay's own cookie. `__Host-` keeps any other host, `*.modal.host` included, from setting it. */
export const RELAY_COOKIE = "__Host-oncue_preview";
/** Where a ticket is redeemed. Nothing under `RESERVED_PREFIX` is ever forwarded to the app. */
export const ENTER_PATH = "/__oncue/enter";
export const RESERVED_PREFIX = "/__oncue/";

export type Scheme = "https" | "http";

/** Every value of the relay's cookie in a `Cookie` header; a browser may send more than one. */
export function relayCookiesOf(header: string | undefined): readonly string[] {
  if (header === undefined) {
    return [];
  }
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === RELAY_COOKIE) {
      values.push(part.slice(eq + 1).trim());
    }
  }
  return values;
}

/** The `Cookie` header with the relay's cookie removed, or undefined when nothing else is left. */
export function withoutRelayCookie(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith(`${RELAY_COOKIE}=`));
  return kept.length === 0 ? undefined : kept.join("; ");
}

export type FetchSiteVerdict =
  | "allow"
  /** Another `*.modal.host` page, or a subdomain: the case `SameSite` cannot stop. */
  | "same_site"
  | "cross_site"
  /** An address-bar visit is a tab's, never the panel's. */
  | "none_in_frame"
  | "unknown"
  | "absent";

/** Whether a request carrying a valid cookie may be served, by `Sec-Fetch-Site`. */
export function fetchSiteVerdict(
  mode: PreviewMode,
  header: string | readonly string[] | undefined,
): FetchSiteVerdict {
  if (header === undefined) {
    return "absent";
  }
  if (typeof header !== "string") {
    return "unknown";
  }
  switch (header) {
    case "same-origin":
      return "allow";
    case "none":
      return mode === "tab" ? "allow" : "none_in_frame";
    case "same-site":
      return "same_site";
    case "cross-site":
      return "cross_site";
    default:
      return "unknown";
  }
}

/**
 * Whether a request's Fetch Metadata lets it through. A WebSocket handshake
 * may carry none: Chromium sends no `Sec-Fetch-*` on one, so a handshake is
 * held to its `Origin` instead
 * (`webSocketOriginAllowed`), which a browser always sends and page script
 * cannot set. One that does carry the header is held to it like any request.
 */
export function fetchMetadataAllows(
  mode: PreviewMode,
  header: string | readonly string[] | undefined,
  upgrade: boolean,
): boolean {
  const verdict = fetchSiteVerdict(mode, header);
  return verdict === "allow" || (upgrade && verdict === "absent");
}

/** A WebSocket handshake must come from the preview's own page. */
export function webSocketOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  scheme: Scheme,
): boolean {
  return origin !== undefined && host !== undefined && origin === `${scheme}://${host}`;
}

/**
 * The app's port is one the agent's app may use: never OnCue's own (OpenCode,
 * the services, the relay) and never one the bridge itself listens on.
 */
export function upstreamPortAllowed(port: number, ownPorts: ReadonlySet<number>): boolean {
  return (
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    port !== PREVIEW_RELAY_PORT &&
    !RESERVED_APP_PORTS.has(port) &&
    !ownPorts.has(port)
  );
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** The hop-by-hop headers, and any the `Connection` header names. */
function hopByHop(headers: IncomingHttpHeaders): Set<string> {
  const names = new Set(HOP_BY_HOP);
  const connection = headers.connection;
  if (typeof connection === "string") {
    for (const name of connection.split(",")) {
      names.add(name.trim().toLowerCase());
    }
  }
  return names;
}

export interface UpstreamRequestOptions {
  readonly port: number;
  /** The `Host` the browser sent: the preview's own host. */
  readonly previewHost: string;
  readonly scheme: Scheme;
  /** A WebSocket handshake keeps `Connection: Upgrade` and `Upgrade`. */
  readonly upgrade: boolean;
  /**
   * A page load the relay may add the picker to asks for an unencoded body,
   * so the relay rarely has to decompress one (`preview-inject.ts`).
   */
  readonly identityEncoding?: boolean;
}

/**
 * What the app is sent: the browser's headers without the relay's cookie,
 * the hop-by-hop ones, or any forwarding header the client made up, with
 * `Host` set to the app's loopback name (which a dev server accepts without
 * being told about the tunnel) and the tunnel's host and scheme forwarded. A
 * WebSocket handshake's `Origin` becomes the same loopback origin; any other
 * request keeps the `Origin` the browser sent.
 */
export function upstreamRequestHeaders(
  headers: IncomingHttpHeaders,
  options: UpstreamRequestOptions,
): OutgoingHttpHeaders {
  const dropped = hopByHop(headers);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (
      value === undefined ||
      dropped.has(name) ||
      name === "host" ||
      name === "cookie" ||
      name === "forwarded" ||
      name.startsWith("x-forwarded-")
    ) {
      continue;
    }
    out[name] = value;
  }
  const cookie = withoutRelayCookie(headers.cookie);
  if (cookie !== undefined) {
    out.cookie = cookie;
  }
  if (options.upgrade) {
    out.connection = "Upgrade";
    out.upgrade = typeof headers.upgrade === "string" ? headers.upgrade : "websocket";
    // The relay admits a handshake only when its `Origin` is the preview's
    // own (`webSocketOriginAllowed`). To the app that is its own origin, under
    // the loopback name its `Host` already carries. A dev server that checks
    // who opens its live-reload socket refuses the tunnel's name, and its page
    // then never runs.
    if (headers.origin !== undefined) {
      out.origin = `http://localhost:${options.port}`;
    }
  }
  if (options.identityEncoding === true) {
    out["accept-encoding"] = "identity";
  }
  out.host = `localhost:${options.port}`;
  out["x-forwarded-host"] = options.previewHost;
  out["x-forwarded-proto"] = options.scheme;
  return out;
}

export interface DownstreamResponseOptions {
  readonly mode: PreviewMode;
  readonly frameAncestor: string;
  /** `scheme://host` of the preview, what a loopback redirect is rewritten to. */
  readonly previewOrigin: string;
  readonly upstreamPort: number;
  /** A `101` keeps `Connection` and `Upgrade`. */
  readonly upgrade: boolean;
}

function setsRelayCookie(line: string): boolean {
  const eq = line.indexOf("=");
  const name = (eq < 0 ? line : line.slice(0, eq)).trim().toLowerCase();
  return name === RELAY_COOKIE.toLowerCase();
}

/** A redirect to the app's own loopback address, rewritten onto the preview's origin. */
export function rewriteLocation(location: string, previewOrigin: string, port: number): string {
  for (const prefix of [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `https://localhost:${port}`,
    `https://127.0.0.1:${port}`,
  ]) {
    if (location === prefix) {
      return `${previewOrigin}/`;
    }
    if (location.startsWith(prefix) && ["/", "?", "#"].includes(location.charAt(prefix.length))) {
      return `${previewOrigin}${location.slice(prefix.length)}`;
    }
  }
  return location;
}

/**
 * What the browser is sent from the app: without hop-by-hop headers, without
 * any attempt to set the relay's own cookie, with a loopback redirect moved
 * onto the preview's origin, and, in the panel, with a second
 * `Content-Security-Policy` that lets only OnCue frame it. Policies combine
 * by intersection, so the app's own still holds. The only body the relay
 * changes is a panel page's, which gets the picker's tag (`preview-inject.ts`).
 */
export function downstreamResponseHeaders(
  headers: IncomingHttpHeaders,
  options: DownstreamResponseOptions,
): OutgoingHttpHeaders {
  const dropped = hopByHop(headers);
  const out: Record<string, OutgoingHttpHeader> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || dropped.has(name)) {
      continue;
    }
    out[name] = value;
  }
  const setCookie = headers["set-cookie"];
  if (setCookie !== undefined) {
    const kept = setCookie.filter((line) => !setsRelayCookie(line));
    if (kept.length === 0) {
      delete out["set-cookie"];
    } else {
      out["set-cookie"] = kept;
    }
  }
  if (typeof headers.location === "string") {
    out.location = rewriteLocation(headers.location, options.previewOrigin, options.upstreamPort);
  }
  if (options.mode === "frame") {
    const own = `frame-ancestors ${options.frameAncestor}`;
    const app = headers["content-security-policy"];
    out["content-security-policy"] = typeof app === "string" ? [app, own] : own;
  }
  if (options.upgrade) {
    out.connection = "Upgrade";
    out.upgrade = typeof headers.upgrade === "string" ? headers.upgrade : "websocket";
  }
  return out;
}

/** The relay's cookie, for the mode the ticket named. */
export function setCookieHeader(value: string, mode: PreviewMode): string {
  const maxAge = Math.floor(PREVIEW_LIMITS.cookieLifeMs / 1000);
  return mode === "frame"
    ? `${RELAY_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=${maxAge}`
    : `${RELAY_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

/**
 * The page a redeemed ticket gets: it moves to the stored path with a
 * same-origin, document-started navigation (not a redirect), so the new
 * cookie is sent and the ticket's URL is replaced in history.
 */
export function bouncePage(
  path: string,
  mode: PreviewMode,
  frameAncestor: string,
): { readonly body: string; readonly headers: OutgoingHttpHeaders } {
  // `<` is escaped so no path can close the script element.
  const script = `location.replace(${JSON.stringify(path).replace(/</g, "\\u003c")})`;
  const hash = createHash("sha256").update(script, "utf8").digest("base64");
  return {
    body: `<!doctype html><meta charset="utf-8"><title>Opening the preview</title><script>${script}</script>`,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src 'sha256-${hash}'; frame-ancestors ${
        mode === "frame" ? frameAncestor : "'none'"
      }`,
    },
  };
}

export type RelayRefusal =
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "app_not_declared"
  | "app_port_refused"
  | "app_not_running";

const REFUSAL_PAGES: Readonly<
  Record<RelayRefusal, { status: number; reason: string; text: string }>
> = {
  unauthenticated: {
    status: 401,
    reason: "Unauthorized",
    text: "This preview needs a fresh link. Open it again from OnCue.",
  },
  forbidden: {
    status: 403,
    reason: "Forbidden",
    text: "This request did not come from the preview itself, so it was refused.",
  },
  not_found: { status: 404, reason: "Not Found", text: "Not found." },
  app_not_declared: {
    status: 502,
    reason: "Bad Gateway",
    text: "This repository does not say how to start its app.",
  },
  app_port_refused: {
    status: 502,
    reason: "Bad Gateway",
    text: "The app's port is one OnCue uses in the sandbox, so it cannot be previewed.",
  },
  app_not_running: { status: 502, reason: "Bad Gateway", text: "The app isn't running." },
};

/** Fixed bytes for each refusal: nothing of the request is ever reflected. */
export function refusalPage(refusal: RelayRefusal): {
  readonly status: number;
  readonly reason: string;
  readonly body: string;
  readonly headers: OutgoingHttpHeaders;
} {
  const page = REFUSAL_PAGES[refusal];
  return {
    status: page.status,
    reason: page.reason,
    body: `<!doctype html><meta charset="utf-8"><title>Preview</title><p>${page.text}</p>`,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      ...(refusal === "app_not_running" ? { "retry-after": "2" } : {}),
    },
  };
}

/** `Name: value` lines for a raw response on an upgraded socket, multi-valued headers repeated. */
export function rawHeaderLines(headers: OutgoingHttpHeaders): string {
  let text = "";
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    for (const one of Array.isArray(value) ? value : [value]) {
      text += `${name}: ${String(one)}\r\n`;
    }
  }
  return text;
}
