/**
 * Settings, Notifications (record 17): this browser's notifications, which
 * changes notify on each channel, the browsers that receive them, and the
 * workspace's one webhook. Permission is asked only from the "Turn on"
 * click. The webhook's URL is never shown back, only its host; its signing
 * secret is shown once, in the answer that made it.
 */

import type {
  NotificationPreferences,
  NotificationSettings,
  NotificationsResult,
  TestResult,
} from "@oncue/client";
import { useCallback, useEffect, useState } from "react";
import { GROUP, NEUTRAL_BUTTON, ROW_ACTION } from "@/components/ui/button-classes";
import {
  readNotifications,
  removePushSubscription,
  removeWebhookUrl,
  rotateWebhookSecret,
  savePreferences,
  saveWebhookUrl,
  testPush,
  testWebhook,
} from "@/lib/api/notifications";
import { disableBrowserPush, enableBrowserPush, thisDeviceId } from "./enable";
import { notificationPermission, type PushEnvironment, pushSupport } from "./push-client";

export interface NotificationsApi {
  readonly read: typeof readNotifications;
  readonly savePreferences: typeof savePreferences;
  readonly removeDevice: typeof removePushSubscription;
  readonly saveWebhook: typeof saveWebhookUrl;
  readonly removeWebhook: typeof removeWebhookUrl;
  readonly rotateSecret: typeof rotateWebhookSecret;
  readonly testPush: typeof testPush;
  readonly testWebhook: typeof testWebhook;
  readonly enable: typeof enableBrowserPush;
  readonly disable: typeof disableBrowserPush;
  readonly thisDevice: typeof thisDeviceId;
}

const REAL_API: NotificationsApi = {
  read: readNotifications,
  savePreferences,
  removeDevice: removePushSubscription,
  saveWebhook: saveWebhookUrl,
  removeWebhook: removeWebhookUrl,
  rotateSecret: rotateWebhookSecret,
  testPush,
  testWebhook,
  enable: enableBrowserPush,
  disable: disableBrowserPush,
  thisDevice: thisDeviceId,
};

export interface NotificationsSectionProps {
  readonly api?: NotificationsApi;
  /** Tests pass a fake browser; the page uses the real one. */
  readonly env?: PushEnvironment;
}

const REFUSALS: Record<string, string> = {
  url_not_https: "Use an https:// address.",
  url_address: "Use a host name, not an IP address.",
  url_internal_name: "That name doesn't reach a public service.",
  url_own_host: "That's OnCue's own address.",
  url_port: "Use the standard https port.",
  url_credentials: "Leave the user name and password out of the address.",
  url_not_a_url: "That isn't a web address.",
  url_too_long: "That address is too long.",
  too_many_devices: "Ten browsers already receive notifications. Remove one first.",
  push_not_configured: "This deployment can't send browser notifications.",
};

function refusal(result: NotificationsResult): string | null {
  if (result.kind === "read") {
    return null;
  }
  if (result.kind === "refused") {
    return REFUSALS[result.reason] ?? "OnCue couldn't save that.";
  }
  return result.kind === "denied"
    ? "You're signed out. Sign in again."
    : "OnCue couldn't reach the server. Try again.";
}

function testLine(result: TestResult): string {
  if (result.kind === "failed") {
    return "The test couldn't be sent.";
  }
  if (result.outcome === "delivered") {
    return "Sent. It should arrive in a moment.";
  }
  return result.status === null
    ? "The test didn't reach it."
    : `The test was answered with ${result.status}.`;
}

function when(iso: string | null): string {
  return iso === null ? "never" : new Date(iso).toLocaleString();
}

const ROWS: ReadonlyArray<{ key: "needsYou" | "finished"; name: string; what: string }> = [
  {
    key: "needsYou",
    name: "Needs you",
    what: "Approvals, questions, and stopped runs.",
  },
  {
    key: "finished",
    name: "Finished",
    what: "A run ended.",
  },
];

