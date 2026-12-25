/**
 * The client's copy of the `/api/notifications` contract (record 17): the
 * workspace's categories per channel, its browsers, and its webhook. A
 * defensive parser that never throws, for the answers the app fetches. The webhook's
 * secret appears only in the answer that made it.
 */

export interface ChannelPreferences {
  readonly needsYou: boolean;
  readonly finished: boolean;
}

export interface NotificationPreferences {
  readonly push: ChannelPreferences;
  readonly webhook: ChannelPreferences;
}

export interface PushDevice {
  readonly id: string;
  readonly deviceLabel: string;
  readonly pushService: string;
  readonly endpointHash: string;
  readonly createdAt: string;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
}

export interface WebhookSummary {
  readonly host: string;
  readonly state: "active" | "disabled";
  readonly disabledReason: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastStatus: number | null;
  readonly lastSuccessAt: string | null;
  readonly createdAt: string;
}

export interface NotificationSettings {
  readonly push: {
    readonly configured: boolean;
    readonly publicKey: string | null;
    readonly devices: readonly PushDevice[];
  };
  readonly preferences: NotificationPreferences;
  readonly webhook: WebhookSummary | null;
}

export type NotificationsResult =
  | {
      readonly kind: "read";
      readonly settings: NotificationSettings;
      /** Present only when this answer made a new webhook or a new secret. */
      readonly secret: string | null;
      /** The subscription this answer saved, when it saved one. */
      readonly savedId: string | null;
    }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChannel(value: unknown): value is ChannelPreferences {
  return (
    isRecord(value) && typeof value.needsYou === "boolean" && typeof value.finished === "boolean"
  );
}

function stringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isDevice(value: unknown): value is PushDevice {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.deviceLabel === "string" &&
    typeof value.pushService === "string" &&
    typeof value.endpointHash === "string" &&
    typeof value.createdAt === "string" &&
    stringOrNull(value.lastSuccessAt) &&
    stringOrNull(value.lastFailureAt)
  );
}

function isWebhook(value: unknown): value is WebhookSummary {
  return (
    isRecord(value) &&
    typeof value.host === "string" &&
    (value.state === "active" || value.state === "disabled") &&
    stringOrNull(value.disabledReason) &&
    stringOrNull(value.lastAttemptAt) &&
    (value.lastStatus === null || typeof value.lastStatus === "number") &&
    stringOrNull(value.lastSuccessAt) &&
    typeof value.createdAt === "string"
  );
}

/** Pure. Never throws. A body it cannot read is unreachable. */
export function parseNotificationsResponse(status: number, body: unknown): NotificationsResult {
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  if (!isRecord(body)) {
    return { kind: "unreachable" };
  }
  if (status !== 200) {
    const reason =
      typeof body.reason === "string"
        ? body.reason
        : typeof body.error === "string"
          ? body.error
          : null;
    return reason === null ? { kind: "unreachable" } : { kind: "refused", reason };
  }
  const push = body.push;
  const preferences = body.preferences;
  if (
    !isRecord(push) ||
    typeof push.configured !== "boolean" ||
    !stringOrNull(push.publicKey) ||
    !Array.isArray(push.devices) ||
    !push.devices.every(isDevice) ||
    !isRecord(preferences) ||
    !isChannel(preferences.push) ||
    !isChannel(preferences.webhook) ||
    !(body.webhook === null || isWebhook(body.webhook))
  ) {
    return { kind: "unreachable" };
  }
  return {
    kind: "read",
    settings: {
      push: { configured: push.configured, publicKey: push.publicKey, devices: push.devices },
      preferences: { push: preferences.push, webhook: preferences.webhook },
      webhook: body.webhook,
    },
    secret: typeof body.secret === "string" ? body.secret : null,
    savedId: typeof body.id === "string" ? body.id : null,
  };
}

export type TestResult =
  | { readonly kind: "sent"; readonly outcome: string; readonly status: number | null }
  | { readonly kind: "failed" };

/** A test send's answer (`POST .../test`). Pure. Never throws: anything but a 200 with an outcome failed. */
export function parseNotificationTestResponse(status: number, body: unknown): TestResult {
  if (status !== 200 || !isRecord(body) || typeof body.outcome !== "string") {
    return { kind: "failed" };
  }
  return {
    kind: "sent",
    outcome: body.outcome,
    status: typeof body.status === "number" ? body.status : null,
  };
}

/**
 * The webhook's new signing secret (`POST /api/notifications/webhook/rotate-secret`),
 * or null when there is no webhook or the call failed. The secret is shown
 * once to the person and kept nowhere by the app. Pure.
 */
export function parseRotatedSecretResponse(status: number, body: unknown): string | null {
  return status === 200 && isRecord(body) && typeof body.secret === "string" ? body.secret : null;
}
