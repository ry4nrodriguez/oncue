/**
 * Fresh ids for the commands and sessions the phone starts. An id is an
 * idempotency key, not a secret: the object answers a repeated id with its
 * first answer, and the Worker authorizes every command by the socket's
 * verified user. The platform's `crypto.randomUUID` is used when the engine
 * has it; otherwise a random UUID-shaped id from `crypto.getRandomValues`,
 * or failing that from `Math.random` and the clock, which is unique enough
 * within one person's sessions.
 */
import type { IdGenerator } from "@oncue/client";

type CryptoLike = {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (bytes: Uint8Array) => Uint8Array;
};

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20, 32)}`;
}

let counter = 0;

export function createIds(crypto: CryptoLike | undefined): IdGenerator {
  return () => {
    if (crypto?.randomUUID !== undefined) {
      return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    if (crypto?.getRandomValues !== undefined) {
      crypto.getRandomValues(bytes);
    } else {
      counter = (counter + 1) % 0x10000;
      const now = Date.now();
      for (let index = 0; index < 16; index += 1) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
      bytes[0] = (now / 2 ** 40) & 0xff;
      bytes[1] = (now / 2 ** 32) & 0xff;
      bytes[2] = (now >>> 24) & 0xff;
      bytes[3] = (now >>> 16) & 0xff;
      bytes[4] = (counter >>> 8) & 0xff;
      bytes[5] = counter & 0xff;
    }
    // Version 4 and the RFC 4122 variant, so the id reads as an ordinary UUID.
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    return hex(bytes);
  };
}

/** The phone's ids, from whatever `crypto` the engine provides. */
export const phoneIds: IdGenerator = createIds(
  (globalThis as { readonly crypto?: CryptoLike }).crypto,
);
