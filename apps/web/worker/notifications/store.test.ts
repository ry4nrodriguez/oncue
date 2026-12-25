import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { Keyring } from "../broker/envelope";
import { browserKeys, NOW, seedWorkspace, testKeyring } from "../test/notification-fixtures";
import {
  DEFAULT_PREFERENCES,
  endpointHash,
  listDevices,
  MAX_PUSH_SUBSCRIPTIONS,
  type NewSubscription,
  openSubscriptions,
  openWebhook,
  readPreferences,
  readWebhookSummary,
  recordPushOutcome,
  recordWebhookOutcome,
  removeSubscription,
  removeWebhook,
  rotateWebhookSecret,
  type StoreDeps,
  saveSubscription,
  saveWebhook,
  WEBHOOK_DISABLE_AFTER,
  writePreferences,
} from "./store";
import { secretKeyBytes } from "./webhook";

let keyring: Keyring<"credential">;
let counter = 0;

function deps(): StoreDeps {
  return {
    db: env.DB,
    keyring,
    now: () => NOW,
    newId: () => {
      counter += 1;
      return `nid_${counter}`;
    },
  };
}

async function subscription(workspaceId: string, endpoint: string): Promise<NewSubscription> {
  const keys = await browserKeys();
  return {
    workspaceId,
    userId: `usr_${workspaceId}`,
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    deviceLabel: "Chrome on macOS",
    appOrigin: "https://oncue.example.com",
    vapidKeyId: "key_1",
  };
}

beforeAll(async () => {
  keyring = await testKeyring();
  for (const id of [
    "wsp_store_a",
    "wsp_store_b",
    "wsp_store_cap",
    "wsp_store_hook",
    "wsp_store_x",
  ]) {
    await seedWorkspace(id);
  }
});

describe("preferences", () => {
  it("are the defaults until saved, then what was saved", async () => {
    expect(await readPreferences(env.DB, "wsp_store_a")).toEqual(DEFAULT_PREFERENCES);
    const saved = {
      push: { needsYou: false, finished: true },
      webhook: { needsYou: true, finished: true },
    };
    await writePreferences(env.DB, "wsp_store_a", saved, NOW);
    expect(await readPreferences(env.DB, "wsp_store_a")).toEqual(saved);
    await writePreferences(env.DB, "wsp_store_a", DEFAULT_PREFERENCES, NOW);
    expect(await readPreferences(env.DB, "wsp_store_a")).toEqual(DEFAULT_PREFERENCES);
    expect(await readPreferences(env.DB, "wsp_store_b")).toEqual(DEFAULT_PREFERENCES);
  });
});

