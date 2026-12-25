import type { NotificationSettings, NotificationsResult } from "@oncue/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type NotificationsApi, NotificationsSection } from "./NotificationsSection";
import { DISMISSED_KEY, NotifyLine } from "./NotifyLine";
import type { PushEnvironment } from "./push-client";

const CHROME = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";

function settings(overrides: Partial<NotificationSettings> = {}): NotificationSettings {
  return {
    push: { configured: true, publicKey: "BAECAwQ", devices: [] },
    preferences: {
      push: { needsYou: true, finished: false },
      webhook: { needsYou: true, finished: false },
    },
    webhook: null,
    ...overrides,
  };
}

function read(value: NotificationSettings, secret: string | null = null): NotificationsResult {
  return { kind: "read", settings: value, secret, savedId: null };
}

function browser(permission: NotificationPermission = "default", push = true): PushEnvironment {
  return {
    navigator: { userAgent: CHROME, maxTouchPoints: 0, serviceWorker: {} },
    window: {
      ...(push ? { PushManager: class {}, Notification: { permission } } : {}),
      matchMedia: () => ({ matches: false }),
    },
  } as unknown as PushEnvironment;
}

/** A fake server that remembers the last settings it answered with, as the real one does. */
function api(overrides: Partial<NotificationsApi> = {}): NotificationsApi {
  let current: NotificationsResult = read(settings());
  const remember =
    <A extends unknown[]>(answer: (...args: A) => Promise<NotificationsResult>) =>
    async (...args: A): Promise<NotificationsResult> => {
      const result = await answer(...args);
      if (result.kind === "read") {
        current = { ...result, secret: null };
      }
      return result;
    };
  const base = {
    read: vi.fn(async () => current),
    savePreferences: vi.fn(async (preferences) => read(settings({ preferences }))),
    removeDevice: vi.fn(async () => read(settings())),
    saveWebhook: vi.fn(async () =>
      read(
        settings({
          webhook: {
            host: "hooks.example.com",
            state: "active",
            disabledReason: null,
            lastAttemptAt: null,
            lastStatus: null,
            lastSuccessAt: null,
            createdAt: "2026-11-21T00:00:00.000Z",
          },
        }),
        "whsec_shownonce",
      ),
    ),
    removeWebhook: vi.fn(async () => read(settings())),
    rotateSecret: vi.fn(async () => "whsec_rotated"),
    testPush: vi.fn(async () => ({ kind: "sent" as const, outcome: "delivered", status: 201 })),
    testWebhook: vi.fn(async () => ({ kind: "sent" as const, outcome: "refused", status: 404 })),
    enable: vi.fn(async () => ({
      kind: "on" as const,
      result: read(
        settings({
          push: {
            configured: true,
            publicKey: "BAECAwQ",
            devices: [
              {
                id: "dev_1",
                deviceLabel: "Chrome on macOS",
                pushService: "fcm.googleapis.com",
                endpointHash: "h",
                createdAt: "2026-11-21T00:00:00.000Z",
                lastSuccessAt: null,
                lastFailureAt: null,
              },
            ],
          },
        }),
      ),
    })),
    disable: vi.fn(async () => read(settings())),
    thisDevice: vi.fn(async (devices) => devices[0]?.id ?? null),
  };
  const merged = { ...base, ...overrides };
  return {
    ...merged,
    savePreferences: vi.fn(remember(merged.savePreferences)),
    removeDevice: vi.fn(remember(merged.removeDevice)),
    saveWebhook: vi.fn(remember(merged.saveWebhook)),
    removeWebhook: vi.fn(remember(merged.removeWebhook)),
    disable: vi.fn(remember(merged.disable)),
    enable: vi.fn(async (...args: Parameters<NotificationsApi["enable"]>) => {
      const result = await merged.enable(...args);
      if (result.kind === "on" && result.result.kind === "read") {
        current = result.result;
      }
      return result;
    }),
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(cleanup);

describe("NotificationsSection", () => {
  it("turns this browser on from a click, then offers a test and turning it off", async () => {
    const fake = api();
    render(<NotificationsSection api={fake} env={browser()} />);
    const on = await screen.findByTestId("notifications-turn-on");
    expect(fake.enable).not.toHaveBeenCalled();
    fireEvent.click(on);
    await screen.findByTestId("notifications-browser-on");
    expect(fake.enable).toHaveBeenCalledWith("BAECAwQ", expect.anything());
    expect(screen.getByTestId("notifications-devices").textContent).toContain("(this browser)");
    fireEvent.click(screen.getByTestId("notifications-test-push"));
    await screen.findByText("Sent. It should arrive in a moment.");
    expect(fake.testPush).toHaveBeenCalledWith("dev_1");
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(fake.disable).toHaveBeenCalledWith("dev_1", expect.anything()));
  });

  it("says why it cannot turn on", async () => {
    const denied = api({ enable: vi.fn(async () => ({ kind: "denied" as const })) });
    render(<NotificationsSection api={denied} env={browser()} />);
    fireEvent.click(await screen.findByTestId("notifications-turn-on"));
    await screen.findByText(/didn't allow notifications/);
    cleanup();

    render(<NotificationsSection api={api()} env={browser("denied")} />);
    await screen.findByText(/Blocked in this browser/);
    cleanup();

    render(<NotificationsSection api={api()} env={browser("default", false)} />);
    await screen.findByText(/can't receive notifications/);
    cleanup();

    render(
      <NotificationsSection
        api={api({
          read: vi.fn(async () =>
            read(settings({ push: { configured: false, publicKey: null, devices: [] } })),
          ),
        })}
        env={browser()}
      />,
    );
    await screen.findByText(/not set up on this deployment/);
    cleanup();

    render(
      <NotificationsSection
        api={api({ read: vi.fn(async () => ({ kind: "unreachable" as const })) })}
      />,
    );
    await screen.findByText("Could not read these settings.");
  });

  it("saves a category per channel", async () => {
    const fake = api();
    render(<NotificationsSection api={fake} env={browser()} />);
    const finished = await screen.findByTestId("notifications-push-finished");
    expect((finished as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId("notifications-push-needsYou") as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(finished);
    await waitFor(() =>
      expect(fake.savePreferences).toHaveBeenCalledWith({
        push: { needsYou: true, finished: true },
        webhook: { needsYou: true, finished: false },
      }),
    );
    await waitFor(() =>
      expect((screen.getByTestId("notifications-push-finished") as HTMLInputElement).checked).toBe(
        true,
      ),
    );
  });

  it("saves a webhook, shows its secret once, and tests it", async () => {
    const fake = api();
    render(<NotificationsSection api={fake} env={browser()} />);
    fireEvent.change(await screen.findByTestId("notifications-webhook-url"), {
      target: { value: " https://hooks.example.com/in " },
    });
    fireEvent.click(screen.getByTestId("notifications-webhook-save"));
    await screen.findByTestId("notifications-webhook-host");
    expect(fake.saveWebhook).toHaveBeenCalledWith("https://hooks.example.com/in");
    expect(screen.getByTestId("notifications-secret-value").textContent).toBe("whsec_shownonce");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByTestId("notifications-secret")).toBeNull();
    fireEvent.click(screen.getByTestId("notifications-test-webhook"));
    await screen.findByText("The test was answered with 404.");
    fireEvent.click(screen.getByRole("button", { name: "New secret" }));
    await screen.findByText("whsec_rotated");
  });

  it("says what a refused address needs", async () => {
    const fake = api({
      saveWebhook: vi.fn(async () => ({ kind: "refused" as const, reason: "url_not_https" })),
    });
    render(<NotificationsSection api={fake} env={browser()} />);
    fireEvent.change(await screen.findByTestId("notifications-webhook-url"), {
      target: { value: "http://hooks.example.com" },
    });
    fireEvent.click(screen.getByTestId("notifications-webhook-save"));
    await screen.findByText("Use an https:// address.");
  });
});

describe("NotifyLine", () => {
  const lineApi = () => ({
    read: vi.fn(async () => read(settings())),
    enable: vi.fn(async () => ({ kind: "denied" as const })),
  });

  it("offers notifications once, and never again after Not now", async () => {
    const fake = lineApi();
    render(<NotifyLine env={browser()} api={fake} />);
    await screen.findByTestId("home-notify-line");
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByTestId("home-notify-line")).toBeNull();
    expect(window.localStorage.getItem(DISMISSED_KEY)).toBe("1");
    cleanup();
    render(<NotifyLine env={browser()} api={fake} />);
    await act(async () => undefined);
    expect(screen.queryByTestId("home-notify-line")).toBeNull();
  });

  it("asks the browser only from its Turn on click, then goes away", async () => {
    const fake = lineApi();
    render(<NotifyLine env={browser()} api={fake} />);
    fireEvent.click(await screen.findByTestId("home-notify-line-on"));
    await waitFor(() => expect(screen.queryByTestId("home-notify-line")).toBeNull());
    expect(fake.enable).toHaveBeenCalledWith("BAECAwQ", expect.anything());
  });

  it.each(["granted", "denied"] as const)(
    "never shows once the browser has %s permission",
    async (permission) => {
      const fake = lineApi();
      render(<NotifyLine env={browser(permission)} api={fake} />);
      await act(async () => undefined);
      expect(screen.queryByTestId("home-notify-line")).toBeNull();
      expect(fake.read).not.toHaveBeenCalled();
    },
  );

  it("does not show where push is off for the deployment", async () => {
    render(
      <NotifyLine
        env={browser()}
        api={{
          read: vi.fn(async () =>
            read(settings({ push: { configured: false, publicKey: null, devices: [] } })),
          ),
          enable: vi.fn(),
        }}
      />,
    );
    await act(async () => undefined);
    expect(screen.queryByTestId("home-notify-line")).toBeNull();
  });
});
