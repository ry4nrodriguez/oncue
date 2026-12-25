import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
  DOUBLE_MODAL_PAIR,
  existingIdsFor,
  SEED_ACCOUNT_LOGIN,
  SEED_GITHUB_LOGIN,
  SEED_GITHUB_USER_ID,
  SEED_INSTALLATION_ID,
  SEED_REPOSITORIES,
  SEED_USER_TOKEN,
  seedStatements,
} from "../scripts/seed-local";
import { appOrigin, DEFAULT_APP_ORIGIN } from "./app-origin";
import { createSeedRepository } from "./github-bare-repo";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { PREVIEW_REPOSITORY_FILES } from "./preview-fixture";
import { type RunningDouble, startProviderDouble } from "./provider-double-server";
import { expectRuntimeReady } from "./runtime-ready";
import { type RunningControllerDouble, startControllerDouble } from "./sandbox-controller-double";
import { DEV_SUBJECT, LANE_IDLE_ALARM_SECONDS } from "./setup-local-auth.mjs";

/**
 * The live preview (records 09 and 13), end to end against the real Worker,
 * session object, bridge, relay, and OpenCode. The controller double plays
 * only Modal's part: it gives each sandbox a loopback port and names it as
 * the tunnel. The bridge's dev host holds that port and splices it to the real
 * relay, as root does in the image. The app is at `localhost`, the preview at
 * `127.0.0.1`: two sites, as OnCue's and Modal's are.
 */

const APP = "acme/api";
const NO_APP = "acme/legacy";

const FILES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  [APP]: PREVIEW_REPOSITORY_FILES,
  [NO_APP]: { "README.md": "No app here.\n" },
};

let ORIGIN = DEFAULT_APP_ORIGIN;
let closers: Array<() => Promise<void>> = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  ORIGIN = await appOrigin();
  const seeded = SEED_REPOSITORIES.map((repository) => ({
    repository,
    seed: createSeedRepository(repository.fullName, "main", FILES[repository.fullName] ?? {}),
  }));
  const github = await startGitHubDouble(undefined, ORIGIN);
  await github.setState({
    users: [{ id: SEED_GITHUB_USER_ID, login: SEED_GITHUB_LOGIN }],
    installations: [
      {
        installationId: SEED_INSTALLATION_ID,
        account: { login: SEED_ACCOUNT_LOGIN, type: "Organization" },
        appSlug: "oncue-local",
        visibleToUserIds: [SEED_GITHUB_USER_ID],
      },
    ],
    repositoriesByInstallation: {
      [SEED_INSTALLATION_ID]: seeded.map(({ repository, seed }) => ({
        ...repository,
        cloneUrl: seed.cloneUrl,
      })),
    },
    refsByRepository: Object.fromEntries(
      seeded.map(({ repository, seed }) => [repository.fullName, { main: seed.sha }]),
    ),
    userTokens: { [SEED_USER_TOKEN]: SEED_GITHUB_USER_ID },
  });
  const provider: RunningDouble = await startProviderDouble();
  const controller: RunningControllerDouble = await startControllerDouble({
    controlPlaneOrigin: ORIGIN,
  });
  closers = [() => github.close(), () => provider.close(), () => controller.close()];
  await queryD1Batch(
    await seedStatements({
      subject: DEV_SUBJECT,
      keyringSecret: devVars().get("ONCUE_BROKER_KEYRING") as string,
      modalPair: DOUBLE_MODAL_PAIR,
      modalWorkspaceName: "oncue-local-double",
      existing: await existingIdsFor(DEV_SUBJECT, queryD1),
    }),
  );
});

test.afterAll(async () => {
  for (const close of closers) {
    await close();
  }
});

test.afterEach(async ({ page }, info) => {
  if (info.status !== "passed") {
    const text = await page
      .evaluate(() => document.body.innerText)
      .catch((error: unknown) => `(no page text: ${String(error)})`);
    console.log(`page text at failure:\n${text}`);
  }
});

/** Home on `fullName`, a message sent, and the session open with its sandbox ready. */
async function launch(page: Page, fullName: string, text: string): Promise<void> {
  // The browser stays on the configured origin (`localhost`); `ORIGIN` is
  // whichever spelling Node reached, which on Linux can be `[::1]`.
  await page.goto(`/dev/sign-in?as=${DEV_SUBJECT}`);
  await startFromHome(page, text, { repository: fullName });
  await expectRuntimeReady(page.getByTestId("row-sandbox").first());
}

/**
 * Brings the side panel's Preview tab to the front: from its tab if the panel
 * already shows one, else from the panel's list of views or its "+", opening
 * the panel first only when it is closed, since a toggle would close it.
 */
async function openPreview(page: Page): Promise<void> {
  const pane = page.getByTestId("panel-preview");
  if (await pane.isVisible()) {
    return;
  }
  const panel = page.getByTestId("session-panel");
  if (!(await panel.isVisible())) {
    await page.getByTestId("panel-toggle").click();
    await expect(panel).toBeVisible();
  }
  const tab = page.getByTestId("panel-tab-preview");
  const launch = page.getByTestId("panel-open-preview");
  if (await tab.isVisible()) {
    await tab.click();
  } else if (await launch.isVisible()) {
    await launch.click();
  } else {
    await page.getByRole("button", { name: "Open another tab" }).click();
    await page.getByRole("menuitem", { name: "Preview" }).click();
  }
  await expect(pane).toBeVisible();
}

