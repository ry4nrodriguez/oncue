import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { decodeBase64Url } from "../base64url";
import type { Keyring } from "../broker/envelope";
import {
  browserKeys,
  NOW,
  recordingFetch,
  type SentRequest,
  seedWorkspace,
  testKeyring,
  testVapid,
} from "../test/notification-fixtures";
import {
  type DeliveryDeps,
  deliverNotification,
  type OutgoingNotification,
  sendPush,
  sendWebhook,
  TARGET_TIMEOUT_MS,
  testFacts,
} from "./deliver";
import {
  listDevices,
  openSubscriptions,
  openWebhook,
  readWebhookSummary,
  saveSubscription,
  saveWebhook,
  writePreferences,
} from "./store";
import type { VapidKeys } from "./web-push";

let keyring: Keyring<"credential">;
let vapid: VapidKeys;
let counter = 0;

function deps(fetch: DeliveryDeps["fetch"], overrides: Partial<DeliveryDeps> = {}): DeliveryDeps {
  return {
    db: env.DB,
    keyring,
    vapid,
    fetch,
    nowMs: () => Date.parse(NOW),
    environment: "hosted",
    release: "test",
    ...overrides,
  };
}

function storeDeps() {
  return {
    db: env.DB,
    keyring,
    now: () => NOW,
    newId: () => {
      counter += 1;
      return `dlv_${counter}`;
    },
  };
}

async function subscribe(workspaceId: string, endpoint: string, vapidKeyId = vapid.keyId) {
  const keys = await browserKeys();
  const saved = await saveSubscription(storeDeps(), {
    workspaceId,
    userId: `usr_${workspaceId}`,
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    deviceLabel: "Chrome on macOS",
    appOrigin: "https://oncue.example.com",
    vapidKeyId,
  });
  return { id: (saved as { id: string }).id, keys };
}

async function hook(workspaceId: string, url = "https://hooks.example.com/in"): Promise<string> {
  await saveWebhook(storeDeps(), {
    workspaceId,
    url: new URL(url),
    appOrigin: "https://oncue.example.com",
  });
  return (await openWebhook(env.DB, keyring, workspaceId))?.id as string;
}

function notification(
  workspaceId: string,
  overrides: Partial<OutgoingNotification> = {},
): OutgoingNotification {
  return {
    workspaceId,
    sessionId: "ses_1",
    kind: "needs_you",
    state: "question",
    title: "Fix the login bug",
    deliveryId: "ses_1:7",
    occurredAt: NOW,
    ...overrides,
  };
}

beforeAll(async () => {
  keyring = await testKeyring();
  vapid = await testVapid();
});

