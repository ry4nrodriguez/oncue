import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseNotificationsResponse,
  parseNotificationTestResponse,
  parseRotatedSecretResponse,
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

describe("parseNotificationsResponse", () => {
  it("reads the settings, and a secret or a saved id when the answer carries one", () => {
    const parsed = parseNotificationsResponse(200, { ...BODY, secret: "whsec_x", id: "dev_1" });
    expect(parsed).toEqual({
      kind: "read",
      settings: { push: BODY.push, preferences: BODY.preferences, webhook: BODY.webhook },
      secret: "whsec_x",
      savedId: "dev_1",
    });
    expect(parseNotificationsResponse(200, { ...BODY, webhook: null })).toMatchObject({
      kind: "read",
      secret: null,
      savedId: null,
    });
  });

  it("names a denial and a refusal, and treats anything else as unreachable", () => {
    expect(parseNotificationsResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseNotificationsResponse(403, {})).toEqual({ kind: "denied" });
    expect(
      parseNotificationsResponse(400, { error: "invalid_request", reason: "url_not_https" }),
    ).toEqual({
      kind: "refused",
      reason: "url_not_https",
    });
    expect(parseNotificationsResponse(409, { error: "too_many_devices" })).toEqual({
      kind: "refused",
      reason: "too_many_devices",
    });
    expect(parseNotificationsResponse(500, {})).toEqual({ kind: "unreachable" });
    expect(parseNotificationsResponse(200, null)).toEqual({ kind: "unreachable" });
    expect(parseNotificationsResponse(200, [])).toEqual({ kind: "unreachable" });
    for (const broken of [
      { ...BODY, push: { ...BODY.push, devices: [{ id: 1 }] } },
      { ...BODY, push: { ...BODY.push, configured: "yes" } },
      { ...BODY, preferences: { push: { needsYou: true } } },
      { ...BODY, webhook: { ...BODY.webhook, state: "paused" } },
      { ...BODY, webhook: { ...BODY.webhook, lastStatus: "200" } },
    ]) {
      expect(parseNotificationsResponse(200, broken)).toEqual({ kind: "unreachable" });
    }
  });
});

describe("parseNotificationTestResponse", () => {
  it("reads the outcome and the receiver's status, and fails on anything else", () => {
    expect(parseNotificationTestResponse(200, { outcome: "delivered", status: 204 })).toEqual({
      kind: "sent",
      outcome: "delivered",
      status: 204,
    });
    expect(parseNotificationTestResponse(200, { outcome: "gone" })).toEqual({
      kind: "sent",
      outcome: "gone",
      status: null,
    });
    expect(parseNotificationTestResponse(200, { status: 204 })).toEqual({ kind: "failed" });
    expect(parseNotificationTestResponse(200, null)).toEqual({ kind: "failed" });
    expect(parseNotificationTestResponse(404, { outcome: "delivered" })).toEqual({
      kind: "failed",
    });
  });
});

describe("parseRotatedSecretResponse", () => {
  it("reads only a 200's secret", () => {
    expect(parseRotatedSecretResponse(200, { secret: "whsec_new" })).toBe("whsec_new");
    expect(parseRotatedSecretResponse(200, { secret: 1 })).toBeNull();
    expect(parseRotatedSecretResponse(404, { secret: "whsec_new" })).toBeNull();
    expect(parseRotatedSecretResponse(200, [])).toBeNull();
  });
});