async function frameSrc(page: Page): Promise<string> {
  const frame = page.getByTestId("preview-frame");
  await expect(frame).toBeVisible({ timeout: 60_000 });
  return (await frame.getAttribute("src")) ?? "";
}

/** What a browser with no cookie of the preview's gets for `url`. */
async function statusIn(context: BrowserContext, url: string): Promise<number> {
  const page = await context.newPage();
  const response = await page.goto(url);
  const status = response?.status() ?? 0;
  await page.close();
  return status;
}

test("the Preview tab starts the app and shows it, hot WebSocket and all, from its own host", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await launch(page, APP, "Say hello.");
  await openPreview(page);

  const src = await frameSrc(page);
  const previewOrigin = new URL(src).origin;
  expect(previewOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(previewOrigin).not.toBe(new URL(page.url()).origin);
  const app = page.frameLocator('[data-testid="preview-frame"]');
  await expect(app.locator("#title")).toHaveText("Preview fixture", { timeout: 30_000 });
  // The app's own WebSocket, through the relay: the count rises.
  await expect
    .poll(async () => Number(await app.locator("#ticks").textContent()), { timeout: 15_000 })
    .toBeGreaterThan(2);

  // Fill the screen: the preview covers the window, and Escape puts it back
  // in the panel without loading the app again.
  const frame = page.frames().find((candidate) => candidate.url().startsWith(previewOrigin));
  expect(frame).toBeDefined();
  await frame?.evaluate(() => {
    (window as unknown as { laneMark?: boolean }).laneMark = true;
  });
  const shell = page.getByTestId("preview-app");
  const fill = page.getByTestId("preview-fill");
  await expect(fill).toHaveAttribute("aria-pressed", "false");
  await fill.click();
  await expect(shell).toHaveAttribute("data-filled", "true");
  await expect(fill).toHaveAttribute("aria-pressed", "true");
  const viewport = page.viewportSize();
  const filled = await shell.boundingBox();
  expect(filled).toMatchObject({ x: 0, y: 0, width: viewport?.width, height: viewport?.height });
  await page.keyboard.press("Escape");
  await expect(shell).toHaveAttribute("data-filled", "false");
  const back = await shell.boundingBox();
  expect(back?.width ?? 0).toBeLessThan(viewport?.width ?? 0);
  expect(await frameSrc(page)).toBe(src);
  expect(
    await frame?.evaluate(() => (window as unknown as { laneMark?: boolean }).laneMark === true),
  ).toBe(true);

  // A path typed in the toolbar loads on a fresh ticket.
  await page.getByTestId("preview-path").fill("/about");
  await page.getByTestId("preview-reload").click();
  await expect(app.locator("#title")).toHaveText("About the fixture", { timeout: 15_000 });
  const second = await frameSrc(page);
  expect(second).not.toBe(src);

  // The first ticket was used: anyone loading it again, here or elsewhere, is refused.
  const stranger = await browser.newContext();
  expect(await statusIn(stranger, src)).toBe(401);
  // The raw host with no cookie is refused.
  expect(await statusIn(stranger, `${previewOrigin}/`)).toBe(401);
  await stranger.close();

  // Open in new tab: OnCue's page asks for a ticket of its own and replaces itself.
  const [tab] = await Promise.all([
    page.context().waitForEvent("page"),
    page.getByTestId("preview-open-tab").click(),
  ]);
  await expect(tab.locator("#title")).toHaveText("About the fixture", { timeout: 30_000 });
  expect(new URL(tab.url()).origin).toBe(previewOrigin);
  expect(tab.url()).not.toContain("ticket=");
  expect(await tab.evaluate(() => window.opener === null)).toBe(true);
  await tab.close();

  // Stop and start again from the panel.
  await page.getByTestId("preview-stop-app").click();
  await page.getByTestId("preview-start").click({ timeout: 30_000 });
  await expect(app.locator("#title")).toHaveText(/Preview fixture|About the fixture/, {
    timeout: 60_000,
  });
  // The fixture's port is fixed, so this session's app gives it back before the next test's starts.
  await page.getByTestId("preview-stop-app").click();
  await expect(page.getByTestId("preview-start")).toBeVisible({ timeout: 30_000 });
});

test("an idle stop takes the preview away, and a resume brings it back on a new host", async ({
  page,
}) => {
  test.setTimeout(420_000);
  await launch(page, APP, "Say hello.");
  await openPreview(page);
  const first = new URL(await frameSrc(page)).origin;

  await expect(page.getByTestId("preview-stopped")).toBeVisible({
    timeout: (LANE_IDLE_ALARM_SECONDS + 150) * 1000,
  });
  await expect(page.getByTestId("preview-frame")).toHaveCount(0);

  await page.getByRole("textbox", { name: "Message" }).fill("Say hello again.");
  await page.getByRole("button", { name: "Send message" }).click();
  const second = new URL(await frameSrc(page)).origin;
  expect(second).not.toBe(first);
  await expect(page.frameLocator('[data-testid="preview-frame"]').locator("#title")).toHaveText(
    "Preview fixture",
    { timeout: 30_000 },
  );
});

test("a repository with no start command is told how to add one", async ({ page }) => {
  test.setTimeout(180_000);
  await launch(page, NO_APP, "Say hello.");
  await openPreview(page);
  await expect(page.getByTestId("preview-not-declared")).toContainText(".oncue/project.yaml", {
    timeout: 60_000,
  });
  await expect(page.getByTestId("preview-frame")).toHaveCount(0);
});
