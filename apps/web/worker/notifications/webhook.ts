// The workspace webhook's signature, in the Standard Webhooks scheme
// (standardwebhooks.com), so a receiver can check it with an existing
// library: `webhook-signature: v1,<base64 HMAC-SHA256 of "id.timestamp.body">`
// keyed with the bytes after `whsec_`.

const PREFIX = "whsec_";
const SECRET_BYTES = 24;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** A fresh signing secret, shown to the user once. */
export function newWebhookSecret(): string {
  return `${PREFIX}${toBase64(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))}`;
}

/** The key bytes, or null for anything that is not a `whsec_` secret. */
export function secretKeyBytes(secret: string): Uint8Array | null {
  if (!secret.startsWith(PREFIX)) {
    return null;
  }
  const bytes = fromBase64(secret.slice(PREFIX.length));
  return bytes === null || bytes.length === 0 ? null : bytes;
}

export async function signWebhook(
  key: Uint8Array,
  id: string,
  timestampSeconds: number,
  body: string,
): Promise<string> {
  const hmac = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    hmac,
    new TextEncoder().encode(`${id}.${timestampSeconds}.${body}`) as BufferSource,
  );
  return `v1,${toBase64(new Uint8Array(signature))}`;
}

/** The headers a delivery carries beside its JSON body. */
export async function webhookHeaders(
  key: Uint8Array,
  id: string,
  timestampSeconds: number,
  body: string,
): Promise<Record<string, string>> {
  return {
    "Content-Type": "application/json",
    "User-Agent": "OnCue-Webhook/1",
    "webhook-id": id,
    "webhook-timestamp": String(timestampSeconds),
    "webhook-signature": await signWebhook(key, id, timestampSeconds, body),
  };
}
