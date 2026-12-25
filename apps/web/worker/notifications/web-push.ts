// Web Push from a Worker with Web Crypto alone: a VAPID signature (RFC 8292)
// and `aes128gcm` payload encryption (RFC 8291, over RFC 8188). Written here
// rather than taken from a package because the common one is built on Node's
// `crypto` and `https`, and this code holds the deployment's private key.

import { decodeBase64Url, encodeBase64Url } from "../base64url";
import { safeJsonParse } from "../json";

/** The deployment's VAPID key pair, from `ONCUE_VAPID_PRIVATE_KEY` (a P-256 private JWK). */
export interface VapidKeys {
  readonly privateKey: CryptoKey;
  /** The uncompressed public point, 65 bytes, as browsers take `applicationServerKey`. */
  readonly publicKey: Uint8Array;
  /** A short fingerprint of the public key, stored with each subscription made under it. */
  readonly keyId: string;
}

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

function isJwkText(
  value: unknown,
): value is { kty: string; crv: string; d: string; x: string; y: string } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const jwk = value as Record<string, unknown>;
  return (
    jwk.kty === "EC" &&
    jwk.crv === "P-256" &&
    typeof jwk.d === "string" &&
    typeof jwk.x === "string" &&
    typeof jwk.y === "string"
  );
}

/** The key pair, or null when the secret is absent or not a P-256 private JWK; push is then off. */
export async function loadVapidKeys(secret: string | undefined): Promise<VapidKeys | null> {
  if (secret === undefined || secret.trim().length === 0) {
    return null;
  }
  const parsed = safeJsonParse(secret);
  if (!parsed.ok || !isJwkText(parsed.value)) {
    return null;
  }
  const { d, x, y } = parsed.value;
  const xBytes = decodeBase64Url(x);
  const yBytes = decodeBase64Url(y);
  if (xBytes?.length !== 32 || yBytes?.length !== 32) {
    return null;
  }
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", d, x, y, ext: true },
      P256,
      false,
      ["sign"],
    );
  } catch {
    return null;
  }
  const publicKey = new Uint8Array(65);
  publicKey[0] = 4;
  publicKey.set(xBytes, 1);
  publicKey.set(yBytes, 33);
  return { privateKey, publicKey, keyId: await keyIdOf(publicKey) };
}

export async function keyIdOf(publicKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey as BufferSource));
  return encodeBase64Url(digest).slice(0, 16);
}

const cache = new Map<string | undefined, Promise<VapidKeys | null>>();

/** Imported once per distinct secret, as the credential keyring is. */
export function cachedVapidKeys(secret: string | undefined): Promise<VapidKeys | null> {
  const cached = cache.get(secret);
  if (cached !== undefined) {
    return cached;
  }
  const loaded = loadVapidKeys(secret);
  cache.set(secret, loaded);
  return loaded;
}

const encoder = new TextEncoder();

function encodeJson(value: unknown): string {
  return encodeBase64Url(encoder.encode(JSON.stringify(value)));
}

/** Push services refuse an `exp` more than 24 hours out; 12 leaves room for clock skew. */
export const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

/** `Authorization: vapid t=<jwt>, k=<public key>`, for one push service origin. */
export async function vapidAuthorization(
  keys: VapidKeys,
  endpoint: string,
  subject: string,
  nowSeconds: number,
): Promise<string> {
  const header = encodeJson({ typ: "JWT", alg: "ES256" });
  const claims = encodeJson({
    aud: new URL(endpoint).origin,
    exp: nowSeconds + VAPID_LIFETIME_SECONDS,
    sub: subject,
  });
  const signingInput = `${header}.${claims}`;
  // Web Crypto's ECDSA signature is already r || s, which is JOSE's ES256 form.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keys.privateKey,
      encoder.encode(signingInput) as BufferSource,
    ),
  );
  return `vapid t=${signingInput}.${encodeBase64Url(signature)}, k=${encodeBase64Url(keys.publicKey)}`;
}

