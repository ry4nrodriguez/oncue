import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, type Page, test } from "@playwright/test";
import { DOUBLE_MODAL_PAIR, existingIdsFor, seedStatements } from "../scripts/seed-local";
import { deriveWorkspaceId } from "../worker/auth/register";
import { appOrigin } from "./app-origin";
import { devGitHubSeed } from "./dev-github-world";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { signatureVerifies, startWebhookListener } from "./notification-doubles";
import { startProviderDouble } from "./provider-double-server";
import { startControllerDouble } from "./sandbox-controller-double";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";

/**
 * Record 17's live leg, opt-in only (`ONCUE_LIVE_PUSH=1`, project
 * `live-push`): the installed Google Chrome, in a throwaway profile because
 * Chrome turns push off in an incognito-like context, subscribes through
 * Google's real push service, and the local Worker sends it a real
 * VAPID-signed, encrypted push when the agent asks a question while the
 * session's tab is in the background. Contacting Google's push service needs
 * the approval of whoever pays for the sitting; the doubles cover everything else.
 */

const EVIDENCE = fileURLToPath(new URL("../test-results/live-push/", import.meta.url));
const LANE_TITLE = "Live push,";

async function badge(page: Page): Promise<string> {
  return page.evaluate(() => document.title);
}

test("a real Chrome receives a real push for a question while the tab is in the background", async () => {
  test.setTimeout(420_000);
  mkdirSync(EVIDENCE, { recursive: true });
  const origin = await appOrigin();
  const keyringSecret = devVars().get("ONCUE_BROKER_KEYRING") as string;
  await queryD1Batch(
    await seedStatements({
      subject: DEV_SUBJECT,
      keyringSecret,
      modalPair: DOUBLE_MODAL_PAIR,
      modalWorkspaceName: "oncue-local-double",
      existing: await existingIdsFor(DEV_SUBJECT, queryD1),
    }),
  );
  const workspaceId = await deriveWorkspaceId(DEV_SUBJECT);
  await queryD1Batch([
    `DELETE FROM push_subscription WHERE workspace_id = '${workspaceId}'`,
    `DELETE FROM notification_webhook WHERE workspace_id = '${workspaceId}'`,
    `DELETE FROM notification_settings WHERE workspace_id = '${workspaceId}'`,
  ]);
  const github = await startGitHubDouble(undefined, origin);
  await github.setState(devGitHubSeed());
  const model = await startProviderDouble();
  await model.setMode("ask_question");
  const controller = await startControllerDouble({ controlPlaneOrigin: origin });
  const hooks = await startWebhookListener();
  const profile = mkdtempSync(join(tmpdir(), "oncue-live-push-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chrome",
    headless: false,
    baseURL: origin,
    permissions: ["notifications"],
    // Playwright turns background networking off by default, which would
    // keep Chrome from reaching its push service.
    ignoreDefaultArgs: ["--disable-background-networking"],
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`/dev/sign-in?as=${DEV_SUBJECT}`);
    await page.goto("/settings/notifications");
    await page.getByTestId("notifications-turn-on").click();
    await expect(page.getByTestId("notifications-browser-on")).toBeVisible({ timeout: 30_000 });
    const [row] = await queryD1<{ push_service: string }>(
      `SELECT push_service FROM push_subscription WHERE workspace_id = '${workspaceId}'`,
    );
    await page.getByTestId("notifications-webhook-url").fill(hooks.url);
    await page.getByTestId("notifications-webhook-save").click();
    const secret = (await page.getByTestId("notifications-secret-value").textContent()) ?? "";

    await page.goto("/");
    await startFromHome(page, `${LANE_TITLE} pick a database ${Date.now().toString(36)}`);
    const sessionId = new URL(page.url()).pathname.split("/").pop() as string;
    const other = await context.newPage();
    await other.goto("/settings/profile");
    await other.bringToFront();
    const background = await page.evaluate(() => document.visibilityState);

    // The model names the session, and its notification carries that name.
    await expect
      .poll(
        async () => {
          const [named] = await queryD1<{ title: string }>(
            `SELECT title FROM session_index WHERE session_id = '${sessionId}'`,
          );
          const shown = await other.evaluate(async () =>
            (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => n.title),
          );
          return named !== undefined && shown.includes(named.title);
        },
        { timeout: 240_000, intervals: [2000] },
      )
      .toBe(true);
    await expect.poll(() => badge(page), { timeout: 60_000 }).toBe("(1) OnCue");
    await other.screenshot({ path: `${EVIDENCE}other-tab.png` });
    await expect.poll(() => hooks.received.length, { timeout: 30_000 }).toBeGreaterThan(0);
    const delivery = hooks.received.at(-1);

    await page.bringToFront();
    const card = page.getByTestId("question-card");
    await card.getByText("SQLite").click();
    await card.getByRole("button", { name: /Submit/ }).click();
    await expect.poll(() => badge(page), { timeout: 60_000 }).toBe("OnCue");

    writeFileSync(
      `${EVIDENCE}evidence.json`,
      `${JSON.stringify(
        {
          pushService: row?.push_service,
          backgroundTab: background,
          webhookSignatureVerified: delivery !== undefined && signatureVerifies(secret, delivery),
        },
        null,
        2,
      )}\n`,
    );
    expect(row?.push_service).toBe("fcm.googleapis.com");
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
    await model.setMode("ok");
    await Promise.all([github.close(), model.close(), controller.close(), hooks.close()]);
  }
});
