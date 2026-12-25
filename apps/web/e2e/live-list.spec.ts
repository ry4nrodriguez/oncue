import { type Browser, expect, type Page, test } from "@playwright/test";
import { DOUBLE_MODAL_PAIR, existingIdsFor, seedStatements } from "../scripts/seed-local";
import { nameMarker } from "../worker/test/provider-double";
import { appOrigin } from "./app-origin";
import { devGitHubSeed } from "./dev-github-world";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { pointerOffSidebar } from "./pointer";
import { type RunningDouble, startProviderDouble } from "./provider-double-server";
import { startControllerDouble } from "./sandbox-controller-double";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";

/**
 * One browser's change to a session shows in another's sidebar, with no
 * reload, no click, and no focus change there: a new session, its generated
 * name, "Needs you", the run's end, archive, restore, and delete. Two separate
 * browser contexts hold the real Worker's workspace socket, and the real
 * session object, bridge, and OpenCode make the state changes.
 *
 * Runs in its own project because it reseeds the GitHub double, switches the
 * provider double's mode, and serves the controller double's port.
 */

/** How soon the other browser must show a change. */
const SHOWN_WITHIN_MS = 2_000;

/** A real sandbox start and a real OpenCode, with room to spare. */
const ASKED_MS = 150_000;

let closers: Array<() => Promise<void>> = [];
let provider: RunningDouble | null = null;

test.beforeAll(async () => {
  const origin = await appOrigin();
  const github = await startGitHubDouble(undefined, origin);
  await github.setState(devGitHubSeed());
  provider = await startProviderDouble();
  const model = provider;
  await model.setMode("ask_question");
  const controller = await startControllerDouble({ controlPlaneOrigin: origin });
  closers = [() => github.close(), () => model.close(), () => controller.close()];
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
  await provider?.setMode("ok");
  for (const close of closers) {
    await close();
  }
});

async function signedIn(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  // Development renders effects twice, so the first socket is dropped at once;
  // whichever one is accepted counts.
  const accepted = new Promise<void>((resolve) => {
    page.on("websocket", (socket) => {
      socket.on("framereceived", (frame) => {
        if (String(frame.payload).includes("workspace.connected")) {
          resolve();
        }
      });
    });
  });
  await page.goto(`/dev/sign-in?as=${DEV_SUBJECT}`);
  await accepted;
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 30_000 });
  // A new page's pointer rests at the top-left, over the sidebar's hover rail,
  // and the revealed sidebar's wordmark would cover the shell's pin button.
  await pointerOffSidebar(page);
  const pin = page.getByRole("button", { name: "Pin sidebar open" }).first();
  if (await pin.isVisible()) {
    await pin.click();
  }
  return page;
}

/** The session's link wherever the sidebar lists it; a busy one is listed twice. */
function rowIn(page: Page, sessionId: string) {
  return page.getByTestId("sidebar").locator(`a[href$="/sessions/${sessionId}"]`).first();
}

function dotIn(page: Page, sessionId: string) {
  return rowIn(page, sessionId).getByTestId("session-status-dot");
}

async function rowMenu(page: Page, sessionId: string, item: string): Promise<void> {
  const row = rowIn(page, sessionId).locator("..");
  await row.hover();
  await row.getByRole("button", { name: /^Options for/ }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

test("what one browser does to a session shows in another's list within two seconds", async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const watcher = await signedIn(browser);
  const actor = await signedIn(browser);
  // Any of these in the watcher would make the test prove nothing.
  let reloads = 0;
  watcher.on("framenavigated", () => {
    reloads += 1;
  });
  await watcher.evaluate(() => {
    const told = window as unknown as { focusEvents: number };
    told.focusEvents = 0;
    window.addEventListener("focus", () => {
      told.focusEvents += 1;
    });
    document.addEventListener("visibilitychange", () => {
      told.focusEvents += 1;
    });
  });
  const soon = { timeout: SHOWN_WITHIN_MS };

  // Created, with nothing of this session working when it appears.
  const name = `Pick a store ${Date.now().toString(36)}`;
  await startFromHome(actor, `Live list, pick a database ${nameMarker(name)}`);
  const sessionId = new URL(actor.url()).pathname.split("/").at(-1) as string;
  await expect(rowIn(watcher, sessionId)).toBeVisible(soon);

  // Renamed: the model's short name replaces the first line, in D1 and then in the list.
  await expect
    .poll(
      async () =>
        (
          await queryD1<{ title: string }>(
            `SELECT title FROM session_index WHERE session_id = '${sessionId}'`,
          )
        )[0]?.title,
      { timeout: 30_000, intervals: [100] },
    )
    .toBe(name);
  await expect(rowIn(watcher, sessionId)).toContainText(name, soon);

  // Needs you: the agent's question, as the actor's own socket shows it.
  const card = actor.getByTestId("question-card");
  await expect(card).toBeVisible({ timeout: ASKED_MS });
  await expect(dotIn(watcher, sessionId)).toHaveAttribute("data-activity", "needs_you", soon);

  // Answered there: the reason goes here, then the run's end shows.
  await card.getByText("SQLite").click();
  await card.getByRole("button", { name: /Submit/ }).click();
  await expect(card).toHaveCount(0);
  await expect(dotIn(watcher, sessionId)).not.toHaveAttribute("data-activity", "needs_you", soon);
  await expect(actor.locator("[data-testid='row-run'][data-outcome]").last()).toBeVisible({
    timeout: ASKED_MS,
  });
  await expect(dotIn(watcher, sessionId)).toHaveAttribute("data-activity", "finished", soon);

  // Archived and restored, with no session working anywhere.
  await expect(dotIn(actor, sessionId)).toHaveAttribute("data-activity", "idle", soon);
  await rowMenu(actor, sessionId, "Archive");
  await expect(actor.getByTestId("archived-notice")).toBeVisible({ timeout: 15_000 });
  await expect(rowIn(watcher, sessionId)).toBeHidden(soon);
  await actor.getByTestId("unarchive-session").click();
  await expect(actor.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 15_000 });
  await expect(rowIn(watcher, sessionId)).toBeVisible(soon);

  // Deleted.
  await actor
    .getByTestId("session-header")
    .getByRole("button", { name: /^Options for/ })
    .click();
  await actor.getByRole("menuitem", { name: "Delete" }).click();
  await actor.getByTestId("delete-session-confirm").click();
  await expect(rowIn(watcher, sessionId)).toHaveCount(0, soon);

  expect(reloads).toBe(0);
  expect(
    await watcher.evaluate(() => (window as unknown as { focusEvents: number }).focusEvents),
  ).toBe(0);
  await watcher.context().close();
  await actor.context().close();
});