describe("push subscriptions", () => {
  it("are sealed, listed without their endpoint, and opened only for their own workspace", async () => {
    const input = await subscription("wsp_store_a", "https://fcm.googleapis.com/fcm/send/aaa");
    const saved = await saveSubscription(deps(), input);
    expect(saved.kind).toBe("saved");
    const id = (saved as { id: string }).id;
    const stored = await env.DB.prepare(
      "SELECT sealed_subscription FROM push_subscription WHERE id = ?",
    )
      .bind(id)
      .first<{ sealed_subscription: string }>();
    expect(stored?.sealed_subscription).not.toContain("fcm.googleapis.com");
    expect(stored?.sealed_subscription).not.toContain(input.auth);

    const devices = await listDevices(env.DB, "wsp_store_a");
    expect(devices).toEqual([
      {
        id,
        deviceLabel: "Chrome on macOS",
        pushService: "fcm.googleapis.com",
        endpointHash: await endpointHash(input.endpoint),
        createdAt: NOW,
        lastSuccessAt: null,
        lastFailureAt: null,
      },
    ]);
    expect(JSON.stringify(devices)).not.toContain("/fcm/send/aaa");

    const opened = await openSubscriptions(env.DB, keyring, "wsp_store_a");
    expect(opened).toEqual([
      {
        id,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        appOrigin: "https://oncue.example.com",
        vapidKeyId: "key_1",
      },
    ]);
    expect(await openSubscriptions(env.DB, keyring, "wsp_store_a", id)).toHaveLength(1);
    expect(await openSubscriptions(env.DB, keyring, "wsp_store_b", id)).toEqual([]);
    expect(await listDevices(env.DB, "wsp_store_b")).toEqual([]);
  });

  it("replace their own row when the same browser subscribes again", async () => {
    const first = await saveSubscription(
      deps(),
      await subscription("wsp_store_x", "https://fcm.googleapis.com/fcm/send/same"),
    );
    await recordPushOutcome(env.DB, "wsp_store_x", (first as { id: string }).id, "failed", NOW);
    const again = await saveSubscription(deps(), {
      ...(await subscription("wsp_store_x", "https://fcm.googleapis.com/fcm/send/same")),
      deviceLabel: "Chrome on Linux",
      vapidKeyId: "key_2",
    });
    expect(again).toEqual(first);
    const [device] = await listDevices(env.DB, "wsp_store_x");
    expect(device?.deviceLabel).toBe("Chrome on Linux");
    expect(device?.lastFailureAt).toBeNull();
    const [opened] = await openSubscriptions(env.DB, keyring, "wsp_store_x");
    expect(opened?.vapidKeyId).toBe("key_2");
  });

  it("are capped per workspace", async () => {
    for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS; index += 1) {
      const result = await saveSubscription(
        deps(),
        await subscription("wsp_store_cap", `https://fcm.googleapis.com/fcm/send/cap${index}`),
      );
      expect(result.kind).toBe("saved");
    }
    expect(
      await saveSubscription(
        deps(),
        await subscription("wsp_store_cap", "https://fcm.googleapis.com/fcm/send/one-more"),
      ),
    ).toEqual({ kind: "too_many" });
    // A browser already on the list can still subscribe again.
    expect(
      (
        await saveSubscription(
          deps(),
          await subscription("wsp_store_cap", "https://fcm.googleapis.com/fcm/send/cap0"),
        )
      ).kind,
    ).toBe("saved");
  });

  it("record outcomes, and a gone or removed one is deleted only in its own workspace", async () => {
    const saved = (await saveSubscription(
      deps(),
      await subscription("wsp_store_b", "https://fcm.googleapis.com/fcm/send/bbb"),
    )) as { id: string };
    await recordPushOutcome(env.DB, "wsp_store_b", saved.id, "failed", "2026-11-21T01:00:00.000Z");
    await recordPushOutcome(env.DB, "wsp_store_b", saved.id, "failed", "2026-11-21T01:00:00.000Z");
    let row = await env.DB.prepare(
      "SELECT consecutive_failures, last_failure_at, last_success_at FROM push_subscription WHERE id = ?",
    )
      .bind(saved.id)
      .first();
    expect(row).toEqual({
      consecutive_failures: 2,
      last_failure_at: "2026-11-21T01:00:00.000Z",
      last_success_at: null,
    });
    await recordPushOutcome(
      env.DB,
      "wsp_store_b",
      saved.id,
      "delivered",
      "2026-11-21T02:00:00.000Z",
    );
    row = await env.DB.prepare(
      "SELECT consecutive_failures, last_success_at FROM push_subscription WHERE id = ?",
    )
      .bind(saved.id)
      .first();
    expect(row).toEqual({ consecutive_failures: 0, last_success_at: "2026-11-21T02:00:00.000Z" });

    expect(await removeSubscription(env.DB, "wsp_store_a", saved.id)).toBe(false);
    await recordPushOutcome(env.DB, "wsp_store_a", saved.id, "gone", NOW);
    expect(await listDevices(env.DB, "wsp_store_b")).toHaveLength(1);
    await recordPushOutcome(env.DB, "wsp_store_b", saved.id, "gone", NOW);
    expect(await listDevices(env.DB, "wsp_store_b")).toEqual([]);
    expect(await removeSubscription(env.DB, "wsp_store_b", saved.id)).toBe(false);
  });

  it("leave out a row that does not open or does not hold a subscription", async () => {
    const saved = (await saveSubscription(
      deps(),
      await subscription("wsp_store_b", "https://fcm.googleapis.com/fcm/send/ccc"),
    )) as { id: string };
    const other = (await saveSubscription(
      deps(),
      await subscription("wsp_store_a", "https://fcm.googleapis.com/fcm/send/ddd"),
    )) as { id: string };
    // Another row's ciphertext: bound to another id and workspace, so it does not open.
    await env.DB.prepare(
      "UPDATE push_subscription SET sealed_subscription = (SELECT sealed_subscription FROM push_subscription WHERE id = ?) WHERE id = ?",
    )
      .bind(other.id, saved.id)
      .run();
    expect(await openSubscriptions(env.DB, keyring, "wsp_store_b", saved.id)).toEqual([]);
    // Opens, but is not a subscription.
    const { sealCredential } = await import("../broker/envelope");
    for (const plaintext of ["not json", JSON.stringify({ endpoint: "x" }), "null"]) {
      await env.DB.prepare("UPDATE push_subscription SET sealed_subscription = ? WHERE id = ?")
        .bind(
          await sealCredential(
            keyring,
            { connectionId: saved.id, workspaceId: "wsp_store_b", provider: "push_subscription" },
            plaintext,
          ),
          saved.id,
        )
        .run();
      expect(await openSubscriptions(env.DB, keyring, "wsp_store_b", saved.id)).toEqual([]);
    }
  });
});

