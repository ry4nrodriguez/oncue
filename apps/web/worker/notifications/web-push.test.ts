import { describe, expect, it } from "vitest";
import { decodeBase64Url, encodeBase64Url } from "../base64url";
import {
  buildPushRequest,
  cachedVapidKeys,
  encryptPayload,
  keyIdOf,
  loadVapidKeys,
  RECORD_SIZE,
  topicFor,
  VAPID_LIFETIME_SECONDS,
  type VapidKeys,
  validPushKeys,
  vapidAuthorization,
} from "./web-push";

function bytes(text: string): Uint8Array {
  const decoded = decodeBase64Url(text);
  if (decoded === null) {
    throw new Error(`not base64url: ${text}`);
  }
  return decoded;
}

/** RFC 8291 section 5, "Push Message Encryption Example". */
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  message:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

function jwkFor(publicPoint: Uint8Array, d: string): JsonWebKey {
  return {
    kty: "EC",
    crv: "P-256",
    d,
    x: encodeBase64Url(publicPoint.slice(1, 33)),
    y: encodeBase64Url(publicPoint.slice(33, 65)),
  };
}

async function rfcEphemeral(): Promise<CryptoKeyPair> {
  const point = bytes(RFC.asPublic);
  const params = { name: "ECDH", namedCurve: "P-256" };
  return {
    privateKey: await crypto.subtle.importKey("jwk", jwkFor(point, RFC.asPrivate), params, true, [
      "deriveBits",
    ]),
    publicKey: await crypto.subtle.importKey("raw", point, params, true, []),
  };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: string | Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const infoBytes = typeof info === "string" ? new TextEncoder().encode(info) : info;
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: infoBytes },
      key,
      length * 8,
    ),
  );
}

/** The browser's side of RFC 8291, written out separately so the round trip proves something. */
async function decrypt(
  message: Uint8Array,
  uaPrivate: CryptoKey,
  uaPublic: Uint8Array,
  auth: Uint8Array,
): Promise<string> {
  const salt = message.slice(0, 16);
  const idLength = message[20] as number;
  const asPublic = message.slice(21, 21 + idLength);
  const cipher = message.slice(21 + idLength);
  const asKey = await crypto.subtle.importKey(
    "raw",
    asPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      uaPrivate,
      256,
    ),
  );
  const info = new Uint8Array([
    ...new TextEncoder().encode("WebPush: info\0"),
    ...uaPublic,
    ...asPublic,
  ]);
  const ikm = await hkdf(auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16);
  const nonce = await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const record = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, cipher),
  );
  expect(record[record.length - 1]).toBe(2);
  return new TextDecoder().decode(record.slice(0, -1));
}

async function browserKeys(): Promise<{
  pair: CryptoKeyPair;
  publicPoint: Uint8Array;
  auth: Uint8Array;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicPoint = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  return { pair, publicPoint, auth: crypto.getRandomValues(new Uint8Array(16)) };
}

async function vapidSecret(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
}

async function vapidKeys(): Promise<VapidKeys> {
  const keys = await loadVapidKeys(await vapidSecret());
  if (keys === null) {
    throw new Error("a generated key loads");
  }
  return keys;
}

describe("encryptPayload", () => {
  it("reproduces RFC 8291's example byte for byte", async () => {
    const message = await encryptPayload(
      { p256dh: bytes(RFC.uaPublic), auth: bytes(RFC.authSecret) },
      new TextEncoder().encode(RFC.plaintext),
      { salt: bytes(RFC.salt), ephemeral: await rfcEphemeral() },
    );
    expect(encodeBase64Url(message)).toBe(RFC.message);
  });

  it("writes the salt, record size, and key id into the header", async () => {
    const browser = await browserKeys();
    const message = await encryptPayload(
      { p256dh: browser.publicPoint, auth: browser.auth },
      new TextEncoder().encode("{}"),
    );
    expect(new DataView(message.buffer).getUint32(16)).toBe(RECORD_SIZE);
    expect(message[20]).toBe(65);
    expect(message[21]).toBe(4);
  });

  it("round-trips through the browser's side with fresh keys and salt each time", async () => {
    const browser = await browserKeys();
    const target = { p256dh: browser.publicPoint, auth: browser.auth };
    const first = await encryptPayload(target, new TextEncoder().encode("hello"));
    const second = await encryptPayload(target, new TextEncoder().encode("hello"));
    expect(encodeBase64Url(first)).not.toBe(encodeBase64Url(second));
    expect(await decrypt(first, browser.pair.privateKey, browser.publicPoint, browser.auth)).toBe(
      "hello",
    );
    expect(await decrypt(second, browser.pair.privateKey, browser.publicPoint, browser.auth)).toBe(
      "hello",
    );
  });
});

