// Which URLs the control plane will send a notification to. Both kinds come
// from outside: a webhook URL from the user, a push endpoint from the
// browser. Either would otherwise let a person aim the Worker's own requests
// at something they choose.

export type UrlCheck =
  | { readonly kind: "ok"; readonly url: URL }
  | {
      readonly kind: "refused";
      readonly reason:
        | "not_a_url"
        | "too_long"
        | "not_https"
        | "credentials"
        | "port"
        | "address"
        | "internal_name"
        | "own_host"
        | "push_service";
    };

export const MAX_URL_CHARS = 2048;

/** Names that never resolve to a public service. */
const INTERNAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".onion",
  ".test",
  ".invalid",
  ".example",
];

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The WHATWG parser rewrites every IPv4 spelling (`2130706433`, `0x7f.1`) to
 * dotted form and brackets IPv6, so these two tests see every literal.
 */
function isAddressLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[");
}

function parse(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/**
 * On a local stack a loopback listener over http is allowed, so the doubles
 * and a developer's listener can take deliveries; never on a hosted one.
 */
function localLoopback(url: URL, environment: string): boolean {
  return (
    environment === "local" &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    LOOPBACK_NAMES.has(url.hostname)
  );
}

function common(
  text: string,
  environment: string,
): UrlCheck | { readonly kind: "public"; readonly url: URL } {
  if (text.length > MAX_URL_CHARS) {
    return { kind: "refused", reason: "too_long" };
  }
  const url = parse(text);
  if (url === null) {
    return { kind: "refused", reason: "not_a_url" };
  }
  if (url.username !== "" || url.password !== "") {
    return { kind: "refused", reason: "credentials" };
  }
  if (localLoopback(url, environment)) {
    return { kind: "ok", url };
  }
  if (url.protocol !== "https:") {
    return { kind: "refused", reason: "not_https" };
  }
  if (url.port !== "") {
    return { kind: "refused", reason: "port" };
  }
  const hostname = url.hostname.toLowerCase();
  if (isAddressLiteral(hostname)) {
    return { kind: "refused", reason: "address" };
  }
  if (
    hostname === "localhost" ||
    !hostname.includes(".") ||
    INTERNAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return { kind: "refused", reason: "internal_name" };
  }
  return { kind: "public", url };
}

/**
 * A webhook target: https on the default port to a public name that is not
 * this deployment. A hosted Worker cannot reach a private address (the edge
 * refuses a name that resolves to one), so what is left to guard is a target
 * that trusts Cloudflare's own ranges, which gets only this fixed POST.
 */
export function checkWebhookUrl(text: string, environment: string, ownHost: string): UrlCheck {
  const checked = common(text, environment);
  if (checked.kind !== "public") {
    return checked;
  }
  if (checked.url.hostname.toLowerCase() === ownHost.toLowerCase()) {
    return { kind: "refused", reason: "own_host" };
  }
  return { kind: "ok", url: checked.url };
}

/** The browsers' push services: Chrome and most Chromium browsers, Firefox, Safari, Edge. */
const PUSH_SERVICE_HOSTS = ["fcm.googleapis.com"];
const PUSH_SERVICE_SUFFIXES = [
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];

/** A push endpoint must belong to a browser's push service; a local stack also allows the double. */
export function checkPushEndpoint(text: string, environment: string): UrlCheck {
  const checked = common(text, environment);
  if (checked.kind !== "public") {
    return checked;
  }
  const hostname = checked.url.hostname.toLowerCase();
  if (
    PUSH_SERVICE_HOSTS.includes(hostname) ||
    PUSH_SERVICE_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return { kind: "ok", url: checked.url };
  }
  return { kind: "refused", reason: "push_service" };
}
