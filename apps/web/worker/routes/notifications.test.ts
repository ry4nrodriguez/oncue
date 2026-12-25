import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveUserId, deriveWorkspaceId } from "../auth/register";
import { createClerkDouble } from "../test/clerk-double";
import { browserKeys, recordingFetch } from "../test/notification-fixtures";
import {
  handleNotifications,
  matchNotificationsRoute,
  type NotificationsDeps,
} from "./notifications";

const ORIGIN = "https://oncue.example.com";
const NOW = "2026-11-21T00:00:00.000Z";

async function seedWorkspace(subject: string): Promise<string> {
  const userId = await deriveUserId(subject);
  const workspaceId = await deriveWorkspaceId(subject);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(userId, NOW, NOW),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(workspaceId, userId, NOW, NOW),
  ]);
  return workspaceId;
}

async function setup(subject: string, overrides: Partial<Env> = {}) {
  const double = await createClerkDouble();
  const workspaceId = await seedWorkspace(subject);
  const routeEnv = {
    ...env,
    CLERK_JWT_KEY: double.jwtKey,
    ONCUE_USER_ALLOWLIST: subject,
    ONCUE_ENV: "hosted",
    ...overrides,
  } as unknown as Env;
  const cache = createAllowlistCache();
  const recorder = recordingFetch([200]);
  let counter = 0;
  const deps: NotificationsDeps = {
    now: () => NOW,
    newId: () => {
      counter += 1;
      return `ntf_${subject}_${counter}`;
    },
    fetch: recorder.fetch,
  };
  async function call(path: string, method: string, body?: unknown) {
    const authed = await double.requestAs(subject, `${ORIGIN}${path}`);
    const route = matchNotificationsRoute(path, method);
    if (route === null) {
      throw new Error(`no route for ${method} ${path}`);
    }
    return handleNotifications(
      route,
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { cookie: authed.headers.get("cookie") ?? "", "content-type": "application/json" },
        body: body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body),
      }),
      routeEnv,
      cache,
      deps,
    );
  }
  return { workspaceId, call, recorder, routeEnv, cache, double };
}

async function subscriptionBody(endpoint = "https://fcm.googleapis.com/fcm/send/route") {
  const keys = await browserKeys();
  return {
    subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
    deviceLabel: "Chrome on macOS",
  };
}

describe("matchNotificationsRoute", () => {
  it("names each route and nothing else", () => {
    expect(matchNotificationsRoute("/api/notifications", "GET")).toEqual({ kind: "read" });
    expect(matchNotificationsRoute("/api/notifications/preferences", "PUT")).toEqual({
      kind: "preferences",
    });
    expect(matchNotificationsRoute("/api/notifications/push-subscriptions", "POST")).toEqual({
      kind: "subscribe",
    });
    expect(
      matchNotificationsRoute("/api/notifications/push-subscriptions/ntf_1", "DELETE"),
    ).toEqual({
      kind: "unsubscribe",
      id: "ntf_1",
    });
    expect(
      matchNotificationsRoute("/api/notifications/push-subscriptions/ntf_1/test", "POST"),
    ).toEqual({
      kind: "test_push",
      id: "ntf_1",
    });
    expect(matchNotificationsRoute("/api/notifications/webhook", "PUT")).toEqual({
      kind: "save_webhook",
    });
    expect(matchNotificationsRoute("/api/notifications/webhook/rotate-secret", "POST")).toEqual({
      kind: "rotate_secret",
    });
    expect(matchNotificationsRoute("/api/notifications/webhook/test", "POST")).toEqual({
      kind: "test_webhook",
    });
    expect(matchNotificationsRoute("/api/notifications/webhook", "DELETE")).toEqual({
      kind: "remove_webhook",
    });
    for (const [path, method] of [
      ["/api/notifications", "POST"],
      ["/api/notifications/push-subscriptions/ntf_1", "GET"],
      ["/api/notifications/push-subscriptions/ntf_1/test", "GET"],
      ["/api/notifications/push-subscriptions/ntf_1/other", "POST"],
      ["/api/notifications/push-subscriptions/a%2Fb", "DELETE"],
      ["/api/notifications/push-subscriptions/", "DELETE"],
      ["/api/elsewhere", "GET"],
    ] as const) {
      expect(matchNotificationsRoute(path, method)).toBeNull();
    }
  });
});