describe("loadVapidKeys", () => {
  it("derives the public point and a stable key id from the private JWK", async () => {
    const secret = await vapidSecret();
    const keys = (await loadVapidKeys(secret)) as VapidKeys;
    const jwk = JSON.parse(secret) as { x: string; y: string };
    expect(keys.publicKey.length).toBe(65);
    expect(encodeBase64Url(keys.publicKey.slice(1, 33))).toBe(jwk.x);
    expect(encodeBase64Url(keys.publicKey.slice(33))).toBe(jwk.y);
    expect(keys.keyId).toBe(await keyIdOf(keys.publicKey));
    expect(keys.keyId).toHaveLength(16);
  });

  it.each([
    ["absent", undefined],
    ["blank", "  "],
    ["not JSON", "not json"],
    ["JSON but not an object", "42"],
    ["null", "null"],
    ["an RSA key", JSON.stringify({ kty: "RSA", crv: "P-256", d: "a", x: "b", y: "c" })],
    ["another curve", JSON.stringify({ kty: "EC", crv: "P-384", d: "a", x: "b", y: "c" })],
    ["a public key alone", JSON.stringify({ kty: "EC", crv: "P-256", x: "b", y: "c" })],
  ])("is null for a secret that is %s", async (_label, secret) => {
    expect(await loadVapidKeys(secret)).toBeNull();
  });

  it("is null when the coordinates are the wrong size or the key does not import", async () => {
    const jwk = JSON.parse(await vapidSecret()) as Record<string, string>;
    expect(await loadVapidKeys(JSON.stringify({ ...jwk, x: "AAAA" }))).toBeNull();
    expect(await loadVapidKeys(JSON.stringify({ ...jwk, x: "!!!" }))).toBeNull();
    expect(await loadVapidKeys(JSON.stringify({ ...jwk, y: "AAAA" }))).toBeNull();
    // Right sizes, but not a point on the curve with that private scalar.
    expect(
      await loadVapidKeys(JSON.stringify({ ...jwk, d: encodeBase64Url(new Uint8Array(32)) })),
    ).toBeNull();
  });

  it("caches one import per secret", async () => {
    const secret = await vapidSecret();
    const first = cachedVapidKeys(secret);
    expect(cachedVapidKeys(secret)).toBe(first);
    expect(await first).not.toBeNull();
  });
});

describe("vapidAuthorization", () => {
  it("signs an ES256 token for the push service's origin that the public key verifies", async () => {
    const keys = await vapidKeys();
    const header = await vapidAuthorization(
      keys,
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://oncue.example.com",
      1_000,
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head, body, signature, k] = match as unknown as [
      string,
      string,
      string,
      string,
      string,
    ];
    expect(JSON.parse(new TextDecoder().decode(bytes(head)))).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(new TextDecoder().decode(bytes(body)))).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_000 + VAPID_LIFETIME_SECONDS,
      sub: "https://oncue.example.com",
    });
    expect(k).toBe(encodeBase64Url(keys.publicKey));
    const verifier = await crypto.subtle.importKey(
      "raw",
      keys.publicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        verifier,
        bytes(signature),
        new TextEncoder().encode(`${head}.${body}`),
      ),
    ).toBe(true);
    expect(VAPID_LIFETIME_SECONDS).toBeLessThanOrEqual(24 * 60 * 60);
  });
});

describe("validPushKeys", () => {
  it("takes a P-256 point and a 16-byte secret", async () => {
    const browser = await browserKeys();
    expect(await validPushKeys(browser.publicPoint, browser.auth)).toBe(true);
  });

  it("refuses the wrong sizes, a compressed point, and a point off the curve", async () => {
    const browser = await browserKeys();
    expect(await validPushKeys(browser.publicPoint, new Uint8Array(15))).toBe(false);
    expect(await validPushKeys(browser.publicPoint.slice(0, 64), browser.auth)).toBe(false);
    const compressed = browser.publicPoint.slice();
    compressed[0] = 2;
    expect(await validPushKeys(compressed, browser.auth)).toBe(false);
    const offCurve = new Uint8Array(65);
    offCurve[0] = 4;
    offCurve[64] = 1;
    expect(await validPushKeys(offCurve, browser.auth)).toBe(false);
  });
});

describe("buildPushRequest", () => {
  it("names the encoding, lifetime, urgency, topic, and authorization", async () => {
    const keys = await vapidKeys();
    const browser = await browserKeys();
    const topic = await topicFor("ses_1");
    const request = await buildPushRequest(
      keys,
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/abc",
        p256dh: browser.publicPoint,
        auth: browser.auth,
      },
      '{"title":"t"}',
      { ttlSeconds: 60, urgency: "high", topic },
      "mailto:webpush@localhost",
      5,
    );
    expect(request.url).toBe("https://fcm.googleapis.com/fcm/send/abc");
    expect(request.init.method).toBe("POST");
    expect(request.init.headers).toMatchObject({
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "60",
      Urgency: "high",
      Topic: topic,
    });
    expect(request.init.headers.Authorization).toMatch(/^vapid t=/);
    expect(
      await decrypt(
        request.init.body as Uint8Array,
        browser.pair.privateKey,
        browser.publicPoint,
        browser.auth,
      ),
    ).toBe('{"title":"t"}');
  });

  it("gives each session a stable topic of at most 32 URL-safe characters", async () => {
    const topic = await topicFor("ses_1");
    expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(await topicFor("ses_1")).toBe(topic);
    expect(await topicFor("ses_2")).not.toBe(topic);
  });
});
