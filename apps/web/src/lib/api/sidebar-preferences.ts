/**
 * The browser's `fetch` calls for the `/api/sidebar-preferences` routes. Each
 * answer is read by the parser in `@oncue/client`.
 */

import {
  parseSidebarPreferencesResponse,
  type SidebarPreferences,
  type SidebarPreferencesResult,
} from "@oncue/client";

async function ask(init?: RequestInit): Promise<SidebarPreferencesResult> {
  try {
    const response = await fetch("/api/sidebar-preferences", {
      credentials: "same-origin",
      ...init,
    });
    const body: unknown = await response.json().catch(() => null);
    return parseSidebarPreferencesResponse(response.status, body);
  } catch {
    return { kind: "unavailable" };
  }
}

export function getSidebarPreferences(): Promise<SidebarPreferencesResult> {
  return ask();
}

export function putSidebarPreferences(
  preferences: SidebarPreferences,
): Promise<SidebarPreferencesResult> {
  return ask({
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preferences }),
  });
}