describe("deliverNotification", () => {
  it("sends one push per browser and one signed webhook, each with its own link", async () => {
    await seedWorkspace("wsp_dlv_all");
    const first = await subscribe("wsp_dlv_all", "https://fcm.googleapis.com/fcm/send/one");
    const second = await subscribe(
      "wsp_dlv_all",
      "https://updates.push.services.mozilla.com/wpush/v2/two",
    );
    const webhookId = await hook("wsp_dlv_all");
    const recorder = recordingFetch([201]);
    const result = await deliverNotification(
      deps(recorder.fetch),
      notification("wsp_dlv_all"),
      new Set(),
    );
    expect(result).toEqual({
      done: expect.arrayContaining([
        `push:${first.id}`,
        `push:${second.id}`,
        `webhook:${webhookId}`,
      ]),
      retry: false,
      retryAfterMs: null,
    });
    expect(result.done).toHaveLength(3);
    expect(recorder.sent.map((request) => request.url).sort()).toEqual([
      "https://fcm.googleapis.com/fcm/send/one",
      "https://hooks.example.com/in",
      "https://updates.push.services.mozilla.com/wpush/v2/two",
    ]);
    for (const request of recorder.sent) {
      expect(request.init.redirect).toBe("manual");
      expect(request.init.signal).toBeInstanceOf(AbortSignal);
    }
    const webhook = recorder.sent.find((request) => request.url.startsWith("https://hooks"));
    const body = JSON.parse(String(webhook?.init.body)) as { session: unknown; id: string };
    expect(body.id).toBe("ses_1:7");
    expect(body.session).toEqual({
      title: "Fix the login bug",
      state: "question",
      link: "https://oncue.example.com/sessions/ses_1",
    });
    const headers = (webhook as SentRequest).init.headers as Record<string, string>;
    expect(headers["webhook-signature"]).toMatch(/^v1,/);
    expect(headers["webhook-id"]).toBe("ses_1:7");
    const push = recorder.sent.find((request) => request.url.includes("fcm"));
    expect(((push as SentRequest).init.headers as Record<string, string>).Urgency).toBe("high");
    expect(TARGET_TIMEOUT_MS).toBe(5000);
    const devices = await listDevices(env.DB, "wsp_dlv_all");
    expect(devices.every((device) => device.lastSuccessAt === NOW)).toBe(true);
    expect((await readWebhookSummary(env.DB, "wsp_dlv_all"))?.lastStatus).toBe(201);
  });

  it("skips targets already done, and channels the workspace turned off", async () => {
    await seedWorkspace("wsp_dlv_skip");
    const sub = await subscribe("wsp_dlv_skip", "https://fcm.googleapis.com/fcm/send/skip");
    const webhookId = await hook("wsp_dlv_skip");
    const recorder = recordingFetch([201]);
    const already = await deliverNotification(
      deps(recorder.fetch),
      notification("wsp_dlv_skip"),
      new Set([`push:${sub.id}`, `webhook:${webhookId}`]),
    );
    expect(already).toEqual({ done: [], retry: false, retryAfterMs: null });
    // Finished is off by default on both channels.
    expect(
      await deliverNotification(
        deps(recorder.fetch),
        notification("wsp_dlv_skip", { kind: "finished", state: "verified" }),
        new Set(),
      ),
    ).toEqual({ done: [], retry: false, retryAfterMs: null });
    expect(recorder.sent).toEqual([]);
    await writePreferences(
      env.DB,
      "wsp_dlv_skip",
      { push: { needsYou: false, finished: true }, webhook: { needsYou: true, finished: false } },
      NOW,
    );
    await deliverNotification(
      deps(recorder.fetch),
      notification("wsp_dlv_skip", { kind: "finished", state: "verified" }),
      new Set(),
    );
    expect(recorder.sent.map((request) => request.url)).toEqual([
      "https://fcm.googleapis.com/fcm/send/skip",
    ]);
    expect(((recorder.sent[0] as SentRequest).init.headers as Record<string, string>).Urgency).toBe(
      "normal",
    );
  });

  it("sends nothing without a keyring, and no push without a VAPID key", async () => {
    await seedWorkspace("wsp_dlv_none");
    await subscribe("wsp_dlv_none", "https://fcm.googleapis.com/fcm/send/none");
    await hook("wsp_dlv_none");
    const recorder = recordingFetch([201]);
    expect(
      await deliverNotification(
        deps(recorder.fetch, { keyring: null }),
        notification("wsp_dlv_none"),
        new Set(),
      ),
    ).toEqual({ done: [], retry: false, retryAfterMs: null });
    expect(recorder.sent).toEqual([]);
    const result = await deliverNotification(
      deps(recorder.fetch, { vapid: null }),
      notification("wsp_dlv_none"),
      new Set(),
    );
    expect(result.done).toHaveLength(1);
    expect(recorder.sent.map((request) => request.url)).toEqual(["https://hooks.example.com/in"]);
  });

  it("does not send to a disabled webhook", async () => {
    await seedWorkspace("wsp_dlv_off");
    await hook("wsp_dlv_off");
    await env.DB.prepare(
      "UPDATE notification_webhook SET state = 'disabled' WHERE workspace_id = ?",
    )
      .bind("wsp_dlv_off")
      .run();
    const recorder = recordingFetch([201]);
    expect(
      (await deliverNotification(deps(recorder.fetch), notification("wsp_dlv_off"), new Set()))
        .done,
    ).toEqual([]);
    expect(recorder.sent).toEqual([]);
  });

  it("retries only what may pass, and keeps the longest Retry-After", async () => {
    await seedWorkspace("wsp_dlv_retry");
    const busy = await subscribe("wsp_dlv_retry", "https://fcm.googleapis.com/fcm/send/busy");
    const down = await subscribe("wsp_dlv_retry", "https://fcm.googleapis.com/fcm/send/down");
    const fine = await subscribe("wsp_dlv_retry", "https://fcm.googleapis.com/fcm/send/fine");
    const webhookId = await hook("wsp_dlv_retry");
    const recorder = recordingFetch([201]);
    recorder.answerFor("https://fcm.googleapis.com/fcm/send/busy", [429]);
    recorder.answerFor("https://fcm.googleapis.com/fcm/send/down", ["throw"]);
    recorder.answerFor("https://hooks.example.com/in", [503]);
    const result = await deliverNotification(
      deps(recorder.fetch),
      notification("wsp_dlv_retry"),
      new Set(),
    );
    expect(result.retry).toBe(true);
    expect(result.retryAfterMs).toBe(7000);
    expect(result.done).toEqual([`push:${fine.id}`]);
    expect(result.done).not.toContain(`push:${busy.id}`);
    expect(result.done).not.toContain(`push:${down.id}`);
    expect(result.done).not.toContain(`webhook:${webhookId}`);
    // A failure that may pass is not counted against the subscription.
    const devices = await listDevices(env.DB, "wsp_dlv_retry");
    expect(devices.every((device) => device.lastFailureAt === null)).toBe(true);
  });
});

