/**
 * Every request the connections module makes to a vendor goes through here:
 * only to a host the provider's catalogue entry lists, never following a
 * redirect, abandoned after a timeout, and with the body read only up to a
 * limit. A vendor that answers with something else gets a typed failure, never
 * an exception carrying its text.
 */

import type { ProviderEntry } from "./catalogue";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The most read from a vendor for one answer. */
export const MAX_VENDOR_BYTES = 1024 * 1024;

/**
 * Where a provider's traffic goes. Real everywhere but a local stack, which
 * may point it at the Notion double; a hosted Worker never honours that, since
 * redirecting traffic would defeat the credential boundary.
 */
export interface VendorTarget {
  readonly provider: ProviderEntry;
  readonly issuer: string;
  readonly resource: string;
  readonly allowedHosts: readonly string[];
  /** Plain http is allowed only for the local double on loopback. */
  readonly allowHttp: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function resolveVendorTarget(
  provider: ProviderEntry,
  envName: string,
  doubleOrigin: string | undefined,
): VendorTarget {
  const real: VendorTarget = {
    provider,
    issuer: provider.issuer,
    resource: provider.resource,
    allowedHosts: provider.allowedHosts,
    allowHttp: false,
  };
  if (envName !== "local" || doubleOrigin === undefined || doubleOrigin.trim() === "") {
    return real;
  }
  let origin: URL;
  try {
    origin = new URL(doubleOrigin.trim());
  } catch {
    return real;
  }
  // The double must be on this machine; anything else falls back to the real vendor.
  if (!LOOPBACK.has(origin.hostname)) {
    return real;
  }
  return {
    provider,
    issuer: origin.origin,
    resource: `${origin.origin}/mcp`,
    allowedHosts: [origin.host],
    allowHttp: true,
  };
}

/** Whether a vendor address is one OnCue will send to: an allowed host, https unless local. */
export function isAllowedVendorUrl(target: VendorTarget, value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  const schemeOk = url.protocol === "https:" || (target.allowHttp && url.protocol === "http:");
  return schemeOk && target.allowedHosts.includes(url.host);
}

export type VendorAnswer =
  | {
      readonly kind: "answered";
      readonly status: number;
      readonly contentType: string;
      readonly headers: Headers;
      readonly body: string;
    }
  | { readonly kind: "too_large" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "timed_out" }
  | { readonly kind: "refused_host" };

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

export async function vendorRequest(
  fetchImpl: FetchLike,
  target: VendorTarget,
  url: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly timeoutMs: number;
    readonly maxBytes?: number;
  },
): Promise<VendorAnswer> {
  if (!isAllowedVendorUrl(target, url)) {
    return { kind: "refused_host" };
  }
  const signal = AbortSignal.timeout(init.timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: init.method,
      headers: { ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
      // A redirect could lead anywhere; the vendor's endpoints are fixed addresses.
      redirect: "manual",
      signal,
    });
  } catch {
    return signal.aborted ? { kind: "timed_out" } : { kind: "unreachable" };
  }
  let body: string | null;
  try {
    body = await readCapped(response, init.maxBytes ?? MAX_VENDOR_BYTES);
  } catch {
    return signal.aborted ? { kind: "timed_out" } : { kind: "unreachable" };
  }
  if (body === null) {
    return { kind: "too_large" };
  }
  return {
    kind: "answered",
    status: response.status,
    contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
    headers: response.headers,
    body,
  };
}

/** JSON or null; never throws. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
