/**
 * The OAuth side of a connection, written in OnCue rather than taken from a
 * library, because the two-step finish and the single refresher fit no
 * library's flow. Discovery checks that the vendor's metadata names exactly
 * the issuer in OnCue's catalogue and keeps every endpoint on the catalogue's
 * hosts. Every request carries the MCP `resource` (RFC 8707). No function here
 * returns or logs a vendor's error text.
 */

import { asRecord } from "./args";
import { type FetchLike, parseJson, type VendorTarget, vendorRequest } from "./http";

/** How long a token request may take. A refresh is abandoned after this too. */
export const TOKEN_TIMEOUT_MS = 15_000;

export interface VendorMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | null;
  readonly revocationEndpoint: string | null;
  readonly clientDocumentsSupported: boolean;
  /** RFC 9207: the vendor sends `iss` on its answer, so a missing one is refused. */
  readonly issOnAnswer: boolean;
}

export type DiscoverOutcome =
  | { readonly kind: "ok"; readonly metadata: VendorMetadata }
  | { readonly kind: "unreachable" }
  /** The vendor's metadata disagreed with the catalogue: issuer, a host, or PKCE. */
  | { readonly kind: "mismatch" };

function optionalEndpoint(target: VendorTarget, value: unknown): string | null | "bad" {
  if (value === undefined || value === null) {
    return null;
  }
  return isEndpoint(target, value) ? value : "bad";
}

function isEndpoint(target: VendorTarget, value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    const schemeOk = url.protocol === "https:" || (target.allowHttp && url.protocol === "http:");
    return schemeOk && target.allowedHosts.includes(url.host) && url.username === "";
  } catch {
    return false;
  }
}

export async function discover(
  fetchImpl: FetchLike,
  target: VendorTarget,
): Promise<DiscoverOutcome> {
  const answer = await vendorRequest(
    fetchImpl,
    target,
    `${target.issuer}/.well-known/oauth-authorization-server`,
    {
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
    },
  );
  if (answer.kind !== "answered" || answer.status !== 200) {
    return { kind: "unreachable" };
  }
  const raw = asRecord(parseJson(answer.body));
  if (raw === null) {
    return { kind: "unreachable" };
  }
  if (raw.issuer !== target.issuer) {
    return { kind: "mismatch" };
  }
  if (!isEndpoint(target, raw.authorization_endpoint) || !isEndpoint(target, raw.token_endpoint)) {
    return { kind: "mismatch" };
  }
  const registration = optionalEndpoint(target, raw.registration_endpoint);
  const revocation = optionalEndpoint(target, raw.revocation_endpoint);
  if (registration === "bad" || revocation === "bad") {
    return { kind: "mismatch" };
  }
  const methods = raw.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes("S256")) {
    return { kind: "mismatch" };
  }
  return {
    kind: "ok",
    metadata: {
      issuer: target.issuer,
      authorizationEndpoint: raw.authorization_endpoint,
      tokenEndpoint: raw.token_endpoint,
      registrationEndpoint: registration,
      revocationEndpoint: revocation,
      clientDocumentsSupported: raw.client_id_metadata_document_supported === true,
      issOnAnswer: raw.authorization_response_iss_parameter_supported === true,
    },
  };
}

export type RegisterOutcome =
  | { readonly kind: "registered"; readonly clientId: string }
  | { readonly kind: "refused" }
  | { readonly kind: "unreachable" };

/**
 * Self-registration (RFC 7591), for a deployment the vendor cannot fetch a
 * client document from. A loopback callback registers as a native
 * application, as the MCP specification asks.
 */
export async function registerClient(
  fetchImpl: FetchLike,
  target: VendorTarget,
  metadata: VendorMetadata,
  redirectUri: string,
): Promise<RegisterOutcome> {
  if (metadata.registrationEndpoint === null) {
    return { kind: "refused" };
  }
  const loopback = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(redirectUri);
  const answer = await vendorRequest(fetchImpl, target, metadata.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "OnCue",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: loopback ? "native" : "web",
    }),
    timeoutMs: 10_000,
    maxBytes: 64 * 1024,
  });
  if (answer.kind !== "answered") {
    return { kind: "unreachable" };
  }
  if (answer.status !== 200 && answer.status !== 201) {
    return answer.status >= 500 ? { kind: "unreachable" } : { kind: "refused" };
  }
  const raw = asRecord(parseJson(answer.body));
  if (raw === null || typeof raw.client_id !== "string" || raw.client_id === "") {
    return { kind: "unreachable" };
  }
  // OnCue registers as a public client, so a secret the vendor sends anyway is not kept.
  return { kind: "registered", clientId: raw.client_id };
}