describe("sendPush", () => {
  async function one(workspaceId: string, endpoint: string, status: number, keyId = vapid.keyId) {
    await seedWorkspace(workspaceId);
    await subscribe(workspaceId, endpoint, keyId);
    const [subscription] = await openSubscriptions(env.DB, keyring, workspaceId);
    const recorder = recordingFetch([status]);
    const result = await sendPush(
      { ...deps(recorder.fetch), vapid },
      workspaceId,
      subscription as NonNullable<typeof subscription>,
      testFacts("https://oncue.example.com"),
      "topic",
      null,
    );
    return { result, devices: await listDevices(env.DB, workspaceId), recorder };
  }

  it.each([404, 410])("deletes a subscription the push service answers %i for", async (status) => {
    const { result, devices } = await one(
      `wsp_push_${status}`,
      "https://fcm.googleapis.com/fcm/send/x",
      status,
    );
    expect(result.outcome).toBe("gone");
    expect(devices).toEqual([]);
  });

  it("deletes a subscription made under another VAPID key when it is refused", async () => {
    const { result, devices } = await one(
      "wsp_push_key",
      "https://fcm.googleapis.com/fcm/send/x",
      403,
      "old_key",
    );
    expect(result.outcome).toBe("gone");
    expect(devices).toEqual([]);
  });

  it.each([400, 401, 403, 413])(
    "counts %i under the current key as a refusal that will not pass",
    async (status) => {
      const { result, devices } = await one(
        `wsp_push_r${status}`,
        "https://fcm.googleapis.com/fcm/send/x",
        status,
      );
      expect(result.outcome).toBe("refused");
      expect(devices).toHaveLength(1);
      expect(devices[0]?.lastFailureAt).toBe(NOW);
    },
  );

  it.each([408, 429, 500, 503])("retries %i", async (status) => {
    const { result } = await one(
      `wsp_push_t${status}`,
      "https://fcm.googleapis.com/fcm/send/x",
      status,
    );
    expect(result.outcome).toBe("retry");
  });

  it("names the session's https origin as the VAPID subject, or a mailto for a local origin", async () => {
    const { recorder } = await one("wsp_push_sub", "https://fcm.googleapis.com/fcm/send/x", 201);
    const jwt = ((recorder.sent[0] as SentRequest).init.headers as Record<string, string>)
      .Authorization as string;
    const claims = JSON.parse(
      new TextDecoder().decode(
        decodeBase64Url(jwt.split(" ")[1]?.slice(2).split(".")[1] as string) as Uint8Array,
      ),
    ) as { sub: string };
    expect(claims.sub).toBe("https://oncue.example.com");

    await seedWorkspace("wsp_push_local");
    const keys = await browserKeys();
    await saveSubscription(storeDeps(), {
      workspaceId: "wsp_push_local",
      userId: "usr_wsp_push_local",
      endpoint: "http://127.0.0.1:5296/push/x",
      p256dh: keys.p256dh,
      auth: keys.auth,
      deviceLabel: "Chromium",
      appOrigin: "http://localhost:6173",
      vapidKeyId: vapid.keyId,
    });
    const [local] = await openSubscriptions(env.DB, keyring, "wsp_push_local");
    const localRecorder = recordingFetch([201]);
    await sendPush(
      { ...deps(localRecorder.fetch, { environment: "local" }), vapid },
      "wsp_push_local",
      local as NonNullable<typeof local>,
      testFacts("http://localhost:6173"),
      "topic",
      "ses_local",
    );
    const localJwt = ((localRecorder.sent[0] as SentRequest).init.headers as Record<string, string>)
      .Authorization as string;
    const localClaims = JSON.parse(
      new TextDecoder().decode(
        decodeBase64Url(localJwt.split(" ")[1]?.slice(2).split(".")[1] as string) as Uint8Array,
      ),
    ) as { sub: string; aud: string };
    expect(localClaims).toMatchObject({
      sub: "mailto:webpush@localhost",
      aud: "http://127.0.0.1:5296",
    });

    const configured = recordingFetch([201]);
    await sendPush(
      {
        ...deps(configured.fetch, { environment: "local", vapidSubject: "mailto:ops@example.com" }),
        vapid,
      },
      "wsp_push_local",
      local as NonNullable<typeof local>,
      testFacts("http://localhost:6173"),
      "topic",
      null,
    );
    const configuredJwt = (
      (configured.sent[0] as SentRequest).init.headers as Record<string, string>
    ).Authorization as string;
    expect(
      new TextDecoder().decode(
        decodeBase64Url(
          configuredJwt.split(" ")[1]?.slice(2).split(".")[1] as string,
        ) as Uint8Array,
      ),
    ).toContain("mailto:ops@example.com");
  });

  it("never sends to a stored endpoint the policy now refuses, or to keys that do not decode", async () => {
    await seedWorkspace("wsp_push_bad");
    await subscribe("wsp_push_bad", "https://fcm.googleapis.com/fcm/send/x");
    const [subscription] = await openSubscriptions(env.DB, keyring, "wsp_push_bad");
    const recorder = recordingFetch([201]);
    const send = (sub: typeof subscription) =>
      sendPush(
        { ...deps(recorder.fetch), vapid },
        "wsp_push_bad",
        sub as NonNullable<typeof sub>,
        testFacts("https://oncue.example.com"),
        "topic",
        null,
      );
    expect(
      (
        await send({
          ...(subscription as NonNullable<typeof subscription>),
          endpoint: "https://evil.example.com/x",
        })
      ).outcome,
    ).toBe("gone");
    await subscribe("wsp_push_bad", "https://fcm.googleapis.com/fcm/send/y");
    const [again] = await openSubscriptions(env.DB, keyring, "wsp_push_bad");
    expect((await send({ ...(again as NonNullable<typeof again>), p256dh: "!!!" })).outcome).toBe(
      "gone",
    );
    await subscribe("wsp_push_bad", "https://fcm.googleapis.com/fcm/send/z");
    const [third] = await openSubscriptions(env.DB, keyring, "wsp_push_bad");
    expect((await send({ ...(third as NonNullable<typeof third>), auth: "!!!" })).outcome).toBe(
      "gone",
    );
    expect(recorder.sent).toEqual([]);
    expect(await listDevices(env.DB, "wsp_push_bad")).toEqual([]);
  });
});

