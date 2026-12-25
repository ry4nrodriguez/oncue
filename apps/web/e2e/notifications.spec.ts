import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type CDPSession, expect, type Page, test } from "@playwright/test";
import { DOUBLE_MODAL_PAIR, existingIdsFor, seedStatements } from "../scripts/seed-local";
import { deriveWorkspaceId } from "../worker/auth/register";
import { scan } from "./a11y-scan";
import { appOrigin } from "./app-origin";
import { cascadeDelete } from "./cascade-delete";
import { devGitHubSeed } from "./dev-github-world";
import { startGitHubDouble } from "./github-double-server";
import { chooseRepository } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import {
  type PushDouble,
  signatureVerifies,
  startPushDouble,
  startWebhookListener,
  type WebhookListener,
} from "./notification-doubles";
import { type RunningDouble, startProviderDouble } from "./provider-double-server";
import { startControllerDouble } from "./sandbox-controller-double";
import { NOTIFICATIONS_SUBJECT } from "./setup-local-auth.mjs";

/**
 * Record 17 end to end: the real Worker, session object, bridge, and
 * OpenCode, with the provider double's `ask_question` mode. The browser
 * subscribes from Settings (its `PushManager` is stubbed to hand out the push
 * double's endpoint, because a test browser has no vendor push service), the
 * agent asks a question while the session's tab is in the background, the
 * push double receives an encrypted, VAPID-signed push and the listener a
 * signed webhook, the decrypted push is delivered to the real service worker
 * through the DevTools protocol, and the tab's badge appears and clears.
 * Nothing leaves loopback.
 */

const EVIDENCE = fileURLToPath(new URL("../test-results/notifications/", import.meta.url));
const LANE_TITLE = "Notifications,";
const ASKED_MS = 150_000;

test.describe.configure({ mode: "serial" });
test.use({ permissions: ["notifications"] });

let closers: Array<() => Promise<void>> = [];
let provider: RunningDouble | null = null;
let push: PushDouble;
let hooks: WebhookListener;

/**
 * The lane's own workspace, seeded, with every session and notification
 * setting from an earlier run removed. Nothing else acts in it, so the badge
 * and the pushes count only this lane's sessions.
 */
async function seedLaneWorkspace(): Promise<string> {
  const keyringSecret = devVars().get("ONCUE_BROKER_KEYRING");
  if (keyringSecret === undefined) {
    throw new Error(
      "apps/web/.dev.vars has no keyring; run `node apps/web/e2e/setup-local-auth.mjs`",
    );
  }
  await queryD1Batch(
    await seedStatements({
      subject: NOTIFICATIONS_SUBJECT,
      keyringSecret,
      modalPair: DOUBLE_MODAL_PAIR,
      modalWorkspaceName: "oncue-local-double",
      existing: await existingIdsFor(NOTIFICATIONS_SUBJECT, queryD1),
    }),
  );
  const workspaceId = await deriveWorkspaceId(NOTIFICATIONS_SUBJECT);
  await cascadeDelete(
    [
      {
        table: "session_index",
        where: `workspace_id = '${workspaceId}'`,
      },
    ],
    queryD1Batch,
  );
  await queryD1Batch([
    `DELETE FROM push_subscription WHERE workspace_id = '${workspaceId}'`,
    `DELETE FROM notification_webhook WHERE workspace_id = '${workspaceId}'`,
    `DELETE FROM notification_settings WHERE workspace_id = '${workspaceId}'`,
  ]);
  return workspaceId;
}

let workspaceId = "";

test.beforeAll(async () => {
  const vapid = devVars().get("ONCUE_VAPID_PRIVATE_KEY");
  if (vapid === undefined) {
    throw new Error(
      "apps/web/.dev.vars has no VAPID key; run `node apps/web/e2e/setup-local-auth.mjs`",
    );
  }
  const origin = await appOrigin();
  const github = await startGitHubDouble(undefined, origin);
  await github.setState(devGitHubSeed());
  const model = await startProviderDouble();
  provider = model;
  await model.setMode("ask_question");
  const controller = await startControllerDouble({ controlPlaneOrigin: origin });
  push = await startPushDouble(vapid);
  hooks = await startWebhookListener();
  closers = [
    () => github.close(),
    () => model.close(),
    () => controller.close(),
    () => push.close(),
    () => hooks.close(),
  ];
  workspaceId = await seedLaneWorkspace();
});

test.afterAll(async () => {
  await provider?.setMode("ok");
  for (const close of closers) {
    await close();
  }
});

/** A browser with no vendor push service: `PushManager` hands out the push double's subscription. */
async function stubPushManager(page: Page): Promise<void> {
  await page.addInitScript(
    ({ endpoint, p256dh, auth }) => {
      let current: unknown = null;
      const make = (key: BufferSource) => ({
        endpoint,
        expirationTime: null,
        options: { applicationServerKey: key, userVisibleOnly: true },
        toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh, auth } }),
        unsubscribe: async () => {
          current = null;
          return true;
        },
      });
      PushManager.prototype.subscribe = async function subscribe(
        options?: PushSubscriptionOptionsInit,
      ) {
        current = make(options?.applicationServerKey as BufferSource);
        return current as PushSubscription;
      };
      PushManager.prototype.getSubscription = async function getSubscription() {
        return current as PushSubscription | null;
      };
    },
    { endpoint: push.endpoint, p256dh: push.p256dh, auth: push.auth },
  );
}

