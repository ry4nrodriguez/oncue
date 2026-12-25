import { describe, expect, it } from "vitest";
import { newWebhookSecret, secretKeyBytes, signWebhook, webhookHeaders } from "./webhook";

/** Key bytes 0..23. */
const KEY = Uint8Array.from({ length: 24 }, (_, index) => index);

/**
 * Computed outside this module with Node's `crypto.createHmac("sha256", key)`
 * over "msg_1.1700000000.{}", so the test does not check the code against itself.
 */
const VECTOR = "v1,ehZEL34p4RtokJ76Mky/c6YT0NkxG/H/gdzahhXIyv0=";

describe("webhook secrets", () => {
  it("are whsec_ followed by 24 random bytes in base64", () => {
    const secret = newWebhookSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{32}$/);
    expect(secretKeyBytes(secret)).toHaveLength(24);
    expect(newWebhookSecret()).not.toBe(secret);
  });

  it("refuse anything that is not one", () => {
    expect(secretKeyBytes("sk_abc")).toBeNull();
    expect(secretKeyBytes("whsec_")).toBeNull();
    expect(secretKeyBytes("whsec_***")).toBeNull();
  });
});

describe("signWebhook", () => {
  it("signs id, timestamp, and body in the Standard Webhooks form", async () => {
    const signature = await signWebhook(KEY, "msg_1", 1_700_000_000, "{}");
    expect(signature).toBe(VECTOR);
    expect(signature).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(await signWebhook(KEY, "msg_1", 1_700_000_001, "{}")).not.toBe(signature);
    expect(await signWebhook(KEY, "msg_1", 1_700_000_000, "{ }")).not.toBe(signature);
  });

  it("puts the signature, id, and timestamp in the headers", async () => {
    const headers = await webhookHeaders(KEY, "msg_1", 1_700_000_000, "{}");
    expect(headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": "OnCue-Webhook/1",
      "webhook-id": "msg_1",
      "webhook-timestamp": "1700000000",
      "webhook-signature": VECTOR,
    });
  });
});
