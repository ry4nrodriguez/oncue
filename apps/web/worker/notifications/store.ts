// Every read and write of migration 0024's tables. Push subscriptions and the
// webhook are sealed with the credential keyring, each bound to its own row
// and workspace, so only `openSubscriptions` and `openWebhook` produce
// plaintext, and every statement names the caller's workspace.

import {
  type CredentialContext,
  type Keyring,
  openCredential,
  sealCredential,
} from "../broker/envelope";
import { safeJsonParse } from "../json";
import { atMostOne } from "../sql";
import { newWebhookSecret, secretKeyBytes } from "./webhook";

export interface ChannelPreferences {
  readonly needsYou: boolean;
  readonly finished: boolean;
}

export interface NotificationPreferences {
  readonly push: ChannelPreferences;
  readonly webhook: ChannelPreferences;
}

/** The column defaults of 0024, for a workspace that never saved any. */
export const DEFAULT_PREFERENCES: NotificationPreferences = {
  push: { needsYou: true, finished: false },
  webhook: { needsYou: true, finished: false },
};

interface SettingsRow {
  readonly push_needs_you: number;
  readonly push_finished: number;
  readonly webhook_needs_you: number;
  readonly webhook_finished: number;
}

export async function readPreferences(
  db: D1Database,
  workspaceId: string,
): Promise<NotificationPreferences> {
  const found = await atMostOne<SettingsRow>(
    db
      .prepare(
        "SELECT push_needs_you, push_finished, webhook_needs_you, webhook_finished FROM notification_settings WHERE workspace_id = ?",
      )
      .bind(workspaceId),
  );
  if (found.kind === "absent") {
    return DEFAULT_PREFERENCES;
  }
  const row = found.row;
  return {
    push: { needsYou: row.push_needs_you === 1, finished: row.push_finished === 1 },
    webhook: { needsYou: row.webhook_needs_you === 1, finished: row.webhook_finished === 1 },
  };
}

const flag = (value: boolean): number => (value ? 1 : 0);