export function NotificationsSection({ api = REAL_API, env }: NotificationsSectionProps) {
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [status, setStatus] = useState<"loading" | "failed" | "ready">("loading");
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [line, setLine] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const support = pushSupport(env);
  const [permission, setPermission] = useState(() => notificationPermission(env));

  const apply = useCallback(
    (result: NotificationsResult): boolean => {
      if (result.kind === "read") {
        setSettings(result.settings);
        setStatus("ready");
        if (result.secret !== null) {
          setSecret(result.secret);
        }
        void api.thisDevice(result.settings.push.devices, env).then(setDeviceId);
        return true;
      }
      setLine(refusal(result));
      return false;
    },
    [api, env],
  );

  useEffect(() => {
    void api.read().then((result) => {
      if (result.kind !== "read") {
        setStatus("failed");
        return;
      }
      apply(result);
    });
  }, [api, apply]);

  const run = (work: () => Promise<void>) => {
    if (busy) {
      return;
    }
    setBusy(true);
    setLine(null);
    void work().finally(() => setBusy(false));
  };

  const turnOn = () =>
    run(async () => {
      const key = settings?.push.publicKey;
      if (key === null || key === undefined) {
        return;
      }
      const result = await api.enable(key, env);
      setPermission(notificationPermission(env));
      if (result.kind === "on") {
        apply(result.result);
      } else {
        setLine(
          result.kind === "denied"
            ? "The browser didn't allow notifications. You can allow them in its site settings."
            : "This browser couldn't subscribe. Try again.",
        );
      }
    });

  const turnOff = (id: string) =>
    run(async () => {
      apply(await api.disable(id, env));
    });

  const setPreference = (
    channel: "push" | "webhook",
    key: "needsYou" | "finished",
    value: boolean,
  ) =>
    run(async () => {
      if (settings === null) {
        return;
      }
      const next: NotificationPreferences = {
        ...settings.preferences,
        [channel]: { ...settings.preferences[channel], [key]: value },
      };
      apply(await api.savePreferences(next));
    });

  const saveUrl = () =>
    run(async () => {
      if (apply(await api.saveWebhook(url.trim()))) {
        setUrl("");
        setReplacing(false);
      }
    });

  const sendTest = (send: () => Promise<TestResult>) =>
    run(async () => {
      setLine(testLine(await send()));
      apply(await api.read());
    });

  const rotate = () =>
    run(async () => {
      const next = await api.rotateSecret();
      if (next === null) {
        setLine("OnCue couldn't make a new secret. Try again.");
      } else {
        setSecret(next);
      }
    });

  return (
    <div className="h-full overflow-y-auto px-4 pt-12 pb-10 sm:px-8">
      <div className="mx-auto max-w-[760px]">
        <h1 className="font-semibold text-[20px] text-text tracking-tight">Notifications</h1>

        {settings === null ? (
          <p className="mt-6 text-[13px] text-muted-foreground" data-testid="notifications-loading">
            {status === "failed" ? "Could not read these settings." : "Loading…"}
          </p>
        ) : (
          <>
            <h2 className="mt-8 font-medium text-[14px] text-text">This browser</h2>
            <div className={`${GROUP} mt-3 px-4 py-3`} data-testid="notifications-browser">
              {!settings.push.configured ? (
                <p className="text-[13px] text-muted-foreground">
                  Browser notifications are not set up on this deployment.
                </p>
              ) : support === "needs_install" ? (
                <p className="text-[13px] text-muted-foreground">
                  Add OnCue to your Home Screen, then turn notifications on from there.
                </p>
              ) : support === "unsupported" ? (
                <p className="text-[13px] text-muted-foreground">
                  This browser can't receive notifications.
                </p>
              ) : deviceId !== null ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-[13px] text-text" data-testid="notifications-browser-on">
                    On
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={NEUTRAL_BUTTON}
                      disabled={busy}
                      data-testid="notifications-test-push"
                      onClick={() => sendTest(() => api.testPush(deviceId))}
                    >
                      Send a test
                    </button>
                    <button
                      type="button"
                      className={NEUTRAL_BUTTON}
                      disabled={busy}
                      onClick={() => turnOff(deviceId)}
                    >
                      Turn off
                    </button>
                  </div>
                </div>
              ) : permission === "denied" ? (
                <p className="text-[13px] text-muted-foreground">
                  Blocked in this browser's site settings.
                </p>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-[13px] text-muted-foreground">Off</p>
                  <button
                    type="button"
                    className={NEUTRAL_BUTTON}
                    disabled={busy}
                    data-testid="notifications-turn-on"
                    onClick={turnOn}
                  >
                    Turn on
                  </button>
                </div>
              )}
            </div>

            <h2 className="mt-8 font-medium text-[14px] text-text">Notify me</h2>
            <div className={`${GROUP} mt-3 divide-y divide-border`}>
              <div className="flex items-center gap-3 px-4 py-2 text-[12px] text-faint">
                <span className="flex-1" />
                <span className="w-16 text-center">Browser</span>
                <span className="w-16 text-center">Webhook</span>
              </div>
              {ROWS.map((row) => (
                <div key={row.key} className="flex items-center gap-3 px-4 py-3">
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] text-text">{row.name}</span>
                    <span className="block text-[12px] text-faint">{row.what}</span>
                  </span>
                  {(["push", "webhook"] as const).map((channel) => (
                    <span key={channel} className="flex w-16 justify-center">
                      <input
                        type="checkbox"
                        aria-label={`${row.name}, ${channel === "push" ? "browser" : "webhook"}`}
                        data-testid={`notifications-${channel}-${row.key}`}
                        checked={settings.preferences[channel][row.key]}
                        disabled={busy}
                        onChange={(event) => setPreference(channel, row.key, event.target.checked)}
                        className="size-4"
                      />
                    </span>
                  ))}
                </div>
              ))}
            </div>

            {settings.push.devices.length === 0 ? null : (
              <>
                <h2 className="mt-8 font-medium text-[14px] text-text">Browsers</h2>
                <div
                  className={`${GROUP} mt-3 divide-y divide-border`}
                  data-testid="notifications-devices"
                >
                  {settings.push.devices.map((device) => (
                    <div key={device.id} className="flex items-center gap-3 px-4 py-3">
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13px] text-text">
                          {device.deviceLabel}
                          {device.id === deviceId ? " (this browser)" : ""}
                        </span>
                        <span className="block text-[12px] text-faint">
                          Added {when(device.createdAt)}, last delivered{" "}
                          {when(device.lastSuccessAt)}
                        </span>
                      </span>
                      <button
                        type="button"
                        className={ROW_ACTION}
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            apply(
                              device.id === deviceId
                                ? await api.disable(device.id, env)
                                : await api.removeDevice(device.id),
                            );
                          })
                        }
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}

            <h2 className="mt-8 font-medium text-[14px] text-text">Webhook</h2>
            <div className={`${GROUP} mt-3 px-4 py-3`} data-testid="notifications-webhook">
              {settings.webhook !== null && !replacing ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="min-w-0">
                    <span
                      className="block text-[13px] text-text"
                      data-testid="notifications-webhook-host"
                    >
                      {settings.webhook.host}
                    </span>
                    <span className="block text-[12px] text-faint">
                      {settings.webhook.state === "disabled"
                        ? "Turned off after refused deliveries. Replace the address to turn it on."
                        : settings.webhook.lastAttemptAt === null
                          ? "Nothing sent yet."
                          : `Last delivery ${when(settings.webhook.lastAttemptAt)}: ${settings.webhook.lastStatus ?? "no answer"}.`}
                    </span>
                  </span>
                  <span className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      className={ROW_ACTION}
                      disabled={busy}
                      data-testid="notifications-test-webhook"
                      onClick={() => sendTest(api.testWebhook)}
                    >
                      Send a test
                    </button>
                    <button
                      type="button"
                      className={ROW_ACTION}
                      disabled={busy}
                      onClick={() => setReplacing(true)}
                    >
                      Replace address
                    </button>
                    <button type="button" className={ROW_ACTION} disabled={busy} onClick={rotate}>
                      New secret
                    </button>
                    <button
                      type="button"
                      className={ROW_ACTION}
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          if (apply(await api.removeWebhook())) {
                            setSecret(null);
                          }
                        })
                      }
                    >
                      Remove
                    </button>
                  </span>
                </div>
              ) : (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    saveUrl();
                  }}
                >
                  <label htmlFor="notifications-webhook-url" className="sr-only">
                    Webhook address
                  </label>
                  <input
                    id="notifications-webhook-url"
                    data-testid="notifications-webhook-url"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    placeholder="https://hooks.example.com/…"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    className="min-w-0 flex-1 rounded-lg border border-border bg-transparent px-3 py-2 text-[13px] text-text"
                  />
                  <button
                    type="submit"
                    className={NEUTRAL_BUTTON}
                    disabled={busy || url.trim().length === 0}
                    data-testid="notifications-webhook-save"
                  >
                    Save
                  </button>
                  {replacing ? (
                    <button
                      type="button"
                      className={ROW_ACTION}
                      onClick={() => setReplacing(false)}
                    >
                      Cancel
                    </button>
                  ) : null}
                </form>
              )}
            </div>
            {secret === null ? null : (
              <div className={`${GROUP} mt-3 px-4 py-3`} data-testid="notifications-secret">
                <p className="text-[13px] text-text">
                  Signing secret. Copy it now; OnCue won't show it again.
                </p>
                <code
                  className="mt-2 block select-all break-all text-[12px] text-text"
                  data-testid="notifications-secret-value"
                >
                  {secret}
                </code>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    className={ROW_ACTION}
                    onClick={() =>
                      void navigator.clipboard?.writeText(secret).catch(() => undefined)
                    }
                  >
                    Copy
                  </button>
                  <button type="button" className={ROW_ACTION} onClick={() => setSecret(null)}>
                    Done
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {line === null ? null : (
          <p
            role="status"
            className="mt-3 text-[13px] text-muted-foreground"
            data-testid="notifications-line"
          >
            {line}
          </p>
        )}
      </div>
    </div>
  );
}