describe("handleNotifications", () => {
  it("answers 401 without a session and 403 off the allowlist", async () => {
    const { routeEnv, cache, double } = await setup("user_ntf_auth");
    expect(
      (
        await handleNotifications(
          { kind: "read" },
          new Request(`${ORIGIN}/api/notifications`),
          routeEnv,
          cache,
        )
      ).status,
    ).toBe(401);
    const stranger = await double.requestAs("user_ntf_stranger", `${ORIGIN}/api/notifications`);
    const refused = await handleNotifications(
      { kind: "read" },
      new Request(`${ORIGIN}/api/notifications`, {
        headers: { cookie: stranger.headers.get("cookie") ?? "" },
      }),
      routeEnv,
      cache,
    );
    expect(refused.status).toBe(403);
  });

  it("reads the defaults and the public key, and saves preferences", async () => {
    const { call } = await setup("user_ntf_read");
    const read = (await (await call("/api/notifications", "GET")).json()) as {
      push: { configured: boolean; publicKey: string; devices: unknown[] };
      preferences: unknown;
      webhook: unknown;
    };
    expect(read.push.configured).toBe(true);
    expect(read.push.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(read.push.devices).toEqual([]);
    expect(read.preferences).toEqual({
      push: { needsYou: true, finished: false },
      webhook: { needsYou: true, finished: false },
    });
    expect(read.webhook).toBeNull();
    const saved = await call("/api/notifications/preferences", "PUT", {
      push: { needsYou: true, finished: true },
      webhook: { needsYou: false, finished: false },
    });
    expect(((await saved.json()) as { preferences: unknown }).preferences).toEqual({
      push: { needsYou: true, finished: true },
      webhook: { needsYou: false, finished: false },
    });
    for (const bad of [
      { push: { needsYou: true } },
      { push: "yes", webhook: {} },
      "not json",
      null,
    ]) {
      expect((await call("/api/notifications/preferences", "PUT", bad)).status).toBe(400);
    }
  });

  it("says push is off when the deployment has no VAPID key", async () => {
    const { call } = await setup("user_ntf_novapid", {
      ONCUE_VAPID_PRIVATE_KEY: "",
    } as Partial<Env>);
    const read = (await (await call("/api/notifications", "GET")).json()) as {
      push: { configured: boolean; publicKey: string | null };
    };
    expect(read.push).toMatchObject({ configured: false, publicKey: null });
    const subscribe = await call(
      "/api/notifications/push-subscriptions",
      "POST",
      await subscriptionBody(),
    );
    expect(subscribe.status).toBe(409);
    expect((await call("/api/notifications/push-subscriptions/ntf_x/test", "POST")).status).toBe(
      409,
    );
  });

  it("answers 503 for a sealed change when the deployment has no keyring", async () => {
    const { call } = await setup("user_ntf_nokeys", { ONCUE_BROKER_KEYRING: "" } as Partial<Env>);
    expect(
      (await call("/api/notifications/webhook", "PUT", { url: "https://hooks.example.com/x" }))
        .status,
    ).toBe(503);
  });

  it("subscribes a browser, lists it without its endpoint, tests it, and removes it", async () => {
    const { call, recorder, workspaceId } = await setup("user_ntf_sub");
    const subscribed = await call(
      "/api/notifications/push-subscriptions",
      "POST",
      await subscriptionBody(),
    );
    expect(subscribed.status).toBe(200);
    const answer = (await subscribed.json()) as {
      id: string;
      push: { devices: Array<{ id: string }> };
    };
    expect(answer.push.devices.map((device) => device.id)).toEqual([answer.id]);
    expect(JSON.stringify(answer)).not.toContain("/fcm/send/route");
    const row = await env.DB.prepare(
      "SELECT app_origin, user_id FROM push_subscription WHERE id = ?",
    )
      .bind(answer.id)
      .first<{ app_origin: string; user_id: string }>();
    expect(row?.app_origin).toBe(ORIGIN);
    expect(row?.user_id).toBe(await deriveUserId("user_ntf_sub"));

    const tested = await call(`/api/notifications/push-subscriptions/${answer.id}/test`, "POST");
    expect(await tested.json()).toEqual({ outcome: "delivered", status: 200 });
    expect(recorder.sent.map((request) => request.url)).toEqual([
      "https://fcm.googleapis.com/fcm/send/route",
    ]);
    expect(
      (await call("/api/notifications/push-subscriptions/ntf_missing/test", "POST")).status,
    ).toBe(404);

    expect(
      (await call(`/api/notifications/push-subscriptions/${answer.id}`, "DELETE")).status,
    ).toBe(200);
    expect(
      (await call(`/api/notifications/push-subscriptions/${answer.id}`, "DELETE")).status,
    ).toBe(404);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscription WHERE workspace_id = ?")
        .bind(workspaceId)
        .first(),
    ).toEqual({ n: 0 });
  });

  it("refuses a subscription that is malformed, not a push service, or over the cap", async () => {
    const { call } = await setup("user_ntf_badsub");
    const good = await subscriptionBody();
    const cases: Array<[unknown, string]> = [
      ["not json", "subscription"],
      [{ deviceLabel: "x" }, "subscription"],
      [{ ...good, subscription: { endpoint: 4, keys: good.subscription.keys } }, "subscription"],
      [{ ...good, subscription: { endpoint: good.subscription.endpoint } }, "subscription"],
      [
        { ...good, subscription: { ...good.subscription, keys: { p256dh: 1, auth: "a" } } },
        "subscription",
      ],
      [
        { ...good, subscription: { ...good.subscription, keys: { p256dh: "a", auth: 1 } } },
        "subscription",
      ],
      [{ ...good, deviceLabel: "" }, "device_label"],
      [{ ...good, deviceLabel: 3 }, "device_label"],
      [{ ...good, deviceLabel: "x".repeat(61) }, "device_label"],
      [
        { ...good, subscription: { ...good.subscription, endpoint: "https://evil.example.com/x" } },
        "endpoint_push_service",
      ],
      [
        {
          ...good,
          subscription: {
            ...good.subscription,
            keys: { p256dh: "AAAA", auth: good.subscription.keys.auth },
          },
        },
        "keys",
      ],
      [
        { ...good, subscription: { ...good.subscription, keys: { p256dh: "!!", auth: "!!" } } },
        "keys",
      ],
      [
        {
          ...good,
          subscription: {
            ...good.subscription,
            keys: { p256dh: good.subscription.keys.p256dh, auth: "!!" },
          },
        },
        "keys",
      ],
    ];
    for (const [body, reason] of cases) {
      const answer = await call("/api/notifications/push-subscriptions", "POST", body);
      expect(answer.status).toBe(400);
      expect(await answer.json()).toEqual({ error: "invalid_request", reason });
    }
    for (let index = 0; index < 10; index += 1) {
      expect(
        (
          await call(
            "/api/notifications/push-subscriptions",
            "POST",
            await subscriptionBody(`https://fcm.googleapis.com/fcm/send/c${index}`),
          )
        ).status,
      ).toBe(200);
    }
    const over = await call(
      "/api/notifications/push-subscriptions",
      "POST",
      await subscriptionBody("https://fcm.googleapis.com/fcm/send/over"),
    );
    expect(over.status).toBe(409);
  });

  it("saves a webhook, shows its secret once and its host only, rotates, tests, and removes it", async () => {
    const { call, recorder } = await setup("user_ntf_hook");
    expect((await call("/api/notifications/webhook/rotate-secret", "POST")).status).toBe(404);
    expect((await call("/api/notifications/webhook/test", "POST")).status).toBe(404);
    const saved = await call("/api/notifications/webhook", "PUT", {
      url: "  https://hooks.slack.com/services/T/B/tokenpath  ",
    });
    const answer = (await saved.json()) as { secret: string; webhook: { host: string } };
    expect(answer.secret).toMatch(/^whsec_/);
    expect(answer.webhook.host).toBe("hooks.slack.com");
    expect(JSON.stringify(answer.webhook)).not.toContain("tokenpath");

    const read = await (await call("/api/notifications", "GET")).text();
    expect(read).not.toContain("tokenpath");
    expect(read).not.toContain(answer.secret);

    const again = (await (
      await call("/api/notifications/webhook", "PUT", { url: "https://ntfy.sh/t" })
    ).json()) as {
      secret: string | null;
    };
    expect(again.secret).toBeNull();
    const rotated = (await (
      await call("/api/notifications/webhook/rotate-secret", "POST")
    ).json()) as { secret: string };
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.secret).not.toBe(answer.secret);

    const tested = await call("/api/notifications/webhook/test", "POST");
    expect(await tested.json()).toEqual({ outcome: "delivered", status: 200 });
    expect(recorder.sent.map((request) => request.url)).toEqual(["https://ntfy.sh/t"]);
    const sentBody = JSON.parse(String(recorder.sent[0]?.init.body)) as {
      type: string;
      session: { link: string };
    };
    expect(sentBody.type).toBe("test");
    expect(sentBody.session.link).toBe(`${ORIGIN}/settings/notifications`);

    const removed = (await (await call("/api/notifications/webhook", "DELETE")).json()) as {
      webhook: unknown;
    };
    expect(removed.webhook).toBeNull();
  });

  it("refuses a webhook URL the policy refuses", async () => {
    const { call } = await setup("user_ntf_badhook");
    for (const [url, reason] of [
      ["http://hooks.example.com/x", "url_not_https"],
      ["https://127.0.0.1/x", "url_address"],
      [`${ORIGIN}/api/github/webhook`, "url_own_host"],
    ] as const) {
      const answer = await call("/api/notifications/webhook", "PUT", { url });
      expect(await answer.json()).toEqual({ error: "invalid_request", reason });
    }
    expect(await (await call("/api/notifications/webhook", "PUT", { url: 3 })).json()).toEqual({
      error: "invalid_request",
      reason: "url",
    });
  });
});
