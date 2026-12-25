/**
 * The browser's `fetch` calls for the `/api/approval-settings` routes (record
 * 09, "Agent permissions"). Each answer is read by the parser in
 * `@oncue/client`.
 */

import { type ApprovalSettingsResult, parseApprovalSettingsResponse } from "@oncue/client";
import type { PermissionCategory } from "@oncue/protocol";

async function settingsFrom(request: Promise<Response>): Promise<ApprovalSettingsResult> {
  try {
    const response = await request;
    const body = await response.json().catch(() => null);
    return parseApprovalSettingsResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

export function readApprovalSettings(): Promise<ApprovalSettingsResult> {
  return settingsFrom(fetch("/api/approval-settings"));
}

export function setApprovalDefault(mode: "ask" | "always"): Promise<ApprovalSettingsResult> {
  return settingsFrom(
    fetch("/api/approval-settings/default", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    }),
  );
}

export function removeApprovalRule(category: PermissionCategory): Promise<ApprovalSettingsResult> {
  return settingsFrom(
    fetch(`/api/approval-settings/rules/${encodeURIComponent(category)}`, { method: "DELETE" }),
  );
}

/** Forgets every saved "Always allow": Settings' one way to clear them all. */
export function forgetApprovalRules(): Promise<ApprovalSettingsResult> {
  return settingsFrom(fetch("/api/approval-settings/rules", { method: "DELETE" }));
}
