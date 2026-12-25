// @ts-check
/// <reference lib="webworker" />
// OnCue's service worker (record 17). It shows a Web Push notification and
// opens the session when the notification is clicked. It has no fetch
// handler, so it never touches a page load. A classic script, because
// Firefox and Safari take module workers late or not at all.

/** @type {ServiceWorkerGlobalScope} */
// @ts-expect-error `self` is the worker scope here.
const worker = self;

/** The body line under the session title, by the state the payload names. */
const BODIES = {
  approval: "Waiting for your approval",
  question: "Asked you a question",
  paused: "Paused, waiting for you",
  interrupted: "Interrupted; continue it when you're ready",
  blocked: "Blocked, and needs you",
  failed: "The run failed",
  verified: "Finished and verified",
  completed_with_warnings: "Finished with warnings",
  completed: "Done",
  test: "Notifications from OnCue reach this browser.",
};

/**
 * @param {string | null} text
 * @returns {{ title: string, state: string, link: string } | null}
 */
function parsePayload(text) {
  if (text === null) {
    return null;
  }
  try {
    const value = JSON.parse(text);
    if (
      typeof value === "object" &&
      value !== null &&
      typeof value.title === "string" &&
      typeof value.state === "string" &&
      typeof value.link === "string"
    ) {
      return { title: value.title, state: value.state, link: value.link };
    }
  } catch {
    // Not JSON: shown as the generic notification below.
  }
  return null;
}

/**
 * A path on this origin: "//host" would be read as another host.
 * @param {unknown} path
 * @returns {path is string}
 */
function isLocalPath(path) {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//");
}

/**
 * The path a link opens, only when it is on this origin: a payload can never
 * send the browser anywhere else.
 * @param {string} link
 * @returns {string | null}
 */
function ownPath(link) {
  try {
    const url = new URL(link, worker.location.origin);
    return url.origin === worker.location.origin && isLocalPath(url.pathname) ? url.pathname : null;
  } catch {
    return null;
  }
}

/**
 * Safari revokes a subscription whose pushes show nothing, so it always shows one.
 * @param {string} userAgent
 */
function isWebKit(userAgent) {
  return /AppleWebKit/.test(userAgent) && !/Chrome|Chromium|Edg|Firefox/.test(userAgent);
}

/** @param {string | null} text */
async function handlePush(text) {
  const payload = parsePayload(text);
  const windows = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
  // Open tabs read their session list again, so the tab badge follows at once.
  for (const client of windows) {
    client.postMessage({ type: "oncue.attention" });
  }
  if (payload === null) {
    await worker.registration.showNotification("OnCue", {
      body: "A session needs your attention.",
      tag: "oncue",
      data: { path: "/" },
    });
    return;
  }
  const path = ownPath(payload.link);
  const watching =
    path !== null &&
    windows.some(
      (client) =>
        client.focused &&
        client.visibilityState === "visible" &&
        new URL(client.url).pathname === path,
    );
  if (watching && !isWebKit(worker.navigator.userAgent)) {
    return;
  }
  await worker.registration.showNotification(payload.title, {
    body: BODIES[/** @type {keyof typeof BODIES} */ (payload.state)] ?? "Needs your attention",
    tag: path ?? "oncue",
    data: { path: path ?? "/" },
    icon: "/icons/icon-192.png",
  });
}

worker.addEventListener("install", () => {
  void worker.skipWaiting();
});

worker.addEventListener("activate", (event) => {
  event.waitUntil(worker.clients.claim());
});

worker.addEventListener("push", (event) => {
  event.waitUntil(handlePush(event.data === null ? null : event.data.text()));
});

/** @param {string} path */
async function openPath(path) {
  const windows = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
  const same = windows.find((client) => new URL(client.url).pathname === path);
  if (same !== undefined) {
    await same.focus();
    return;
  }
  const any = windows[0];
  if (any !== undefined) {
    const moved = await any.navigate(path);
    await (moved ?? any).focus();
    return;
  }
  await worker.clients.openWindow(path);
}

worker.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  const path = isLocalPath(data?.path) ? data.path : "/";
  event.waitUntil(openPath(path));
});

// Firefox and some Chromium builds rotate a subscription; the new one is
// sent to the server, which replaces the old row by its endpoint.
worker.addEventListener("pushsubscriptionchange", (event) => {
  const change =
    /** @type {Event & { oldSubscription?: PushSubscription | null, newSubscription?: PushSubscription | null, waitUntil(p: Promise<unknown>): void }} */ (
      event
    );
  change.waitUntil(
    (async () => {
      const subscription =
        change.newSubscription ??
        (change.oldSubscription
          ? await worker.registration.pushManager.subscribe(change.oldSubscription.options)
          : null);
      if (subscription === null) {
        return;
      }
      await fetch("/api/notifications/push-subscriptions", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON(), deviceLabel: "This browser" }),
      });
    })().catch(() => undefined),
  );
});
