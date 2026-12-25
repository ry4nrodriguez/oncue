/**
 * The one change the preview relay makes to a body (record 09, "Previews"):
 * an HTML page loaded in OnCue's panel gets a single script tag for the
 * annotation picker, which the relay serves itself. Everything else, and any
 * page the relay cannot read safely within its bounds, passes through as the
 * app sent it. Pure functions here; `preview-relay.ts` moves the bytes.
 */

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import type { PreviewMode } from "@oncue/protocol";

/** Where the relay serves the picker; under the reserved prefix, so never forwarded. */
export const ANNOTATE_PATH = "/__oncue/annotate.js";
/** The bundled picker names its parent with this token; the relay writes the real origin in. */
export const PARENT_ORIGIN_TOKEN = "__ONCUE_PARENT_ORIGIN__";
/** What is appended to a page. After the document, so a `<meta>` policy earlier in it still applies. */
export const ANNOTATE_TAG = `<script src="${ANNOTATE_PATH}" async></script>`;

export const INJECT_LIMITS = {
  /** A page larger than this, before or after decompression, passes through untouched. */
  maxBytes: 2 * 1024 * 1024,
  /** A page still arriving after this long passes through untouched, so a streamed page is not held. */
  maxWaitMs: 5_000,
} as const;

export type BodyEncoding = "identity" | "gzip" | "deflate" | "br";

function single(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Whether a request is a page load in the panel: a GET whose
 * `Sec-Fetch-Dest` says a document or a frame is being loaded. The browser
 * sets that header and page script cannot. A tab has no OnCue page to talk
 * to, so it never gets the picker.
 */
export function isPanelNavigation(
  method: string | undefined,
  headers: IncomingHttpHeaders,
  mode: PreviewMode,
): boolean {
  const dest = single(headers["sec-fetch-dest"]);
  return mode === "frame" && method === "GET" && (dest === "document" || dest === "iframe");
}

/** Statuses that carry no body, or only part of one. */
const NO_WHOLE_BODY = new Set([204, 205, 206, 304]);

/**
 * How to read an answer's body to add the tag, or null to pass it through:
 * only `text/html` in an ASCII-compatible charset, a whole body, a declared
 * length within the bound, and no encoding or one Node can undo.
 */
export function injectableEncoding(
  status: number,
  headers: IncomingHttpHeaders,
): BodyEncoding | null {
  if (status < 200 || NO_WHOLE_BODY.has(status)) {
    return null;
  }
  const type = single(headers["content-type"]);
  if (type === undefined) {
    return null;
  }
  const [media, ...params] = type.split(";");
  if (media?.trim().toLowerCase() !== "text/html") {
    return null;
  }
  if (params.some((param) => /^\s*charset\s*=\s*"?utf-(16|32)/i.test(param))) {
    return null;
  }
  const length = single(headers["content-length"]);
  if (length !== undefined && !(Number(length) <= INJECT_LIMITS.maxBytes)) {
    return null;
  }
  const encoding = (single(headers["content-encoding"]) ?? "identity").trim().toLowerCase();
  switch (encoding) {
    case "":
    case "identity":
      return "identity";
    case "gzip":
    case "x-gzip":
      return "gzip";
    case "deflate":
      return "deflate";
    case "br":
      return "br";
    default:
      return null;
  }
}

/** The page with the tag after it, or null when it does not read as an ASCII-compatible page. */
export function withAnnotateTag(body: Buffer): Buffer | null {
  // A UTF-16 page with no charset parameter says so with its byte order mark.
  if (
    body.length >= 2 &&
    ((body[0] === 0xff && body[1] === 0xfe) || (body[0] === 0xfe && body[1] === 0xff))
  ) {
    return null;
  }
  return Buffer.concat([body, Buffer.from(`\n${ANNOTATE_TAG}\n`, "utf8")]);
}

/**
 * The answer's headers for the changed body: decoded, so no encoding; its
 * new length; a strong validator made weak, since the bytes are no longer the
 * app's; and no digest of the old bytes.
 */
export function injectedHeaders(headers: OutgoingHttpHeaders, length: number): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = { ...headers };
  delete out["content-encoding"];
  delete out["content-md5"];
  delete out.digest;
  delete out["repr-digest"];
  delete out["content-digest"];
  out["content-length"] = String(length);
  const etag = out.etag;
  if (typeof etag === "string" && !etag.startsWith("W/")) {
    out.etag = `W/${etag}`;
  }
  return out;
}

const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;

/**
 * The picker with OnCue's origin written in, or null when the origin is not
 * a plain origin or the bundle does not name its parent exactly once.
 */
export function annotateScriptFor(bundle: string, parentOrigin: string): string | null {
  if (!ORIGIN.test(parentOrigin)) {
    return null;
  }
  const parts = bundle.split(PARENT_ORIGIN_TOKEN);
  return parts.length === 2 ? parts.join(parentOrigin) : null;
}

/** The headers the picker is served with. */
export function annotateScriptHeaders(body: string): OutgoingHttpHeaders {
  return {
    "content-type": "text/javascript; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
  };
}