describe("sendWebhook", () => {
  it.each([
    [200, "delivered"],
    [204, "delivered"],
    [302, "refused"],
    [404, "refused"],
    [408, "retry"],
    [429, "retry"],
    [502, "retry"],
  ])("treats %i as %s", async (status, outcome) => {
    const workspaceId = `wsp_hook_${status}`;
    await seedWorkspace(workspaceId);
    await hook(workspaceId);
    const webhook = await openWebhook(env.DB, keyring, workspaceId);
    const recorder = recordingFetch([status]);
    const result = await sendWebhook(
      deps(recorder.fetch),
      workspaceId,
      webhook as NonNullable<typeof webhook>,
      testFacts("https://oncue.example.com"),
      "test:1",
      NOW,
      null,
    );
    expect(result.outcome).toBe(outcome);
    expect((await readWebhookSummary(env.DB, workspaceId))?.lastStatus).toBe(status);
  });

  it("refuses a stored URL the policy now refuses without calling it", async () => {
    await seedWorkspace("wsp_hook_policy");
    await hook("wsp_hook_policy");
    const webhook = await openWebhook(env.DB, keyring, "wsp_hook_policy");
    const recorder = recordingFetch([200]);
    const result = await sendWebhook(
      deps(recorder.fetch),
      "wsp_hook_policy",
      { ...(webhook as NonNullable<typeof webhook>), url: "http://hooks.example.com/in" },
      testFacts("https://oncue.example.com"),
      "test:1",
      NOW,
      "ses_1",
    );
    expect(result).toEqual({ outcome: "refused", status: null, retryAfterMs: null });
    expect(recorder.sent).toEqual([]);
  });

  it("treats a Retry-After it cannot read as none", async () => {
    await seedWorkspace("wsp_hook_after");
    await hook("wsp_hook_after");
    const webhook = await openWebhook(env.DB, keyring, "wsp_hook_after");
    const result = await sendWebhook(
      deps(async () => new Response(null, { status: 503, headers: { "Retry-After": "soon" } })),
      "wsp_hook_after",
      webhook as NonNullable<typeof webhook>,
      testFacts("https://oncue.example.com"),
      "test:1",
      NOW,
      null,
    );
    expect(result).toEqual({ outcome: "retry", status: 503, retryAfterMs: null });
  });
});
