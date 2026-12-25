/**
 * `/api/notifications`: where the workspace's notifications go (record 17).
 * Every statement names the verified actor's workspace; no route takes a
 * workspace id. The webhook's URL and secret never come back, except the
 * secret once, in the answer that made it.
 *
 *   GET    /api/notifications                                  settings, devices, webhook summary
 *   PUT    /api/notifications/preferences                      { push, webhook } categories
 *   POST   /api/notifications/push-subscriptions               { subscription, deviceLabel }
 *   DELETE /api/notifications/push-subscriptions/<id>
 *   POST   /api/notifications/push-subscriptions/<id>/test
 *   PUT    /api/notifications/webhook                          { url } → { secret } when new
 *   POST   /api/notifications/webhook/rotate-secret            → { secret }
 *   POST   /api/notifications/webhook/test
 *   DELETE /api/notifications/webhook
 */

import { actorUserId, actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import { authorizeActor } from "../auth/authorize";
import { decodeBase64Url, encodeBase64Url } from "../base64url";
import type { Keyring } from "../broker/envelope";
import { isPlainObject } from "../broker/providers/adapter";
import { safeJsonParse } from "../json";
import { type DeliveryDeps, sendPush, sendWebhook, testFacts } from "../notifications/deliver";
import {
  type ChannelPreferences,
  listDevices,
  openSubscriptions,
  openWebhook,
  readPreferences,
  readWebhookSummary,
  removeSubscription,
  removeWebhook,
  rotateWebhookSecret,
  type StoreDeps,
  saveSubscription,
  saveWebhook,
  writePreferences,
} from "../notifications/store";
import { checkPushEndpoint, checkWebhookUrl } from "../notifications/url-policy";
import { cachedVapidKeys, validPushKeys } from "../notifications/web-push";
import { cachedCredentialKeyring } from "./credential-keyring";

export type NotificationsRoute =
  | { readonly kind: "read" }
  | { readonly kind: "preferences" }
  | { readonly kind: "subscribe" }
  | { readonly kind: "unsubscribe"; readonly id: string }
  | { readonly kind: "test_push"; readonly id: string }
  | { readonly kind: "save_webhook" }
  | { readonly kind: "rotate_secret" }
  | { readonly kind: "test_webhook" }
  | { readonly kind: "remove_webhook" };

const BASE = "/api/notifications";
const SUBSCRIPTIONS = `${BASE}/push-subscriptions`;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function matchNotificationsRoute(
  pathname: string,
  method: string,
): NotificationsRoute | null {
  const exact: Record<string, NotificationsRoute> = {
    [`GET ${BASE}`]: { kind: "read" },
    [`PUT ${BASE}/preferences`]: { kind: "preferences" },
    [`POST ${SUBSCRIPTIONS}`]: { kind: "subscribe" },
    [`PUT ${BASE}/webhook`]: { kind: "save_webhook" },
    [`POST ${BASE}/webhook/rotate-secret`]: { kind: "rotate_secret" },
    [`POST ${BASE}/webhook/test`]: { kind: "test_webhook" },
    [`DELETE ${BASE}/webhook`]: { kind: "remove_webhook" },
  };
  const found = exact[`${method} ${pathname}`];
  if (found !== undefined) {
    return found;
  }
  if (!pathname.startsWith(`${SUBSCRIPTIONS}/`)) {
    return null;
  }
  const rest = pathname.slice(SUBSCRIPTIONS.length + 1).split("/");
  const id = rest[0] as string;
  if (!ID.test(id)) {
    return null;
  }
  if (rest.length === 1 && method === "DELETE") {
    return { kind: "unsubscribe", id };
  }
  if (rest.length === 2 && rest[1] === "test" && method === "POST") {
    return { kind: "test_push", id };
  }
  return null;
}

export interface NotificationsDeps {
  readonly now: () => string;
  readonly newId: () => string;
  /** Test sends only; a test passes its own so nothing leaves it. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
}

const DEFAULT_DEPS: NotificationsDeps = {
  now: () => new Date().toISOString(),
  newId: () => `ntf_${crypto.randomUUID().replaceAll("-", "")}`,
  fetch: (url, init) => fetch(url, init),
};

function invalid(reason: string): Response {
  return Response.json({ error: "invalid_request", reason }, { status: 400 });
}

const MAX_DEVICE_LABEL = 60;

function channel(value: unknown): ChannelPreferences | null {
  if (
    !isPlainObject(value) ||
    typeof value.needsYou !== "boolean" ||
    typeof value.finished !== "boolean"
  ) {
    return null;
  }
  return { needsYou: value.needsYou, finished: value.finished };
}

async function body(request: Request): Promise<Record<string, unknown> | null> {
  const parsed = safeJsonParse(await request.text());
  return parsed.ok && isPlainObject(parsed.value) ? parsed.value : null;
}

/** What Settings reads: never an endpoint, a webhook path, or a secret. */
async function summary(env: Env, workspaceId: string) {
  const vapid = await cachedVapidKeys(env.ONCUE_VAPID_PRIVATE_KEY);
  return {
    push: {
      configured: vapid !== null,
      publicKey: vapid === null ? null : encodeBase64Url(vapid.publicKey),
      devices: await listDevices(env.DB, workspaceId),
    },
    preferences: await readPreferences(env.DB, workspaceId),
    webhook: await readWebhookSummary(env.DB, workspaceId),
  };
}

function deliveryDeps(
  env: Env,
  keyring: Keyring<"credential">,
  deps: NotificationsDeps,
  vapid: DeliveryDeps["vapid"],
): DeliveryDeps {
  return {
    db: env.DB,
    keyring,
    vapid,
    fetch: deps.fetch,
    nowMs: () => Date.now(),
    environment: env.ONCUE_ENV,
    release: env.ONCUE_RELEASE,
    vapidSubject: env.ONCUE_VAPID_SUBJECT,
  };
}

export async function handleNotifications(
  route: NotificationsRoute,
  request: Request,
  env: Env,
  allowlistCache: AllowlistCache,
  deps: NotificationsDeps = DEFAULT_DEPS,
): Promise<Response> {
  const outcome = await authorizeActor(env, request, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: outcome.reason === "unauthenticated" ? 401 : 403 },
    );
  }
  const workspaceId = actorWorkspaceId(outcome.actor);
  const origin = new URL(request.url).origin;
  if (route.kind === "read") {
    return Response.json(await summary(env, workspaceId));
  }
  if (route.kind === "unsubscribe") {
    const removed = await removeSubscription(env.DB, workspaceId, route.id);
    return removed
      ? Response.json(await summary(env, workspaceId))
      : Response.json({ error: "not_found" }, { status: 404 });
  }
  if (route.kind === "remove_webhook") {
    await removeWebhook(env.DB, workspaceId);
    return Response.json(await summary(env, workspaceId));
  }
  if (route.kind === "preferences") {
    const parsed = await body(request);
    const push = channel(parsed?.push);
    const webhook = channel(parsed?.webhook);
    if (push === null || webhook === null) {
      return invalid("preferences");
    }
    await writePreferences(env.DB, workspaceId, { push, webhook }, deps.now());
    return Response.json(await summary(env, workspaceId));
  }
  const keyringResult = await cachedCredentialKeyring(env.ONCUE_BROKER_KEYRING);
  if (keyringResult.kind !== "ok") {
    return Response.json({ error: "notifications_unavailable" }, { status: 503 });
  }
  const store: StoreDeps = {
    db: env.DB,
    keyring: keyringResult.keyring,
    now: deps.now,
    newId: deps.newId,
  };
  switch (route.kind) {
    case "subscribe": {
      const vapid = await cachedVapidKeys(env.ONCUE_VAPID_PRIVATE_KEY);
      if (vapid === null) {
        return Response.json({ error: "push_not_configured" }, { status: 409 });
      }
      const parsed = await body(request);
      const subscription = parsed?.subscription;
      const keys = isPlainObject(subscription) ? subscription.keys : undefined;
      const label = parsed?.deviceLabel;
      if (
        !isPlainObject(subscription) ||
        typeof subscription.endpoint !== "string" ||
        !isPlainObject(keys) ||
        typeof keys.p256dh !== "string" ||
        typeof keys.auth !== "string"
      ) {
        return invalid("subscription");
      }
      if (
        typeof label !== "string" ||
        label.trim().length === 0 ||
        label.length > MAX_DEVICE_LABEL
      ) {
        return invalid("device_label");
      }
      const endpoint = checkPushEndpoint(subscription.endpoint, env.ONCUE_ENV);
      if (endpoint.kind !== "ok") {
        return invalid(`endpoint_${endpoint.reason}`);
      }
      const p256dh = decodeBase64Url(keys.p256dh);
      const auth = decodeBase64Url(keys.auth);
      if (p256dh === null || auth === null || !(await validPushKeys(p256dh, auth))) {
        return invalid("keys");
      }
      const saved = await saveSubscription(store, {
        workspaceId,
        userId: actorUserId(outcome.actor),
        endpoint: endpoint.url.href,
        p256dh: keys.p256dh,
        auth: keys.auth,
        deviceLabel: label.trim(),
        appOrigin: origin,
        vapidKeyId: vapid.keyId,
      });
      if (saved.kind === "too_many") {
        return Response.json({ error: "too_many_devices" }, { status: 409 });
      }
      return Response.json({ id: saved.id, ...(await summary(env, workspaceId)) });
    }
    case "test_push": {
      const vapid = await cachedVapidKeys(env.ONCUE_VAPID_PRIVATE_KEY);
      if (vapid === null) {
        return Response.json({ error: "push_not_configured" }, { status: 409 });
      }
      const [subscription] = await openSubscriptions(
        env.DB,
        keyringResult.keyring,
        workspaceId,
        route.id,
      );
      if (subscription === undefined) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      const sent = await sendPush(
        { ...deliveryDeps(env, keyringResult.keyring, deps, vapid), vapid },
        workspaceId,
        subscription,
        testFacts(subscription.appOrigin),
        "oncue-test",
        null,
      );
      return Response.json({ outcome: sent.outcome, status: sent.status });
    }
    case "save_webhook": {
      const parsed = await body(request);
      if (typeof parsed?.url !== "string") {
        return invalid("url");
      }
      const checked = checkWebhookUrl(parsed.url.trim(), env.ONCUE_ENV, new URL(origin).hostname);
      if (checked.kind !== "ok") {
        return invalid(`url_${checked.reason}`);
      }
      const saved = await saveWebhook(store, { workspaceId, url: checked.url, appOrigin: origin });
      return Response.json({ secret: saved.secret, ...(await summary(env, workspaceId)) });
    }
    case "rotate_secret": {
      const secret = await rotateWebhookSecret(store, workspaceId);
      if (secret === null) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      return Response.json({ secret });
    }
    case "test_webhook": {
      const webhook = await openWebhook(env.DB, keyringResult.keyring, workspaceId);
      if (webhook === null) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      const sent = await sendWebhook(
        deliveryDeps(env, keyringResult.keyring, deps, null),
        workspaceId,
        webhook,
        testFacts(webhook.appOrigin),
        `test:${deps.newId()}`,
        deps.now(),
        null,
      );
      return Response.json({ outcome: sent.outcome, status: sent.status });
    }
  }
}