export function authorizeUrl(
  metadata: VendorMetadata,
  input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly challenge: string;
    readonly state: string;
    readonly resource: string;
  },
): string {
  const url = new URL(metadata.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  url.searchParams.set("resource", input.resource);
  return url.toString();
}

/** What a token answer says about the account. Only the first exchange is expected to carry it. */
export interface OutsideAccount {
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly userId: string | null;
}

export interface TokenSet {
  readonly accessToken: string;
  /** Absent when the vendor kept the old one, which a rotating vendor never does. */
  readonly refreshToken: string | null;
  /** Seconds; null when the vendor did not say. */
  readonly expiresIn: number | null;
  readonly account: OutsideAccount;
}

export type TokenOutcome =
  | { readonly kind: "ok"; readonly tokens: TokenSet }
  /** The grant or code is dead: final, never retried. */
  | { readonly kind: "invalid_grant" }
  /** The vendor refused this client. */
  | { readonly kind: "invalid_client" }
  /** No usable answer: network, a 5xx, a timeout, or a malformed body. The grant may still be good. */
  | { readonly kind: "unavailable" };

const ACCOUNT_FIELD_MAX = 200;

function accountField(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  // Shown in Settings, so control and formatting characters are removed and it is cut short.
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, "").trim();
  return cleaned === "" ? null : cleaned.slice(0, ACCOUNT_FIELD_MAX);
}

function readAccount(raw: Record<string, unknown>): OutsideAccount {
  const owner = asRecord(raw.owner);
  const ownerUser = owner === null ? null : asRecord(owner.user);
  return {
    workspaceId: accountField(raw.workspace_id),
    workspaceName: accountField(raw.workspace_name),
    userId: accountField(raw.user_id) ?? (ownerUser === null ? null : accountField(ownerUser.id)),
  };
}

async function tokenRequest(
  fetchImpl: FetchLike,
  target: VendorTarget,
  metadata: VendorMetadata,
  form: Readonly<Record<string, string>>,
): Promise<TokenOutcome> {
  const answer = await vendorRequest(fetchImpl, target, metadata.tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(form).toString(),
    timeoutMs: TOKEN_TIMEOUT_MS,
    maxBytes: 64 * 1024,
  });
  if (answer.kind !== "answered") {
    return { kind: "unavailable" };
  }
  const raw = asRecord(parseJson(answer.body));
  if (answer.status >= 400 && answer.status < 500) {
    if (raw?.error === "invalid_grant") {
      return { kind: "invalid_grant" };
    }
    if (raw?.error === "invalid_client" || raw?.error === "unauthorized_client") {
      return { kind: "invalid_client" };
    }
    return { kind: "unavailable" };
  }
  if (answer.status !== 200 || raw === null) {
    return { kind: "unavailable" };
  }
  if (typeof raw.access_token !== "string" || raw.access_token === "") {
    return { kind: "unavailable" };
  }
  const expiresIn =
    typeof raw.expires_in === "number" && Number.isFinite(raw.expires_in) && raw.expires_in > 0
      ? Math.floor(raw.expires_in)
      : null;
  return {
    kind: "ok",
    tokens: {
      accessToken: raw.access_token,
      refreshToken:
        typeof raw.refresh_token === "string" && raw.refresh_token !== ""
          ? raw.refresh_token
          : null,
      expiresIn,
      account: readAccount(raw),
    },
  };
}

export function exchangeCode(
  fetchImpl: FetchLike,
  target: VendorTarget,
  metadata: VendorMetadata,
  input: {
    readonly code: string;
    readonly verifier: string;
    readonly redirectUri: string;
    readonly clientId: string;
  },
): Promise<TokenOutcome> {
  return tokenRequest(fetchImpl, target, metadata, {
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirectUri,
    resource: target.resource,
    client_id: input.clientId,
  });
}

export function refreshGrant(
  fetchImpl: FetchLike,
  target: VendorTarget,
  metadata: VendorMetadata,
  input: {
    readonly refreshToken: string;
    readonly clientId: string;
  },
): Promise<TokenOutcome> {
  return tokenRequest(fetchImpl, target, metadata, {
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    resource: target.resource,
    client_id: input.clientId,
  });
}

/**
 * RFC 7009. True when the vendor confirmed it; false when it could not be
 * asked or answered otherwise, in which case access may remain on its side.
 */
export async function revokeToken(
  fetchImpl: FetchLike,
  target: VendorTarget,
  metadata: VendorMetadata,
  input: {
    readonly token: string;
    readonly hint: "refresh_token" | "access_token";
    readonly clientId: string;
  },
): Promise<boolean> {
  if (metadata.revocationEndpoint === null) {
    return false;
  }
  const answer = await vendorRequest(fetchImpl, target, metadata.revocationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: input.token,
      token_type_hint: input.hint,
      client_id: input.clientId,
    }).toString(),
    timeoutMs: 10_000,
    maxBytes: 16 * 1024,
  });
  return answer.kind === "answered" && answer.status === 200;
}
