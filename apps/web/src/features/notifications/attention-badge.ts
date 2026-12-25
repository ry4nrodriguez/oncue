/**
 * The tab's badge (record 17): "(N) OnCue" and a dot on the icon while N
 * sessions need the user. It counts what the sidebar marks "Needs you", plus
 * a blocked or failed run not yet opened, which notifications also call
 * "needs you" though the sidebar shows them as ended.
 */

import type { SessionListRow } from "@oncue/client";
import { activityOf } from "@oncue/client";
import { useEffect } from "react";

export const BASE_TITLE = "OnCue";
export const BASE_ICON = "/favicon.svg";

export function attentionCount(
  rows: readonly SessionListRow[],
  seen: ReadonlyMap<string, string>,
): number {
  return rows.filter((row) => {
    const activity = activityOf(row, seen.get(row.sessionId), false);
    return (
      activity.kind === "needs_you" ||
      (activity.kind === "finished" &&
        (activity.outcome === "blocked" || activity.outcome === "failed"))
    );
  }).length;
}

export function badgeTitle(count: number): string {
  return count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE;
}

/** OnCue's mark with a light dot, as a data URL; the plain icon when nothing waits. */
export function badgeIcon(count: number): string {
  if (count <= 0) {
    return BASE_ICON;
  }
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<rect width="32" height="32" fill="#F5520C"/>' +
    '<path fill="#171717" d="M10 6h12v4H10zM6 10h4v12H6zm16 0h4v12h-4zM10 22h12v4H10z"/>' +
    // Light on the mark's orange, where an orange dot would not show.
    '<circle cx="25" cy="7" r="6.5" fill="#fafafa" stroke="#171717" stroke-width="2"/>' +
    "</svg>";
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function applyBadge(doc: Document, count: number): void {
  doc.title = badgeTitle(count);
  let link = doc.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link === null) {
    link = doc.createElement("link");
    link.rel = "icon";
    doc.head.append(link);
  }
  link.type = "image/svg+xml";
  link.href = badgeIcon(count);
  link.dataset.attention = String(count);
}

export function useAttentionBadge(count: number): void {
  useEffect(() => {
    applyBadge(document, count);
  }, [count]);
  useEffect(() => () => applyBadge(document, 0), []);
}

/**
 * Registers the service worker once this browser has allowed notifications,
 * and calls `onAttention` when a push arrives, so the list behind the badge
 * is read again at once rather than at the next poll.
 */
export function useServiceWorkerAttention(onAttention: () => void): void {
  useEffect(() => {
    const container = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
    if (
      container === undefined ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }
    void container.register("/sw.js", { scope: "/" }).catch(() => undefined);
    const listener = (event: MessageEvent) => {
      if ((event.data as { type?: unknown } | null)?.type === "oncue.attention") {
        onAttention();
      }
    };
    container.addEventListener("message", listener);
    return () => container.removeEventListener("message", listener);
  }, [onAttention]);
}