export async function writePreferences(
  db: D1Database,
  workspaceId: string,
  preferences: NotificationPreferences,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO notification_settings (workspace_id, push_needs_you, push_finished, webhook_needs_you, webhook_finished, updated_at)
         VALUES (?,?,?,?,?,?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         push_needs_you = excluded.push_needs_you, push_finished = excluded.push_finished,
         webhook_needs_you = excluded.webhook_needs_you, webhook_finished = excluded.webhook_finished,
         updated_at = excluded.updated_at`,
    )
    .bind(
      workspaceId,
      flag(preferences.push.needsYou),
      flag(preferences.push.finished),
      flag(preferences.webhook.needsYou),
      flag(preferences.webhook.finished),
      now,
    )
    .run();
}

/** Bound into the AEAD tag, so a sealed value moved to another row or workspace does not open. */
function context(id: string, workspaceId: string, provider: string): CredentialContext {
  return { connectionId: id, workspaceId, provider };
}

export interface StoreDeps {
  readonly db: D1Database;
  readonly keyring: Keyring<"credential">;
  readonly now: () => string;
  readonly newId: () => string;
}

export async function endpointHash(endpoint: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint) as BufferSource),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What Settings shows of a subscription: no endpoint, no keys. */
export interface PushDevice {
  readonly id: string;
  readonly deviceLabel: string;
  readonly pushService: string;
  /** Lets a browser find its own row by hashing its own endpoint. */
  readonly endpointHash: string;
  readonly createdAt: string;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
}

interface DeviceRow {
  readonly id: string;
  readonly device_label: string;
  readonly push_service: string;
  readonly endpoint_hash: string;
  readonly created_at: string;
  readonly last_success_at: string | null;
  readonly last_failure_at: string | null;
}

export async function listDevices(
  db: D1Database,
  workspaceId: string,
): Promise<readonly PushDevice[]> {
  const { results } = await db
    .prepare(
      `SELECT id, device_label, push_service, endpoint_hash, created_at, last_success_at, last_failure_at
         FROM push_subscription WHERE workspace_id = ? ORDER BY created_at ASC, id ASC`,
    )
    .bind(workspaceId)
    .all<DeviceRow>();
  return results.map((row) => ({
    id: row.id,
    deviceLabel: row.device_label,
    pushService: row.push_service,
    endpointHash: row.endpoint_hash,
    createdAt: row.created_at,
    lastSuccessAt: row.last_success_at,
    lastFailureAt: row.last_failure_at,
  }));
}

/** More browsers than one person plausibly uses, and a bound on one notification's fan-out. */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

export interface NewSubscription {
  readonly workspaceId: string;
  readonly userId: string;
  readonly endpoint: string;
  /** base64url, as `PushSubscription.toJSON()` gives them; checked by the caller. */
  readonly p256dh: string;
  readonly auth: string;
  readonly deviceLabel: string;
  readonly appOrigin: string;
  readonly vapidKeyId: string;
}

export type SaveSubscriptionResult =
  | { readonly kind: "saved"; readonly id: string }
  | { readonly kind: "too_many" };

/** The same browser subscribing again replaces its row in place, keeping its id. */
export async function saveSubscription(
  deps: StoreDeps,
  input: NewSubscription,
): Promise<SaveSubscriptionResult> {
  const hash = await endpointHash(input.endpoint);
  const existing = await atMostOne<{ id: string }>(
    deps.db
      .prepare("SELECT id FROM push_subscription WHERE workspace_id = ? AND endpoint_hash = ?")
      .bind(input.workspaceId, hash),
  );
  if (existing.kind === "absent") {
    // COUNT(*) always answers one row.
    const count = (await deps.db
      .prepare("SELECT COUNT(*) AS n FROM push_subscription WHERE workspace_id = ?")
      .bind(input.workspaceId)
      .first<{ n: number }>()) as { n: number };
    if (count.n >= MAX_PUSH_SUBSCRIPTIONS) {
      return { kind: "too_many" };
    }
  }
  const id = existing.kind === "found" ? existing.row.id : deps.newId();
  const sealed = await sealCredential(
    deps.keyring,
    context(id, input.workspaceId, "push_subscription"),
    JSON.stringify({ endpoint: input.endpoint, p256dh: input.p256dh, auth: input.auth }),
  );
  const now = deps.now();
  await deps.db
    .prepare(
      `INSERT INTO push_subscription (id, workspace_id, user_id, endpoint_hash, sealed_subscription, push_service, device_label, app_origin, vapid_key_id, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (id) DO UPDATE SET
         sealed_subscription = excluded.sealed_subscription, device_label = excluded.device_label,
         app_origin = excluded.app_origin, vapid_key_id = excluded.vapid_key_id,
         consecutive_failures = 0, last_failure_at = NULL`,
    )
    .bind(
      id,
      input.workspaceId,
      input.userId,
      hash,
      sealed,
      new URL(input.endpoint).host,
      input.deviceLabel,
      input.appOrigin,
      input.vapidKeyId,
      now,
    )
    .run();
  return { kind: "saved", id };
}

/** Whether a row of this workspace was removed. Another workspace's id removes nothing. */
export async function removeSubscription(
  db: D1Database,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM push_subscription WHERE workspace_id = ? AND id = ?")
    .bind(workspaceId, id)
    .run();
  return result.meta.changes > 0;
}

/** A subscription ready to send to: plaintext held for one delivery, never stored. */
export interface OpenSubscription {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly appOrigin: string;
  readonly vapidKeyId: string;
}

interface SealedSubscriptionRow {
  readonly id: string;
  readonly sealed_subscription: string;
  readonly app_origin: string;
  readonly vapid_key_id: string;
}

function isSubscriptionJson(
  value: unknown,
): value is { endpoint: string; p256dh: string; auth: string } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.endpoint === "string" &&
    typeof record.p256dh === "string" &&
    typeof record.auth === "string"
  );
}

/**
 * The workspace's subscriptions, optionally only one. A row that does not
 * open (another key version, a tampered value) is left out, never sent to.
 */
export async function openSubscriptions(
  db: D1Database,
  keyring: Keyring<"credential">,
  workspaceId: string,
  onlyId?: string,
): Promise<readonly OpenSubscription[]> {
  const statement =
    onlyId === undefined
      ? db
          .prepare(
            "SELECT id, sealed_subscription, app_origin, vapid_key_id FROM push_subscription WHERE workspace_id = ? ORDER BY id LIMIT ?",
          )
          .bind(workspaceId, MAX_PUSH_SUBSCRIPTIONS)
      : db
          .prepare(
            "SELECT id, sealed_subscription, app_origin, vapid_key_id FROM push_subscription WHERE workspace_id = ? AND id = ?",
          )
          .bind(workspaceId, onlyId);
  const { results } = await statement.all<SealedSubscriptionRow>();
  const opened: OpenSubscription[] = [];
  for (const row of results) {
    const result = await openCredential(
      keyring,
      context(row.id, workspaceId, "push_subscription"),
      row.sealed_subscription,
    );
    if (result.kind !== "ok") {
      continue;
    }
    const parsed = safeJsonParse(result.plaintext);
    if (!parsed.ok || !isSubscriptionJson(parsed.value)) {
      continue;
    }
    opened.push({
      id: row.id,
      endpoint: parsed.value.endpoint,
      p256dh: parsed.value.p256dh,
      auth: parsed.value.auth,
      appOrigin: row.app_origin,
      vapidKeyId: row.vapid_key_id,
    });
  }
  return opened;
}

/** After an attempt: a success clears the failure count, a gone subscription is deleted. */
export async function recordPushOutcome(
  db: D1Database,
  workspaceId: string,
  id: string,
  outcome: "delivered" | "failed" | "gone",
  now: string,
): Promise<void> {
  if (outcome === "gone") {
    await removeSubscription(db, workspaceId, id);
    return;
  }
  const statement =
    outcome === "delivered"
      ? "UPDATE push_subscription SET last_success_at = ?, consecutive_failures = 0 WHERE workspace_id = ? AND id = ?"
      : "UPDATE push_subscription SET last_failure_at = ?, consecutive_failures = consecutive_failures + 1 WHERE workspace_id = ? AND id = ?";
  await db.prepare(statement).bind(now, workspaceId, id).run();
}

/** What Settings shows of the webhook: its host and health, never its path or secret. */
export interface WebhookSummary {
  readonly host: string;
  readonly state: "active" | "disabled";
  readonly disabledReason: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastStatus: number | null;
  readonly lastSuccessAt: string | null;
  readonly createdAt: string;
}

interface WebhookSummaryRow {
  readonly url_host: string;
  readonly state: string;
  readonly disabled_reason: string | null;
  readonly last_attempt_at: string | null;
  readonly last_status: number | null;
  readonly last_success_at: string | null;
  readonly created_at: string;
}

export async function readWebhookSummary(
  db: D1Database,
  workspaceId: string,
): Promise<WebhookSummary | null> {
  const found = await atMostOne<WebhookSummaryRow>(
    db
      .prepare(
        `SELECT url_host, state, disabled_reason, last_attempt_at, last_status, last_success_at, created_at
           FROM notification_webhook WHERE workspace_id = ?`,
      )
      .bind(workspaceId),
  );
  if (found.kind === "absent") {
    return null;
  }
  const row = found.row;
  return {
    host: row.url_host,
    // 0024's CHECK allows exactly these two values.
    state: row.state as WebhookSummary["state"],
    disabledReason: row.disabled_reason,
    lastAttemptAt: row.last_attempt_at,
    lastStatus: row.last_status,
    lastSuccessAt: row.last_success_at,
    createdAt: row.created_at,
  };
}

/**
 * Saves the URL. A new webhook gets a new secret, returned once; replacing
 * the URL of an existing one keeps its secret, so the receiver keeps
 * verifying, and returns null for it.
 */
export async function saveWebhook(
  deps: StoreDeps,
  input: { readonly workspaceId: string; readonly url: URL; readonly appOrigin: string },
): Promise<{ readonly secret: string | null }> {
  const existing = await atMostOne<{ id: string }>(
    deps.db
      .prepare("SELECT id FROM notification_webhook WHERE workspace_id = ?")
      .bind(input.workspaceId),
  );
  const now = deps.now();
  const sealedUrl = (id: string) =>
    sealCredential(
      deps.keyring,
      context(id, input.workspaceId, "notification_webhook_url"),
      input.url.href,
    );
  if (existing.kind === "found") {
    const id = existing.row.id;
    await deps.db
      .prepare(
        `UPDATE notification_webhook SET sealed_url = ?, url_host = ?, app_origin = ?, state = 'active',
           disabled_reason = NULL, consecutive_failures = 0, updated_at = ? WHERE workspace_id = ? AND id = ?`,
      )
      .bind(await sealedUrl(id), input.url.host, input.appOrigin, now, input.workspaceId, id)
      .run();
    return { secret: null };
  }
  const id = deps.newId();
  const secret = newWebhookSecret();
  await deps.db
    .prepare(
      `INSERT INTO notification_webhook (id, workspace_id, sealed_url, url_host, sealed_secret, app_origin, state, created_at, updated_at)
         VALUES (?,?,?,?,?,?,'active',?,?)`,
    )
    .bind(
      id,
      input.workspaceId,
      await sealedUrl(id),
      input.url.host,
      await sealCredential(
        deps.keyring,
        context(id, input.workspaceId, "notification_webhook_secret"),
        secret,
      ),
      input.appOrigin,
      now,
      now,
    )
    .run();
  return { secret };
}

/** A new secret for the existing webhook, returned once; null when there is none. */
export async function rotateWebhookSecret(
  deps: StoreDeps,
  workspaceId: string,
): Promise<string | null> {
  const existing = await atMostOne<{ id: string }>(
    deps.db.prepare("SELECT id FROM notification_webhook WHERE workspace_id = ?").bind(workspaceId),
  );
  if (existing.kind === "absent") {
    return null;
  }
  const secret = newWebhookSecret();
  await deps.db
    .prepare(
      "UPDATE notification_webhook SET sealed_secret = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
    )
    .bind(
      await sealCredential(
        deps.keyring,
        context(existing.row.id, workspaceId, "notification_webhook_secret"),
        secret,
      ),
      deps.now(),
      workspaceId,
      existing.row.id,
    )
    .run();
  return secret;
}

export async function removeWebhook(db: D1Database, workspaceId: string): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM notification_webhook WHERE workspace_id = ?")
    .bind(workspaceId)
    .run();
  return result.meta.changes > 0;
}

export interface OpenWebhook {
  readonly id: string;
  readonly url: string;
  readonly key: Uint8Array;
  readonly appOrigin: string;
  readonly state: "active" | "disabled";
}

interface SealedWebhookRow {
  readonly id: string;
  readonly sealed_url: string;
  readonly sealed_secret: string;
  readonly app_origin: string;
  readonly state: string;
}

/** The webhook with its URL and key opened, or null when there is none or it does not open. */
export async function openWebhook(
  db: D1Database,
  keyring: Keyring<"credential">,
  workspaceId: string,
): Promise<OpenWebhook | null> {
  const found = await atMostOne<SealedWebhookRow>(
    db
      .prepare(
        "SELECT id, sealed_url, sealed_secret, app_origin, state FROM notification_webhook WHERE workspace_id = ?",
      )
      .bind(workspaceId),
  );
  if (found.kind === "absent") {
    return null;
  }
  const row = found.row;
  const url = await openCredential(
    keyring,
    context(row.id, workspaceId, "notification_webhook_url"),
    row.sealed_url,
  );
  const secret = await openCredential(
    keyring,
    context(row.id, workspaceId, "notification_webhook_secret"),
    row.sealed_secret,
  );
  if (url.kind !== "ok" || secret.kind !== "ok") {
    return null;
  }
  const key = secretKeyBytes(secret.plaintext);
  if (key === null) {
    return null;
  }
  return {
    id: row.id,
    url: url.plaintext,
    key,
    appOrigin: row.app_origin,
    state: row.state as OpenWebhook["state"],
  };
}

/** Disabled after this many deliveries in a row were refused for good. */
export const WEBHOOK_DISABLE_AFTER = 20;

export async function recordWebhookOutcome(
  db: D1Database,
  workspaceId: string,
  id: string,
  outcome: {
    readonly kind: "delivered" | "permanent" | "transient";
    readonly status: number | null;
  },
  now: string,
): Promise<void> {
  if (outcome.kind === "delivered") {
    await db
      .prepare(
        `UPDATE notification_webhook SET last_attempt_at = ?, last_status = ?, last_success_at = ?, consecutive_failures = 0
           WHERE workspace_id = ? AND id = ?`,
      )
      .bind(now, outcome.status, now, workspaceId, id)
      .run();
    return;
  }
  if (outcome.kind === "transient") {
    await db
      .prepare(
        "UPDATE notification_webhook SET last_attempt_at = ?, last_status = ? WHERE workspace_id = ? AND id = ?",
      )
      .bind(now, outcome.status, workspaceId, id)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE notification_webhook SET last_attempt_at = ?, last_status = ?,
         consecutive_failures = consecutive_failures + 1,
         state = CASE WHEN consecutive_failures + 1 >= ? THEN 'disabled' ELSE state END,
         disabled_reason = CASE WHEN consecutive_failures + 1 >= ? THEN 'refused' ELSE disabled_reason END
         WHERE workspace_id = ? AND id = ?`,
    )
    .bind(now, outcome.status, WEBHOOK_DISABLE_AFTER, WEBHOOK_DISABLE_AFTER, workspaceId, id)
    .run();
}