/** What a browser's `PushSubscription` gives the server: its endpoint and two keys. */
export interface PushTarget {
  readonly endpoint: string;
  /** The browser's P-256 public point, 65 bytes. */
  readonly p256dh: Uint8Array;
  /** The browser's 16-byte authentication secret. */
  readonly auth: Uint8Array;
}

/** Whether `p256dh` and `auth` have the sizes RFC 8291 requires and the point is on the curve. */
export async function validPushKeys(p256dh: Uint8Array, auth: Uint8Array): Promise<boolean> {
  if (auth.length !== 16 || p256dh.length !== 65 || p256dh[0] !== 4) {
    return false;
  }
  try {
    await crypto.subtle.importKey(
      "raw",
      p256dh as BufferSource,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    return true;
  } catch {
    return false;
  }
}

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  bytes: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: salt as BufferSource,
        info: info as BufferSource,
      },
      key,
      bytes * 8,
    ),
  );
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The record size written into the header. One record always holds a notification. */
export const RECORD_SIZE = 4096;

/** Tests pass the RFC's fixed key and salt; every real send makes fresh ones. */
export interface EncryptionInputs {
  readonly salt?: Uint8Array;
  readonly ephemeral?: CryptoKeyPair;
}

/**
 * RFC 8291 section 3: an ephemeral ECDH share with the browser's key, keyed
 * by its auth secret, then RFC 8188's `aes128gcm` with one record ending in
 * the 0x02 delimiter. The header carries the salt, the record size, and the
 * ephemeral public key as the key id.
 */
export async function encryptPayload(
  target: Pick<PushTarget, "p256dh" | "auth">,
  plaintext: Uint8Array,
  inputs: EncryptionInputs = {},
): Promise<Uint8Array> {
  const salt = inputs.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const ephemeral =
    inputs.ephemeral ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair);
  const browserKey = await crypto.subtle.importKey(
    "raw",
    target.p256dh as BufferSource,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const serverPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer,
  );
  // The runtime reads `public`, as Web Crypto names it; the generated types
  // spell the member `$public` because `public` is a reserved word there.
  const ecdh = { name: "ECDH", public: browserKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, ephemeral.privateKey, 256));
  const keyInfo = concat(encoder.encode("WebPush: info\0"), target.p256dh, serverPublic);
  const ikm = await hkdf(target.auth, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, [
    "encrypt",
  ]);
  const record = concat(plaintext, new Uint8Array([2]));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource },
      aesKey,
      record as BufferSource,
    ),
  );
  const header = new Uint8Array(16 + 4 + 1 + serverPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = serverPublic.length;
  header.set(serverPublic, 21);
  return concat(header, cipher);
}

/** How long a push service keeps an undelivered message, and how urgently it delivers it. */
export interface PushOptions {
  readonly ttlSeconds: number;
  readonly urgency: "high" | "normal";
  /** Replaces an undelivered message with the same topic: one per session. */
  readonly topic: string;
}

/** The request a push service takes: everything but the network call. */
export async function buildPushRequest(
  keys: VapidKeys,
  target: PushTarget,
  payload: string,
  options: PushOptions,
  subject: string,
  nowSeconds: number,
  inputs: EncryptionInputs = {},
): Promise<{
  readonly url: string;
  readonly init: RequestInit & { headers: Record<string, string> };
}> {
  const body = await encryptPayload(target, encoder.encode(payload), inputs);
  return {
    url: target.endpoint,
    init: {
      method: "POST",
      headers: {
        Authorization: await vapidAuthorization(keys, target.endpoint, subject, nowSeconds),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(options.ttlSeconds),
        Urgency: options.urgency,
        Topic: options.topic,
      },
      body: body as BodyInit,
    },
  };
}

/** A push `Topic` is at most 32 URL-safe base64 characters; a session's is its id's digest. */
export async function topicFor(sessionId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(sessionId) as BufferSource),
  );
  return encodeBase64Url(digest).slice(0, 32);
}
