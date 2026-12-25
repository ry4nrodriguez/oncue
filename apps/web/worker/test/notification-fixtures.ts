// Shared by the notification tests: workspaces, a keyring, browser keys, and
// a fetch that records what would have been sent. No test here reaches a
// real push service or webhook; every send goes to `recordingFetch`.

import { env } from "cloudflare:test";
import { decodeBase64Url, encodeBase64Url } from "../base64url";
import { deriveKeyring, type Keyring } from "../broker/envelope";
import { loadVapidKeys, type VapidKeys } from "../notifications/web-push";

export const NOW = "2026-11-21T00:00:00.000Z";

export async function seedWorkspace(workspaceId: string): Promise<void> {
  const userId = `usr_${workspaceId}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(userId, NOW, NOW),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(workspaceId, userId, NOW, NOW),
  ]);
}

export async function testKeyring(): Promise<Keyring<"credential">> {
  const result = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "credential");
  if (result.kind !== "ok") {
    throw new Error("the test runner always configures a keyring");
  }
  return result.keyring;
}

export async function testVapid(): Promise<VapidKeys> {
  const keys = await loadVapidKeys(env.ONCUE_VAPID_PRIVATE_KEY);
  if (keys === null) {
    throw new Error("the test runner always configures a VAPID key");
  }
  return keys;
}

export interface BrowserKeys {
  readonly pair: CryptoKeyPair;
  readonly p256dh: string;
  readonly auth: string;
}

export async function browserKeys(): Promise<BrowserKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const point = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  return {
    pair,
    p256dh: encodeBase64Url(point),
    auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

export interface SentRequest {
  readonly url: string;
  readonly init: RequestInit;
}

/** Answers each request with the next status (the last one repeats), and records it. */
export function recordingFetch(statuses: ReadonlyArray<number | "throw"> = [201]): {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly sent: SentRequest[];
  answerFor(url: string, statuses: ReadonlyArray<number | "throw">): void;
} {
  const sent: SentRequest[] = [];
  const perUrl = new Map<string, Array<number | "throw">>();
  let index = 0;
  return {
    sent,
    answerFor(url, answers) {
      perUrl.set(url, [...answers]);
    },
    async fetch(url, init) {
      sent.push({ url, init });
      const own = perUrl.get(url);
      const status =
        own !== undefined && own.length > 0
          ? own.length > 1
            ? (own.shift() as number | "throw")
            : (own[0] as number | "throw")
          : (statuses[Math.min(index++, statuses.length - 1)] as number | "throw");
      if (status === "throw") {
        throw new TypeError("network down");
      }
      return new Response(status === 204 ? null : "ignored body", {
        status,
        headers: status === 429 ? { "Retry-After": "7" } : {},
      });
    },
  };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
      key,
      length * 8,
    ),
  );
}

/** The browser's side of RFC 8291, for tests that read what a push carried. */
export async function decryptPush(body: Uint8Array, browser: BrowserKeys): Promise<string> {
  const encoder = new TextEncoder();
  const uaPublic = decodeBase64Url(browser.p256dh) as Uint8Array;
  const auth = decodeBase64Url(browser.auth) as Uint8Array;
  const salt = body.slice(0, 16);
  const idLength = body[20] as number;
  const asPublic = body.slice(21, 21 + idLength);
  const asKey = await crypto.subtle.importKey(
    "raw",
    asPublic as BufferSource,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      browser.pair.privateKey,
      256,
    ),
  );
  const info = new Uint8Array([...encoder.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, [
    "decrypt",
  ]);
  const record = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce as BufferSource },
      key,
      body.slice(21 + idLength) as BufferSource,
    ),
  );
  return new TextDecoder().decode(record.slice(0, -1));
}