/** The service worker's registration id, for the DevTools protocol's push delivery. */
async function registrationId(cdp: CDPSession, origin: string): Promise<string> {
  const ids: string[] = [];
  cdp.on("ServiceWorker.workerRegistrationUpdated", (event) => {
    for (const registration of event.registrations) {
      if (!registration.isDeleted && registration.scopeURL.startsWith(origin)) {
        ids.push(registration.registrationId);
      }
    }
  });
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => ids.length, { timeout: 10_000 }).toBeGreaterThan(0);
  return ids.at(-1) as string;
}

async function shownNotifications(
  page: Page,
): Promise<Array<{ title: string; body: string; tag: string }>> {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return (await registration.getNotifications()).map((notification) => ({
      title: notification.title,
      body: notification.body,
      tag: notification.tag,
    }));
  });
}

/** The session's name as the list shows it, which is what its notifications carry. */
async function sessionTitle(sessionId: string): Promise<string> {
  const rows = await queryD1<{ title: string }>(
    `SELECT title FROM session_index WHERE session_id = '${sessionId}'`,
  );
  return String(rows[0]?.title ?? "");
}

async function badge(page: Page): Promise<{ title: string; attention: string | null }> {
  return page.evaluate(() => ({
    title: document.title,
    attention:
      document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.dataset.attention ?? null,
  }));
}

