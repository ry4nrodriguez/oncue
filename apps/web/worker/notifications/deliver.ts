// Sends one notification to every target the workspace chose: each browser
// subscription and the webhook. A target that answered for good (delivered,
// refused, or gone) is reported done, so a retry only goes to the ones that
// failed for a reason that may pass.

import { decodeBase64Url } from "../base64url";
import type { Keyring } from "../broker/envelope";
import { log } from "../log";
import {
  type NotificationFacts,
  type NotificationKind,
  type NotificationState,
  pushPayload,
  webhookBody,
} from "./payload";
import {
  type OpenSubscription,
  type OpenWebhook,
  openSubscriptions,
  openWebhook,
  readPreferences,
  recordPushOutcome,
  recordWebhookOutcome,
} from "./store";
import { checkPushEndpoint, checkWebhookUrl } from "./url-policy";
import { buildPushRequest, type PushOptions, topicFor, type VapidKeys } from "./web-push";
import { webhookHeaders } from "./webhook";

export interface DeliveryDeps {
  readonly db: D1Database;
  /** Null when the deployment has no keyring: nothing sealed can be opened, so nothing is sent. */
  readonly keyring: Keyring<"credential"> | null;
  /** Null when `ONCUE_VAPID_PRIVATE_KEY` is unset: push is off, the webhook still goes. */
  readonly vapid: VapidKeys | null;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly nowMs: () => number;
  readonly environment: string;
  readonly release: string;
  /** `ONCUE_VAPID_SUBJECT`; otherwise the subscription's own https origin. */
  readonly vapidSubject?: string | undefined;
}

/** What the session object hands over: no content beyond the title it read. */
export interface OutgoingNotification {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly kind: Exclude<NotificationKind, "test">;
  readonly state: NotificationState;
  readonly title: string;
  /** The dedupe key, sent as the webhook's `id`. */
  readonly deliveryId: string;
  readonly occurredAt: string;
}

export type TargetOutcome = "delivered" | "refused" | "gone" | "retry";

export interface DeliveryResult {
  /** Targets that need nothing more: `push:<id>` and `webhook:<id>`. */
  readonly done: readonly string[];
  /** Whether some target should be tried again. */
  readonly retry: boolean;
  /** The longest `Retry-After` a target asked for, in milliseconds, or null. */
  readonly retryAfterMs: number | null;
}

/** How long one target may take before it counts as a failure that may pass. */
export const TARGET_TIMEOUT_MS = 5000;

const PUSH_OPTIONS: Record<NotificationKind, Omit<PushOptions, "topic">> = {
  needs_you: { ttlSeconds: 24 * 60 * 60, urgency: "high" },
  finished: { ttlSeconds: 60 * 60, urgency: "normal" },
  test: { ttlSeconds: 10 * 60, urgency: "normal" },
};

function sessionLink(origin: string, sessionId: string): string {
  return `${origin}/sessions/${encodeURIComponent(sessionId)}`;
}

/** Answers that may pass: a timeout, a rate limit, or the service's own fault. */
function mayPass(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("Retry-After");
  if (header === null) {
    return null;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

interface Attempt {
  readonly outcome: TargetOutcome;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
}

/** The call itself; the body is never read, so a target cannot hand anything back. */
async function attempt(
  deps: DeliveryDeps,
  url: string,
  init: RequestInit,
  classify: (status: number) => TargetOutcome,
): Promise<Attempt> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(TARGET_TIMEOUT_MS),
    });
  } catch {
    return { outcome: "retry", status: null, retryAfterMs: null };
  }
  await response.body?.cancel();
  return {
    outcome: classify(response.status),
    status: response.status,
    retryAfterMs: retryAfterMs(response),
  };
}

function subjectFor(deps: DeliveryDeps, appOrigin: string): string {
  if (deps.vapidSubject !== undefined && deps.vapidSubject.length > 0) {
    return deps.vapidSubject;
  }
  const origin = new URL(appOrigin);
  return origin.protocol === "https:" ? origin.origin : `mailto:webpush@${origin.hostname}`;
}

function logOutcome(
  deps: DeliveryDeps,
  operation: string,
  sessionId: string | null,
  result: Attempt,
): void {
  log({
    timestamp: new Date(deps.nowMs()).toISOString(),
    severity: result.outcome === "delivered" ? "info" : "warn",
    service: "notifications",
    release: deps.release,
    environment: deps.environment,
    operation,
    result: result.outcome,
    ...(result.status === null
      ? { errorCategory: "network" }
      : { errorCategory: `http_${result.status}` }),
    ...(sessionId === null ? {} : { sessionId }),
  });
}

