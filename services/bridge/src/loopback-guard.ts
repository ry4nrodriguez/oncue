/**
 * Who may call the bridge's loopback HTTP listeners: the harness's own HTTP
 * client, never a web page. Any browser in the sandbox (the agent's, or one a
 * repository's tests start) can send requests to 127.0.0.1, so loopback alone
 * says nothing about the caller.
 *
 * A page cannot remove the `Origin` and `Sec-Fetch-Site` headers a browser
 * adds, and it cannot send `application/json` to another origin without a
 * preflight, which these listeners never answer. The `Host` check stops a
 * page whose own name was made to resolve to 127.0.0.1. The harnesses' real
 * clients send none of these headers (checked against each pinned harness);
 * Node's own `fetch` adds `sec-fetch-mode: cors` and nothing else, so that one
 * value is accepted alone.
 */

export type LoopbackRefusal = "origin" | "fetch_metadata" | "host" | "content_type";

export interface LoopbackRequest {
  readonly method: string;
  /** Lower-cased names; a repeated header's first value. */
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** The only `Sec-Fetch-Mode` a harness's client sends: Node's `fetch` always adds it. */
const NODE_FETCH_MODE = "cors";

/** Headers a browser adds to every request it sends for a page and a harness's client never does. */
const BROWSER_ONLY_HEADERS = ["origin", "sec-fetch-site", "sec-fetch-dest", "sec-fetch-user"];

/** Why a request is not the harness's own, or null when it may be. `port` is the listener's own. */
export function loopbackRefusal(request: LoopbackRequest, port: number): LoopbackRefusal | null {
  const { headers } = request;
  if (headers.origin !== undefined) {
    return "origin";
  }
  for (const name of BROWSER_ONLY_HEADERS) {
    if (headers[name] !== undefined) {
      return "fetch_metadata";
    }
  }
  const mode = headers["sec-fetch-mode"];
  if (mode !== undefined && mode !== NODE_FETCH_MODE) {
    return "fetch_metadata";
  }
  if (headers.host !== `127.0.0.1:${port}`) {
    return "host";
  }
  if (request.method === "POST" && !isJson(headers["content-type"])) {
    return "content_type";
  }
  return null;
}

function isJson(contentType: string | undefined): boolean {
  if (contentType === undefined) {
    return false;
  }
  const media = contentType.split(";", 1)[0] as string;
  return media.trim().toLowerCase() === "application/json";
}

/** The first value of each header of a Node request, as `loopbackRefusal` reads them. */
export function firstHeaderValues(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") {
      out[name.toLowerCase()] = first;
    }
  }
  return out;
}
