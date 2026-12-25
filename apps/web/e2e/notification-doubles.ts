// Doubles for record 17's two outside parties, on loopback ports the OS
// picks. The push double stands in for a browser vendor's push service: it
// checks the VAPID signature with the deployment's public key and decrypts
// each message with a browser key pair it holds, using Node's own crypto, a
// second implementation beside the Worker's Web Crypto one. The webhook
// listener records each delivery for the test to verify. Nothing here
// reaches a real service.

import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

export interface ReceivedPush {
  readonly path: string;
  /** The decrypted body, verbatim. */
  readonly plaintext: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The VAPID token's claims, after its signature checked out. */
  readonly claims: { readonly aud: string; readonly exp: number; readonly sub: string };
}

export interface PushDouble {
  readonly origin: string;
  readonly endpoint: string;
  /** The browser keys a stubbed `PushManager` hands the app, base64url. */
  readonly p256dh: string;
  readonly auth: string;
  readonly received: ReceivedPush[];
  readonly refused: string[];
  close(): Promise<void>;
}

function body(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function headersOf(request: IncomingMessage): Record<string, string> {
  return Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [name, String(value)]),
  );
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

function closer(server: Server): () => Promise<void> {
  return () => new Promise((resolve) => server.close(() => resolve()));
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, info, length));
}

/** RFC 8291 from the browser's side. */
function decrypt(message: Buffer, ecdh: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = message.subarray(0, 16);
  const idLength = message[20] as number;
  const serverPublic = message.subarray(21, 21 + idLength);
  const cipher = message.subarray(21 + idLength);
  const shared = ecdh.computeSecret(serverPublic);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), serverPublic]);
  const ikm = hkdf(auth, shared, info, 32);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(cipher.subarray(cipher.length - 16));
  const record = Buffer.concat([
    decipher.update(cipher.subarray(0, cipher.length - 16)),
    decipher.final(),
  ]);
  if (record[record.length - 1] !== 2) {
    throw new Error("the last record does not end with the 0x02 delimiter");
  }
  return record.subarray(0, -1).toString("utf8");
}

/** Checks `vapid t=<jwt>, k=<key>` against the deployment's public JWK and answers its claims. */
function checkVapid(header: string, publicJwk: { x: string; y: string }, origin: string) {
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  if (match === null) {
    throw new Error("no VAPID authorization");
  }
  const [, head, claims, signature, k] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const expectedK = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(publicJwk.x, "base64url"),
    Buffer.from(publicJwk.y, "base64url"),
  ]).toString("base64url");
  if (k !== expectedK) {
    throw new Error("the VAPID key is not the deployment's");
  }
  const key = createPublicKey({ key: { kty: "EC", crv: "P-256", ...publicJwk }, format: "jwk" });
  const valid = verify(
    "sha256",
    Buffer.from(`${head}.${claims}`),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  if (!valid) {
    throw new Error("the VAPID signature does not verify");
  }
  const parsed = JSON.parse(
    Buffer.from(claims, "base64url").toString("utf8"),
  ) as ReceivedPush["claims"];
  if (
    parsed.aud !== origin ||
    parsed.exp * 1000 < Date.now() ||
    parsed.exp * 1000 > Date.now() + 24 * 3600_000
  ) {
    throw new Error(`unexpected VAPID claims ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

export async function startPushDouble(vapidPrivateJwk: string): Promise<PushDouble> {
  const { x, y } = JSON.parse(vapidPrivateJwk) as { x: string; y: string };
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const received: ReceivedPush[] = [];
  const refused: string[] = [];
  let origin = "";
  const server = createServer(async (request, response) => {
    const raw = await body(request);
    try {
      const headers = headersOf(request);
      if (headers["content-encoding"] !== "aes128gcm") {
        throw new Error("not aes128gcm");
      }
      const claims = checkVapid(headers.authorization ?? "", { x, y }, origin);
      received.push({
        path: request.url ?? "",
        plaintext: decrypt(raw, ecdh, auth),
        headers,
        claims,
      });
      response.writeHead(201).end();
    } catch (error) {
      refused.push(String(error));
      response.writeHead(400).end();
    }
  });
  const port = await listen(server);
  origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    endpoint: `${origin}/push/e2e-browser`,
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: auth.toString("base64url"),
    received,
    refused,
    close: closer(server),
  };
}

export interface ReceivedHook {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface WebhookListener {
  readonly url: string;
  readonly received: ReceivedHook[];
  close(): Promise<void>;
}

export async function startWebhookListener(): Promise<WebhookListener> {
  const received: ReceivedHook[] = [];
  const server = createServer(async (request, response) => {
    received.push({ headers: headersOf(request), body: (await body(request)).toString("utf8") });
    response.writeHead(204).end();
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/hook`, received, close: closer(server) };
}

/** Standard Webhooks verification, as a receiver would write it with Node alone. */
export function signatureVerifies(secret: string, delivery: ReceivedHook): boolean {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const id = delivery.headers["webhook-id"] ?? "";
  const timestamp = delivery.headers["webhook-timestamp"] ?? "";
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${delivery.body}`)
    .digest("base64");
  return (delivery.headers["webhook-signature"] ?? "")
    .split(" ")
    .some((signature) => signature === `v1,${expected}`);
}