export async function sendPush(
  deps: DeliveryDeps & { readonly vapid: VapidKeys },
  workspaceId: string,
  subscription: OpenSubscription,
  facts: NotificationFacts,
  topic: string,
  sessionId: string | null,
): Promise<Attempt> {
  const p256dh = decodeBase64Url(subscription.p256dh);
  const auth = decodeBase64Url(subscription.auth);
  if (
    checkPushEndpoint(subscription.endpoint, deps.environment).kind !== "ok" ||
    p256dh === null ||
    auth === null
  ) {
    // Checked when it was saved; a row that fails now is not sent to, ever.
    await recordPushOutcome(
      deps.db,
      workspaceId,
      subscription.id,
      "gone",
      new Date(deps.nowMs()).toISOString(),
    );
    return { outcome: "gone", status: null, retryAfterMs: null };
  }
  const request = await buildPushRequest(
    deps.vapid,
    { endpoint: subscription.endpoint, p256dh, auth },
    pushPayload(facts),
    { ...PUSH_OPTIONS[facts.kind], topic },
    subjectFor(deps, subscription.appOrigin),
    Math.floor(deps.nowMs() / 1000),
  );
  const result = await attempt(deps, request.url, request.init, (status) => {
    if (status >= 200 && status < 300) {
      return "delivered";
    }
    if (status === 404 || status === 410) {
      return "gone";
    }
    // Refused for a key it was not made with, so no retry can succeed. The
    // person turns notifications on again in that browser.
    if ((status === 401 || status === 403) && subscription.vapidKeyId !== deps.vapid.keyId) {
      return "gone";
    }
    return mayPass(status) ? "retry" : "refused";
  });
  const now = new Date(deps.nowMs()).toISOString();
  if (result.outcome !== "retry") {
    await recordPushOutcome(
      deps.db,
      workspaceId,
      subscription.id,
      result.outcome === "delivered" ? "delivered" : result.outcome === "gone" ? "gone" : "failed",
      now,
    );
  }
  logOutcome(deps, "notification.push", sessionId, result);
  return result;
}

export async function sendWebhook(
  deps: DeliveryDeps,
  workspaceId: string,
  webhook: OpenWebhook,
  facts: NotificationFacts,
  deliveryId: string,
  occurredAt: string,
  sessionId: string | null,
): Promise<Attempt> {
  const now = new Date(deps.nowMs()).toISOString();
  // Checked when it was saved; checked again so a policy change applies to old rows.
  if (
    checkWebhookUrl(webhook.url, deps.environment, new URL(webhook.appOrigin).hostname).kind !==
    "ok"
  ) {
    await recordWebhookOutcome(
      deps.db,
      workspaceId,
      webhook.id,
      { kind: "permanent", status: null },
      now,
    );
    return { outcome: "refused", status: null, retryAfterMs: null };
  }
  const body = webhookBody(facts, deliveryId, occurredAt);
  const result = await attempt(
    deps,
    webhook.url,
    {
      method: "POST",
      headers: await webhookHeaders(webhook.key, deliveryId, Math.floor(deps.nowMs() / 1000), body),
      body,
    },
    (status) => {
      if (status >= 200 && status < 300) {
        return "delivered";
      }
      return mayPass(status) ? "retry" : "refused";
    },
  );
  await recordWebhookOutcome(
    deps.db,
    workspaceId,
    webhook.id,
    {
      kind:
        result.outcome === "delivered"
          ? "delivered"
          : result.outcome === "retry"
            ? "transient"
            : "permanent",
      status: result.status,
    },
    now,
  );
  logOutcome(deps, "notification.webhook", sessionId, result);
  return result;
}

/** Fans one notification out; `alreadyDone` names targets an earlier attempt finished. */
export async function deliverNotification(
  deps: DeliveryDeps,
  notification: OutgoingNotification,
  alreadyDone: ReadonlySet<string>,
): Promise<DeliveryResult> {
  const keyring = deps.keyring;
  if (keyring === null) {
    return { done: [], retry: false, retryAfterMs: null };
  }
  const preferences = await readPreferences(deps.db, notification.workspaceId);
  const wants = (channel: { needsYou: boolean; finished: boolean }) =>
    notification.kind === "needs_you" ? channel.needsYou : channel.finished;
  const attempts: Array<Promise<readonly [string, Attempt]>> = [];
  const vapid = deps.vapid;
  if (vapid !== null && wants(preferences.push)) {
    const topic = await topicFor(notification.sessionId);
    for (const subscription of await openSubscriptions(
      deps.db,
      keyring,
      notification.workspaceId,
    )) {
      const target = `push:${subscription.id}`;
      if (alreadyDone.has(target)) {
        continue;
      }
      const facts: NotificationFacts = {
        kind: notification.kind,
        state: notification.state,
        title: notification.title,
        link: sessionLink(subscription.appOrigin, notification.sessionId),
      };
      attempts.push(
        sendPush(
          { ...deps, vapid },
          notification.workspaceId,
          subscription,
          facts,
          topic,
          notification.sessionId,
        ).then((result) => [target, result] as const),
      );
    }
  }
  if (wants(preferences.webhook)) {
    const webhook = await openWebhook(deps.db, keyring, notification.workspaceId);
    const target = webhook === null ? null : `webhook:${webhook.id}`;
    if (
      webhook !== null &&
      target !== null &&
      webhook.state === "active" &&
      !alreadyDone.has(target)
    ) {
      const facts: NotificationFacts = {
        kind: notification.kind,
        state: notification.state,
        title: notification.title,
        link: sessionLink(webhook.appOrigin, notification.sessionId),
      };
      attempts.push(
        sendWebhook(
          deps,
          notification.workspaceId,
          webhook,
          facts,
          notification.deliveryId,
          notification.occurredAt,
          notification.sessionId,
        ).then((result) => [target, result] as const),
      );
    }
  }
  const settled = await Promise.all(attempts);
  const done = settled.filter(([, result]) => result.outcome !== "retry").map(([target]) => target);
  const retrying = settled.filter(([, result]) => result.outcome === "retry");
  const waits = retrying
    .map(([, result]) => result.retryAfterMs)
    .filter((ms): ms is number => ms !== null);
  return {
    done,
    retry: retrying.length > 0,
    retryAfterMs: waits.length === 0 ? null : Math.max(...waits),
  };
}

/** A test notification, for Settings' buttons: the same path, the "test" state, a link to Settings. */
export function testFacts(origin: string): NotificationFacts {
  return { kind: "test", state: "test", title: "OnCue", link: `${origin}/settings/notifications` };
}
