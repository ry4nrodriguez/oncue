/**
 * The workspace's settings the phone reads and changes: agent permission
 * defaults (record 09), the spending limit (record 06), notification
 * preferences and channels (record 17),
 * and the sidebar's arrangement, pins included. The webhook's signing secret
 * comes back once from a rotate and is shown, never kept.
 */
import {
  type ApprovalSettingsResult,
  type LimitsResult,
  type NotificationPreferences,
  type NotificationsResult,
  parseApprovalSettingsResponse,
  parseLimitsResponse,
  parseNotificationsResponse,
  parseNotificationTestResponse,
  parseRotatedSecretResponse,
  parseSidebarPreferencesResponse,
  SIDEBAR_LIMITS,
  type SidebarPreferences,
  type SidebarPreferencesResult,
  type SpendLimits,
  type TestResult,
} from "@oncue/client";
import type { PermissionCategory } from "@oncue/protocol";
import { STANDARD, segment, viaParser } from "./read";
import type { Api } from "./request";

export async function readApprovalSettings(api: Api): Promise<ApprovalSettingsResult> {
  const answer = await api.request("/api/approval-settings");
  return viaParser(answer, parseApprovalSettingsResponse, STANDARD);
}

/** The workspace's default: ask each time, or always allow. */
export async function setApprovalDefault(
  api: Api,
  mode: "ask" | "always",
): Promise<ApprovalSettingsResult> {
  const answer = await api.request("/api/approval-settings/default", {
    method: "PUT",
    body: { mode },
  });
  return viaParser(answer, parseApprovalSettingsResponse, STANDARD);
}

/** Forgets one saved "Always allow". */
export async function removeApprovalRule(
  api: Api,
  category: PermissionCategory,
): Promise<ApprovalSettingsResult> {
  const answer = await api.request(`/api/approval-settings/rules/${segment(category)}`, {
    method: "DELETE",
  });
  return viaParser(answer, parseApprovalSettingsResponse, STANDARD);
}

/** Forgets every saved "Always allow": Settings' one way to clear them all. */
export async function forgetApprovalRules(api: Api): Promise<ApprovalSettingsResult> {
  const answer = await api.request("/api/approval-settings/rules", { method: "DELETE" });
  return viaParser(answer, parseApprovalSettingsResponse, STANDARD);
}

export async function readLimits(api: Api): Promise<LimitsResult> {
  return viaParser(await api.request("/api/limits"), parseLimitsResponse, STANDARD);
}

/** The model spend at which each session is warned, and at which its run pauses. */
export async function setSpendLimits(api: Api, spend: SpendLimits): Promise<LimitsResult> {
  const answer = await api.request("/api/limits/spend", { method: "PUT", body: spend });
  return viaParser(answer, parseLimitsResponse, STANDARD);
}

export async function readNotifications(api: Api): Promise<NotificationsResult> {
  return viaParser(await api.request("/api/notifications"), parseNotificationsResponse, STANDARD);
}

export async function saveNotificationPreferences(
  api: Api,
  preferences: NotificationPreferences,
): Promise<NotificationsResult> {
  const answer = await api.request("/api/notifications/preferences", {
    method: "PUT",
    body: preferences,
  });
  return viaParser(answer, parseNotificationsResponse, STANDARD);
}

/** Removes one browser's push subscription; the phone has none of its own yet. */
export async function removePushDevice(api: Api, id: string): Promise<NotificationsResult> {
  const answer = await api.request(`/api/notifications/push-subscriptions/${segment(id)}`, {
    method: "DELETE",
  });
  return viaParser(answer, parseNotificationsResponse, STANDARD);
}

export async function testPushDevice(api: Api, id: string): Promise<TestResult> {
  const answer = await api.request(`/api/notifications/push-subscriptions/${segment(id)}/test`, {
    method: "POST",
  });
  return viaParser(answer, parseNotificationTestResponse, {
    signedOut: { kind: "failed" },
    unreachable: { kind: "failed" },
  });
}

/** The webhook's https address; a new webhook's answer carries its signing secret, once. */
export async function saveWebhook(api: Api, url: string): Promise<NotificationsResult> {
  const answer = await api.request("/api/notifications/webhook", {
    method: "PUT",
    body: { url },
  });
  return viaParser(answer, parseNotificationsResponse, STANDARD);
}

export async function removeWebhook(api: Api): Promise<NotificationsResult> {
  const answer = await api.request("/api/notifications/webhook", { method: "DELETE" });
  return viaParser(answer, parseNotificationsResponse, STANDARD);
}

export async function testWebhook(api: Api): Promise<TestResult> {
  const answer = await api.request("/api/notifications/webhook/test", { method: "POST" });
  return viaParser(answer, parseNotificationTestResponse, {
    signedOut: { kind: "failed" },
    unreachable: { kind: "failed" },
  });
}

/** A new signing secret to show once, or null when there is no webhook or the call failed. */
export async function rotateWebhookSecret(api: Api): Promise<string | null> {
  const answer = await api.request("/api/notifications/webhook/rotate-secret", { method: "POST" });
  return viaParser(answer, parseRotatedSecretResponse, { signedOut: null, unreachable: null });
}

/** Saves the whole arrangement; the Worker validates it again and answers what it kept. */
export async function saveSidebarPreferences(
  api: Api,
  preferences: SidebarPreferences,
): Promise<SidebarPreferencesResult> {
  const answer = await api.request("/api/sidebar-preferences", {
    method: "PUT",
    body: { preferences },
  });
  return viaParser(answer, parseSidebarPreferencesResponse, {
    signedOut: { kind: "unavailable" },
    unreachable: { kind: "unavailable" },
  });
}

/**
 * The preferences with `sessionId` pinned or not. Pure. A new pin goes last,
 * as the web's menu adds it, and one past the Worker's bound is not added.
 */
export function withPin(
  preferences: SidebarPreferences,
  sessionId: string,
  pinned: boolean,
): SidebarPreferences {
  if (pinned && preferences.pins.includes(sessionId)) {
    return preferences;
  }
  const others = preferences.pins.filter((id) => id !== sessionId);
  const pins = pinned && others.length < SIDEBAR_LIMITS.pins ? [...others, sessionId] : others;
  return { ...preferences, pins };
}