test("a question in a background tab reaches the browser and the webhook, and the badge follows", async ({
  page,
  context,
}) => {
  test.setTimeout(360_000);
  mkdirSync(EVIDENCE, { recursive: true });
  await stubPushManager(page);
  await page.goto(`/dev/sign-in?as=${NOTIFICATIONS_SUBJECT}`);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 30_000 });
  // The origin the browser is on, which the app stores and links to:
  // `appOrigin()` is whichever spelling Node reached, which on Linux can be
  // `[::1]` while the browser says `localhost`.
  const origin = new URL(page.url()).origin;

  // Settings: this browser on, a webhook saved, its secret read once.
  await page.goto("/settings/notifications");
  await page.getByTestId("notifications-turn-on").click();
  await expect(page.getByTestId("notifications-browser-on")).toBeVisible();
  const rows = await queryD1<{ push_service: string; app_origin: string }>(
    `SELECT push_service, app_origin FROM push_subscription WHERE workspace_id = '${workspaceId}'`,
  );
  expect(rows).toEqual([{ push_service: new URL(push.origin).host, app_origin: origin }]);
  await page.getByTestId("notifications-webhook-url").fill(hooks.url);
  await page.getByTestId("notifications-webhook-save").click();
  const secret = (await page.getByTestId("notifications-secret-value").textContent()) ?? "";
  expect(secret).toMatch(/^whsec_/);
  await page.screenshot({ path: `${EVIDENCE}settings.png`, fullPage: true });
  expect(await scan(page, "notification settings")).toEqual([]);

  // Both test buttons reach their doubles.
  await page.getByTestId("notifications-test-webhook").click();
  // Other sessions of the dev workspace, left by earlier projects, may
  // notify too, so every delivery here is picked out by what it says.
  const isTestHook = (entry: { body: string }) =>
    (JSON.parse(entry.body) as { type?: string }).type === "test";
  await expect.poll(() => hooks.received.filter(isTestHook).length).toBe(1);
  await page.getByTestId("notifications-test-push").click();
  const isTestPush = (entry: { plaintext: string }) =>
    (JSON.parse(entry.plaintext) as { state?: string }).state === "test";
  await expect.poll(() => push.received.filter(isTestPush).length).toBe(1);
  expect(JSON.parse(push.received.find(isTestPush)?.plaintext ?? "{}")).toEqual({
    title: "OnCue",
    state: "test",
    link: `${origin}/settings/notifications`,
  });

  // A session that will ask a question; its tab goes to the background at once.
  await page.goto("/");
  // Sessions the earlier projects left may already need the user; the badge
  // is measured against that count.
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const before = Number((await badge(page)).attention ?? "0");
  const titleFor = (count: number) => (count > 0 ? `(${count}) OnCue` : "OnCue");
  await chooseRepository(page);
  await page
    .getByRole("textbox", { name: "Message" })
    .fill(`${LANE_TITLE} pick a database ${Date.now().toString(36)}`);
  await page.getByRole("button", { name: "Send message" }).click();
  await page.waitForURL(/\/sessions\/[^/]+$/, { timeout: 30_000 });
  const sessionPath = new URL(page.url()).pathname;
  const sessionId = sessionPath.split("/").pop() as string;
  // The model names the session, so its deliveries are found by their link,
  // and each must carry the name the session has when it is sent.
  const isQuestionFor = (plaintext: string) => {
    const decoded = JSON.parse(plaintext) as { link?: string; state?: string };
    return decoded.link === `${origin}${sessionPath}` && decoded.state === "question";
  };
  const other = await context.newPage();
  await other.goto("/settings/profile");
  await other.bringToFront();
  // What the browser itself says about the session's tab. Headless Chromium
  // keeps every page visible, so the tab's hidden state is then emulated in
  // the page, which is what the app's hidden-tab reads key off.
  const background = await page.evaluate(() => ({
    visibility: document.visibilityState,
    focused: document.hasFocus(),
  }));
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });

  // The push: encrypted, signed, and carrying the title, the state, and the link only.
  await expect
    .poll(() => push.received.filter((entry) => isQuestionFor(entry.plaintext)).length, {
      timeout: ASKED_MS,
    })
    .toBe(1);
  const questionPush = push.received.find((entry) => isQuestionFor(entry.plaintext));
  const payload = JSON.parse(questionPush?.plaintext ?? "{}") as Record<string, unknown>;
  const title = await sessionTitle(sessionId);
  expect(Object.keys(payload).sort()).toEqual(["link", "state", "title"]);
  expect(payload).toEqual({ title, state: "question", link: `${origin}${sessionPath}` });
  expect(questionPush?.headers.urgency).toBe("high");
  expect(questionPush?.headers.ttl).toBe(String(24 * 60 * 60));
  expect(questionPush?.claims.aud).toBe(push.origin);

  // The webhook: signed so a receiver can check it, with the same three facts.
  const isQuestionHook = (entry: { body: string }) => {
    const body = JSON.parse(entry.body) as { session?: { link?: string; state?: string } };
    return body.session?.link === `${origin}${sessionPath}` && body.session.state === "question";
  };
  await expect
    .poll(() => hooks.received.filter(isQuestionHook).length, { timeout: 30_000 })
    .toBe(1);
  const delivery = hooks.received.find(isQuestionHook);
  expect(delivery !== undefined && signatureVerifies(secret, delivery)).toBe(true);
  const hookBody = JSON.parse(delivery?.body ?? "{}") as Record<string, unknown>;
  expect(Object.keys(hookBody).sort()).toEqual(["id", "occurredAt", "session", "text", "type"]);
  expect(hookBody.type).toBe("session.needs_you");
  expect(hookBody.session).toEqual({ title, state: "question", link: `${origin}${sessionPath}` });

  // The decrypted push delivered to the real service worker shows a notification.
  // Chromium forgets a notification that is listed while it is still being
  // shown, and delivery returns before the worker has run, so a listing can
  // land in that moment. The push is then delivered again, as a push service
  // would; its tag keeps the session to one notification.
  const cdp = await context.newCDPSession(page);
  const worker = await registrationId(cdp, origin);
  await expect(async () => {
    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin,
      registrationId: worker,
      data: questionPush?.plaintext ?? "",
    });
    await expect
      .poll(async () => (await shownNotifications(other)).map((shown) => shown.title), {
        timeout: 3_000,
      })
      .toContain(title);
  }).toPass({ timeout: 30_000 });
  const listed = (await shownNotifications(other)).filter((entry) => entry.title === title);
  expect(listed).toHaveLength(1);
  const shown = listed[0];
  expect(shown).toMatchObject({ body: "Asked you a question", tag: sessionPath });

  // The background tab's badge says one session needs the user.
  await expect
    .poll(async () => (await badge(page)).title, { timeout: 30_000 })
    .toBe(titleFor(before + 1));
  const raised = await badge(page);
  expect(raised.attention).toBe(String(before + 1));

  // Back to the session; answering clears the badge.
  await page.bringToFront();
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const card = page.getByTestId("question-card");
  await expect(card).toBeVisible();
  await page.screenshot({ path: `${EVIDENCE}session-with-question.png` });
  await card.getByText("SQLite").click();
  await card.getByRole("button", { name: /Submit/ }).click();
  await expect(card).toHaveCount(0);
  await expect
    .poll(async () => (await badge(page)).title, { timeout: 30_000 })
    .toBe(titleFor(before));
  const cleared = await badge(page);
  expect(cleared.attention).toBe(String(before));

  writeFileSync(
    `${EVIDENCE}evidence.json`,
    `${JSON.stringify(
      {
        sessionPath,
        backgroundTab: { reportedByBrowser: background, emulatedInPage: "hidden" },
        push: {
          decrypted: payload,
          urgency: questionPush?.headers.urgency,
          ttl: questionPush?.headers.ttl,
          topic: questionPush?.headers.topic,
          vapidClaims: questionPush?.claims,
        },
        webhook: { headers: delivery?.headers, body: hookBody, signatureVerified: true },
        shownByServiceWorker: shown,
        badge: { before, raised, cleared },
        refusedByPushDouble: push.refused,
      },
      null,
      2,
    )}\n`,
  );
  expect(push.refused).toEqual([]);
});
