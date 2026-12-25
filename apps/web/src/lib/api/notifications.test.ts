import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readNotifications,
  rotateWebhookSecret,
  saveWebhookUrl,
  testWebhook,
} from "./notifications";

const BODY = {
  push: {
    configured: true,
    publicKey: "BAEC",
    devices: [
      {
        id: "dev_1",
        deviceLabel: "Chrome on macOS",
        pushService: "fcm.googleapis.com",
        endpointHash: "h",
        createdAt: "t",
        lastSuccessAt: null,
        lastFailureAt: "t",
      },
    ],
  },
  preferences: {
    push: { needsYou: true, finished: false },
    webhook: { needsYou: false, finished: true },
  },
  webhook: {
    host: "hooks.example.com",
    state: "active",
    disabledReason: null,
    lastAttemptAt: null,
    lastStatus: 200,
    lastSuccessAt: null,
    createdAt: "t",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the fetch wrappers", () => {
  it("never throw", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    expect(await readNotifications()).toEqual({ kind: "unreachable" });
    expect(await testWebhook()).toEqual({ kind: "failed" });
    expect(await rotateWebhookSecret()).toBeNull();
  });

  it("send the address and read a test's answer", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ...BODY, secret: "whsec_y" }))
      .mockResolvedValueOnce(Response.json({ outcome: "delivered", status: 204 }))
      .mockResolvedValueOnce(Response.json({ secret: "whsec_z" }))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }));
    expect((await saveWebhookUrl("https://hooks.example.com/x")).kind).toBe("read");
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: "PUT",
      body: '{"url":"https://hooks.example.com/x"}',
    });
    expect(await testWebhook()).toEqual({ kind: "sent", outcome: "delivered", status: 204 });
    expect(await rotateWebhookSecret()).toBe("whsec_z");
    expect(await rotateWebhookSecret()).toBeNull();
  });
});