describe("the webhook", () => {
  it("is sealed, summarized by host alone, and keeps its secret when its URL is replaced", async () => {
    expect(await readWebhookSummary(env.DB, "wsp_store_hook")).toBeNull();
    expect(await openWebhook(env.DB, keyring, "wsp_store_hook")).toBeNull();
    expect(await rotateWebhookSecret(deps(), "wsp_store_hook")).toBeNull();

    const url = new URL("https://hooks.slack.com/services/T0/B0/secretpath");
    const first = await saveWebhook(deps(), {
      workspaceId: "wsp_store_hook",
      url,
      appOrigin: "https://oncue.example.com",
    });
    expect(first.secret).toMatch(/^whsec_/);
    const stored = await env.DB.prepare(
      "SELECT sealed_url, sealed_secret, url_host FROM notification_webhook WHERE workspace_id = ?",
    )
      .bind("wsp_store_hook")
      .first<{ sealed_url: string; sealed_secret: string; url_host: string }>();
    expect(stored?.sealed_url).not.toContain("secretpath");
    expect(stored?.sealed_secret).not.toContain((first.secret as string).slice(6));
    expect(stored?.url_host).toBe("hooks.slack.com");

    const summary = await readWebhookSummary(env.DB, "wsp_store_hook");
    expect(summary).toEqual({
      host: "hooks.slack.com",
      state: "active",
      disabledReason: null,
      lastAttemptAt: null,
      lastStatus: null,
      lastSuccessAt: null,
      createdAt: NOW,
    });
    expect(JSON.stringify(summary)).not.toContain("secretpath");

    const opened = await openWebhook(env.DB, keyring, "wsp_store_hook");
    expect(opened?.url).toBe(url.href);
    expect(opened?.key).toEqual(secretKeyBytes(first.secret as string));
    expect(await openWebhook(env.DB, keyring, "wsp_store_a")).toBeNull();

    const replaced = await saveWebhook(deps(), {
      workspaceId: "wsp_store_hook",
      url: new URL("https://ntfy.sh/topic"),
      appOrigin: "https://oncue.example.com",
    });
    expect(replaced.secret).toBeNull();
    const reopened = await openWebhook(env.DB, keyring, "wsp_store_hook");
    expect(reopened?.url).toBe("https://ntfy.sh/topic");
    expect(reopened?.key).toEqual(opened?.key);

    const rotated = await rotateWebhookSecret(deps(), "wsp_store_hook");
    expect(rotated).toMatch(/^whsec_/);
    expect(rotated).not.toBe(first.secret);
    expect((await openWebhook(env.DB, keyring, "wsp_store_hook"))?.key).toEqual(
      secretKeyBytes(rotated as string),
    );
  });

  it("records outcomes and disables itself after too many refusals in a row", async () => {
    await saveWebhook(deps(), {
      workspaceId: "wsp_store_b",
      url: new URL("https://hooks.example.com/b"),
      appOrigin: "https://oncue.example.com",
    });
    const id = (await openWebhook(env.DB, keyring, "wsp_store_b"))?.id as string;
    await recordWebhookOutcome(env.DB, "wsp_store_b", id, { kind: "delivered", status: 200 }, NOW);
    await recordWebhookOutcome(env.DB, "wsp_store_b", id, { kind: "transient", status: 503 }, NOW);
    let summary = await readWebhookSummary(env.DB, "wsp_store_b");
    expect(summary).toMatchObject({ lastStatus: 503, lastSuccessAt: NOW, state: "active" });
    for (let index = 0; index < WEBHOOK_DISABLE_AFTER - 1; index += 1) {
      await recordWebhookOutcome(
        env.DB,
        "wsp_store_b",
        id,
        { kind: "permanent", status: 404 },
        NOW,
      );
    }
    expect((await readWebhookSummary(env.DB, "wsp_store_b"))?.state).toBe("active");
    await recordWebhookOutcome(env.DB, "wsp_store_b", id, { kind: "permanent", status: 404 }, NOW);
    summary = await readWebhookSummary(env.DB, "wsp_store_b");
    expect(summary).toMatchObject({
      state: "disabled",
      disabledReason: "refused",
      lastStatus: 404,
    });
    expect((await openWebhook(env.DB, keyring, "wsp_store_b"))?.state).toBe("disabled");

    // Saving the URL again turns it back on.
    await saveWebhook(deps(), {
      workspaceId: "wsp_store_b",
      url: new URL("https://hooks.example.com/b2"),
      appOrigin: "https://oncue.example.com",
    });
    expect((await readWebhookSummary(env.DB, "wsp_store_b"))?.state).toBe("active");

    expect(await removeWebhook(env.DB, "wsp_store_b")).toBe(true);
    expect(await removeWebhook(env.DB, "wsp_store_b")).toBe(false);
    expect(await readWebhookSummary(env.DB, "wsp_store_b")).toBeNull();
  });

  it("does not open when its secret is not a signing secret, or its values were swapped", async () => {
    await saveWebhook(deps(), {
      workspaceId: "wsp_store_x",
      url: new URL("https://hooks.example.com/x"),
      appOrigin: "https://oncue.example.com",
    });
    const id = (await openWebhook(env.DB, keyring, "wsp_store_x"))?.id as string;
    const { sealCredential } = await import("../broker/envelope");
    await env.DB.prepare("UPDATE notification_webhook SET sealed_secret = ? WHERE id = ?")
      .bind(
        await sealCredential(
          keyring,
          { connectionId: id, workspaceId: "wsp_store_x", provider: "notification_webhook_secret" },
          "not-a-secret",
        ),
        id,
      )
      .run();
    expect(await openWebhook(env.DB, keyring, "wsp_store_x")).toBeNull();
    // The URL's ciphertext in the secret's column is bound to another purpose.
    await env.DB.prepare("UPDATE notification_webhook SET sealed_secret = sealed_url WHERE id = ?")
      .bind(id)
      .run();
    expect(await openWebhook(env.DB, keyring, "wsp_store_x")).toBeNull();
  });
});
