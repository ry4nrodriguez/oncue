/**
 * The browser's `fetch` calls for the `/api/notifications` routes (record 17).
 * Each answer is read by the parser in `@oncue/client`.
 */

import {
  type NotificationPreferences,
  type NotificationsResult,
  parseNotificationsResponse,
  type TestResult,
} from "@oncue/client";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function settingsFrom(request: Promise<Response>): Promise<NotificationsResult> {
  try {
    const response = await request;
    const body = await response.json().catch(() => null);
    return parseNotificationsResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

const JSON_HEADERS = { "content-type": "application/json" };

export function readNotifications(): Promise<NotificationsResult> {
  return settingsFrom(fetch("/api/notifications"));
}

export function savePreferences(
  preferences: NotificationPreferences,
): Promise<NotificationsResult> {
  return settingsFrom(
    fetch("/api/notifications/preferences", {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify(preferences),
    }),
  );
}

export function addPushSubscription(
  subscription: PushSubscriptionJSON,
  deviceLabel: string,
): Promise<NotificationsResult> {
  return settingsFrom(
    fetch("/api/notifications/push-subscriptions", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ subscription, deviceLabel }),
    }),
  );
}

export function removePushSubscription(id: string): Promise<NotificationsResult> {
  return settingsFrom(
    fetch(`/api/notifications/push-subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  );
}

export function saveWebhookUrl(url: string): Promise<NotificationsResult> {
  return settingsFrom(
    fetch("/api/notifications/webhook", {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ url }),
    }),
  );
}

export function removeWebhookUrl(): Promise<NotificationsResult> {
  return settingsFrom(fetch("/api/notifications/webhook", { method: "DELETE" }));
}

async function testFrom(request: Promise<Response>): Promise<TestResult> {
  try {
    const response = await request;
    const body = (await response.json().catch(() => null)) as unknown;
    if (response.status !== 200 || !isRecord(body) || typeof body.outcome !== "string") {
      return { kind: "failed" };
    }
    return {
      kind: "sent",
      outcome: body.outcome,
      status: typeof body.status === "number" ? body.status : null,
    };
  } catch {
    return { kind: "failed" };
  }
}

export function testPush(id: string): Promise<TestResult> {
  return testFrom(
    fetch(`/api/notifications/push-subscriptions/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),
  );
}

export function testWebhook(): Promise<TestResult> {
  return testFrom(fetch("/api/notifications/webhook/test", { method: "POST" }));
}

/** A new secret, or null when there is no webhook or the call failed. */
export async function rotateWebhookSecret(): Promise<string | null> {
  try {
    const response = await fetch("/api/notifications/webhook/rotate-secret", { method: "POST" });
    const body = (await response.json().catch(() => null)) as unknown;
    return response.status === 200 && isRecord(body) && typeof body.secret === "string"
      ? body.secret
      : null;
  } catch {
    return null;
  }
}
