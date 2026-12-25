import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { DOUBLE_MODAL_PAIR, existingIdsFor, seedStatements } from "../scripts/seed-local";
import { deriveWorkspaceId } from "../worker/auth/register";
import { MAX_QUIET_REPEATS_PER_RUN } from "../worker/session/permission-asks";
import { ASK_SCRIPTS } from "../worker/test/provider-double";
import { scan } from "./a11y-scan";
import { appOrigin } from "./app-origin";
import { cascadeDelete } from "./cascade-delete";
import { devGitHubSeed } from "./dev-github-world";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome as sendFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { startProviderDouble } from "./provider-double-server";
import { startControllerDouble } from "./sandbox-controller-double";
import {
  DEV_SUBJECT,
  LANE_APPROVAL_HOLD_SECONDS,
  LANE_IDLE_ALARM_SECONDS,
} from "./setup-local-auth.mjs";
import { openWorked } from "./worked";

/**
 * Agent permissions (record 09) on the real Worker, session objects, bridge,
 * and OpenCode, with the model scripted by the provider double: a task
 * carrying an `ASK_SCRIPTS` marker (`worker/test/provider-double.ts`) makes the
 * "model" start a subagent, read `.env`, read outside the project, or repeat a
 * call, and OpenCode's own gate asks. The object answers a path outside the
 * project and a run's first repeated calls without a card, so the cards here
 * come from subagent starts, secret files, and repeats past those.
 * Nothing in a double knows an approval exists.
 *
 * Runs in its own project because it changes the dev workspace's approval
 * default, which every session of that workspace reads. Every lane starts
 * from the default: the settings are reset before each.
 */

const SHOTS = fileURLToPath(new URL("../test-results/screenshots/approvals/", import.meta.url));

/** A real sandbox start and a real OpenCode, with room to spare. */
const ASK_MS = 120_000;

const LANE_TITLE = "Approvals,";

test.describe.configure({ mode: "serial" });
test.setTimeout(300_000);

let closers: Array<() => Promise<void>> = [];
let workspaceId = "";

/** The dev subject's rows, as `pnpm dev` writes them, since Playwright's own server seeds nothing. */
async function seedDevWorkspace(): Promise<void> {
  const keyringSecret = devVars().get("ONCUE_BROKER_KEYRING");
  if (keyringSecret === undefined) {
    throw new Error(
      "apps/web/.dev.vars has no keyring; run `node apps/web/e2e/setup-local-auth.mjs`",
    );
  }
  await queryD1Batch(
    await seedStatements({
      subject: DEV_SUBJECT,
      keyringSecret,
      modalPair: DOUBLE_MODAL_PAIR,
      modalWorkspaceName: "oncue-local-double",
      existing: await existingIdsFor(DEV_SUBJECT, queryD1),
    }),
  );
  workspaceId = await deriveWorkspaceId(DEV_SUBJECT);
  await cascadeDelete(
    [
      {
        table: "session_index",
        where: `workspace_id = '${workspaceId}' AND title LIKE '${LANE_TITLE}%'`,
      },
    ],
    queryD1Batch,
  );
  await resetApprovals();
}

/** The default: ask, and nothing saved. */
async function resetApprovals(): Promise<void> {
  await queryD1Batch([
    `DELETE FROM workspace_approval_rule WHERE workspace_id = '${workspaceId}'`,
    `DELETE FROM workspace_approval_setting WHERE workspace_id = '${workspaceId}'`,
    `DELETE FROM workspace_limits WHERE workspace_id = '${workspaceId}'`,
  ]);
}

test.beforeAll(async () => {
  const origin = await appOrigin();
  const github = await startGitHubDouble(undefined, origin);
  await github.setState(devGitHubSeed());
  const model = await startProviderDouble();
  await model.setMode("ok");
  const controller = await startControllerDouble({ controlPlaneOrigin: origin });
  closers = [() => github.close(), () => model.close(), () => controller.close()];
  await seedDevWorkspace();
});

test.beforeEach(async () => {
  await resetApprovals();
});

test.afterAll(async () => {
  await resetApprovals();
  for (const close of closers) {
    await close();
  }
});

async function signIn(page: Page): Promise<void> {
  await page.goto(`/dev/sign-in?as=${DEV_SUBJECT}`);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 30_000 });
}

async function goHome(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 30_000 });
}

/** Sends a task from Home and waits for the new session's screen. */
async function startFromHome(page: Page, text: string): Promise<void> {
  await sendFromHome(page, `${LANE_TITLE} ${text}`);
}

/** Sends the next message in the open session. */
async function sendInSession(page: Page, text: string): Promise<void> {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
}

async function chooseMode(page: Page, name: string): Promise<void> {
  await page.getByTestId("approval-mode").click();
  const menu = page.getByRole("menu");
  await expect(menu.getByText("How should agent actions be approved?")).toBeVisible();
  await menu.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
  await expect(menu).toBeHidden();
}

const card = (page: Page) => page.getByTestId("permission-card");
/** The card's answers, in order, without its collapse control. */
const answers = (page: Page) =>
  card(page).locator(
    '[data-testid^="permission-allow-"] [data-label], [data-testid="permission-deny"] [data-label]',
  );

/** The workspace's default as D1 holds it, which is what the object decides by. */
async function storedDefault(): Promise<string | null> {
  const rows = await queryD1<{ default_mode: string }>(
    `SELECT default_mode FROM workspace_approval_setting WHERE workspace_id = '${workspaceId}'`,
  );
  return rows[0]?.default_mode ?? null;
}
const lines = (page: Page) => page.getByTestId("row-permission");

/**
 * Waits for the session's `runs`th run to end. A run that changed nothing ends
 * without a word under the reply, so its outcome row is the sign.
 */
async function runDone(page: Page, runs = 1): Promise<void> {
  await expect(page.locator("[data-testid='row-run'][data-outcome]")).toHaveCount(runs, {
    timeout: ASK_MS,
  });
}

/** The accessibility audit in the dark theme, back to light after. */
async function scanDark(page: Page, label: string): Promise<void> {
  await page.emulateMedia({ colorScheme: "dark" });
  await scan(page, label, "dark");
  await page.emulateMedia({ colorScheme: "light" });
}

/** One picture per theme and width: the page as a person sees it. */
async function shoot(page: Page, name: string, prepare?: () => Promise<void>): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  const desktop = page.viewportSize() ?? { width: 1280, height: 800 };
  for (const [width, height] of [
    [1280, 800],
    [375, 812],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await prepare?.();
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${SHOTS}${name}-${theme}-${width}.png` });
      await page.keyboard.press("Escape");
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(desktop);
}

test("the picker on Home shows the next session's mode, opens by keyboard, and changes it", async ({
  page,
}) => {
  await signIn(page);
  const picker = page.getByTestId("approval-mode");
  await expect(picker).toHaveAttribute("data-mode", "ask");
  await expect(picker).toHaveAccessibleName(/^Approvals: Ask each time/);
  await expect(page.getByTestId("approval-mode-chip")).toHaveText("Ask each time");

  // Keyboard: focus, open, move with the arrows, choose with Enter.
  await picker.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
  await expect(menu.getByRole("menuitemradio", { name: /^Ask each time/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await scan(page, "approval menu");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitemradio", { name: /^Allow for this session/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(picker).toHaveAttribute("data-mode", "session");
  await expect(picker).toBeFocused();

  for (const [mode, name] of [
    ["ask", "Ask each time"],
    ["session", "Allow for this session"],
    ["always", "Always allow"],
  ] as const) {
    await chooseMode(page, name);
    await expect(picker).toHaveAttribute("data-mode", mode);
    await shoot(page, `picker-menu-${mode}`, async () => {
      await picker.click();
      await expect(page.getByRole("menu")).toBeVisible();
    });
    await shoot(page, `picker-chip-${mode}`);
  }
  await expect(page.getByTestId("approval-mode-chip")).toHaveText("Always allow");
  await scanDark(page, "approval chip");
  // Always is the workspace's: a reload still shows it.
  await page.reload();
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "always");
  await chooseMode(page, "Ask each time");
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "ask");
  await page.reload();
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "ask");
});

test("a subagent start asks, Allow once lets it through, and the next start asks again", async ({
  page,
}) => {
  await signIn(page);
  await startFromHome(page, "start twice [double: start subagent twice]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await expect(page.getByTestId("permission-title")).toHaveText(
    "Start the general subagent: Look around",
  );
  await expect(card(page)).toContainText("Starting a subagent");
  await expect(page.getByTestId("permission-wait")).toHaveText(
    "Starting a subagent · Waiting for you",
  );
  await expect(page.getByTestId("permission-wait")).toHaveAttribute("data-wait", "waiting");
  await expect(answers(page)).toHaveText([
    "Allow once",
    "Allow for this session",
    "Always allow",
    "Deny",
  ]);
  await scan(page, "permission card");
  await scanDark(page, "permission card");
  await shoot(page, "card-start-subagent");

  await card(page).getByTestId("permission-allow-once").click();
  await expect(page.getByTestId("permission-title")).toHaveText(
    "Start the general subagent: Look again",
    { timeout: ASK_MS },
  );
  await card(page).getByTestId("permission-deny").click();
  await runDone(page);
  await expect(lines(page)).toHaveText([
    "Allowed once: start the general subagent: Look around",
    "Denied: start the general subagent: Look again",
  ]);
  // Only the allowed start ran.
  await expect(page.getByTestId("row-agent")).toHaveCount(1);
  await shoot(page, "timeline-lines");
});

test("Allow for this session on a card stops asking about its kind of request within the session, and leaves the mode", async ({
  page,
}) => {
  await signIn(page);
  await startFromHome(page, "session rule [double: start subagent twice]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await card(page).getByTestId("permission-allow-session").click();
  await runDone(page);
  // A card answers only for its own category; only the picker changes the mode.
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "ask");
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page)).toHaveText([
    "Allowed for this session: start the general subagent: Look around",
    "Allowed for this session: start the general subagent: Look again",
  ]);

  // The menu in a session: choosing "Allow for this session" applies to every
  // category but secret files from the next ask, here a repeat past the quiet ones.
  await chooseMode(page, "Allow for this session");
  await expect(page.getByTestId("approval-mode-chip")).toHaveText("This session");
  await sendInSession(page, "again [double: repeat 13 times]");
  await runDone(page, 2);
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page).last()).toHaveText(
    "Allowed for this session: repeat bash a third time in a row",
  );
});

test("Home's Allow for this session starts the session allowing", async ({ page }) => {
  await signIn(page);
  await chooseMode(page, "Allow for this session");
  await startFromHome(page, "from home [double: start subagent]");
  await runDone(page);
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "session");
  await expect(lines(page)).toHaveText([
    "Allowed for this session: start the general subagent: Look around",
  ]);
});

test("a path outside the project never asks, and the run finishes", async ({ page }) => {
  await signIn(page);
  await startFromHome(page, "outside [double: read outside twice]");
  await runDone(page);
  // Allowed before any mode or rule: no card, and nothing for the timeline to record.
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page)).toHaveCount(0);
  await openWorked(page);
  await expect(page.getByText("Read 2 files", { exact: true })).toBeVisible();

  // A command on a path outside the project does not ask either.
  await sendInSession(page, "outside again [double: cat outside]");
  await runDone(page, 2);
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page)).toHaveCount(0);
});

test("a secret file still asks under Always allow, offers only Allow once or Deny, and Deny reaches the agent", async ({
  page,
}) => {
  await signIn(page);
  await chooseMode(page, "Always allow");
  // Always allow is in force before the task goes: the picker and the row the object reads.
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "always");
  await expect.poll(storedDefault).toBe("always");
  await startFromHome(page, "env [double: read env]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await expect(card(page).locator('[data-category="secret_file"]').first()).toBeVisible();
  await expect(page.getByTestId("permission-title")).toHaveText(/^Read \S*\.env, a secret file$/);
  await expect(answers(page)).toHaveText(["Allow once", "Deny"]);
  await shoot(page, "card-secret-file");
  await card(page).getByTestId("permission-deny").click();
  await runDone(page);
  await expect(lines(page)).toHaveText([/^Denied: read \S*\.env, a secret file$/]);
  // The read failed with the denial, and the run went on to answer.
  await openWorked(page);
  await expect(page.getByText("Read 1 file (1 failed)", { exact: true })).toBeVisible();
});

test("Always allow on a card carries to a new session and shows in Settings; Forget there restores asking", async ({
  page,
}) => {
  await signIn(page);
  await startFromHome(page, "always [double: start subagent]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await expect(page.getByTestId("permission-title")).toHaveText(
    "Start the general subagent: Look around",
  );
  await card(page).getByTestId("permission-allow-always").click();
  await runDone(page);
  // The answer saved its category only; the mode is unchanged.
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "ask");
  await expect(lines(page)).toHaveText(["Always allowed: start the general subagent: Look around"]);

  await goHome(page);
  await startFromHome(page, "carried [double: start subagent]");
  await runDone(page);
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page)).toHaveText(["Always allowed: start the general subagent: Look around"]);

  // Settings lists the saved rule beside an unchanged default, and forgets it.
  await page.goto("/settings/agent-permissions");
  await expect(page.getByTestId("approval-default-ask")).toHaveAttribute("data-checked", "true");
  const forget = page.getByRole("button", { name: "Forget Starting a subagent" });
  await expect(forget).toBeVisible();
  await scan(page, "agent permissions settings");
  await scanDark(page, "agent permissions settings");
  await shoot(page, "settings-agent-permissions");
  await forget.click();
  await expect(forget).toHaveCount(0);

  // Back to asking: Home's picker says so, and the next start shows a card.
  await goHome(page);
  await expect(page.getByTestId("approval-mode")).toHaveAttribute("data-mode", "ask");
  await startFromHome(page, "asks again [double: start subagent]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await card(page).getByTestId("permission-deny").click();
  await runDone(page);
});

test("a run's first repeated calls do not ask, and past them a repeated call asks as a repeated action", async ({
  page,
}) => {
  // The long script repeats one call often enough that its last ask is the first past the quiet ones.
  expect((ASK_SCRIPTS["[double: repeat 13 times]"]?.[0]?.length ?? 0) - 2).toBe(
    MAX_QUIET_REPEATS_PER_RUN + 1,
  );
  await signIn(page);
  await startFromHome(page, "repeat [double: repeat]");
  await runDone(page);
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page)).toHaveCount(0);

  await sendInSession(page, "repeat on [double: repeat 13 times]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await expect(page.getByTestId("permission-title")).toHaveText(
    "Repeat bash a third time in a row",
  );
  await expect(card(page)).toContainText("Repeating an action");
  await expect(card(page)).not.toContainText("echo again");
  await shoot(page, "card-repeated-action");
  await card(page).getByTestId("permission-allow-once").click();
  await runDone(page, 2);
  await expect(card(page)).toHaveCount(0);
  await expect(lines(page)).toHaveText(["Allowed once: repeat bash a third time in a row"]);
});

test("denying a repeated call ends the run as the agent stopping, not a failure", async ({
  page,
}) => {
  await signIn(page);
  await startFromHome(page, "repeat denied [double: repeat 13 times]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  await card(page).getByTestId("permission-deny").click();
  await runDone(page);
  await expect(lines(page)).toHaveText(["Denied: repeat bash a third time in a row"]);
  await expect(page.getByText(/Failed while running/)).toHaveCount(0);
});

test("a card nobody answers waits, parks the run with its sandbox, and Allow once resumes it", async ({
  page,
}) => {
  // The run parks after the longer of the idle period and the hold, then the
  // stop checkpoints; the answer then starts a new sandbox.
  const parkSeconds = Math.max(LANE_IDLE_ALARM_SECONDS, LANE_APPROVAL_HOLD_SECONDS);
  test.setTimeout(2 * ASK_MS + (parkSeconds + 150) * 1000);
  await signIn(page);
  await startFromHome(page, "nobody answers [double: start subagent]");
  await expect(card(page)).toBeVisible({ timeout: ASK_MS });
  const wait = page.getByTestId("permission-wait");
  await expect(wait).toHaveAttribute("data-wait", "waiting");

  // Silence denies nothing: the card stays, and says the sandbox stopped.
  await expect(wait).toHaveAttribute("data-wait", "parked", {
    timeout: (parkSeconds + 120) * 1000,
  });
  await expect(wait).toContainText("The sandbox has stopped. Answering starts it again.");
  await expect(card(page)).toBeVisible();
  await shoot(page, "card-parked");

  await card(page).getByTestId("permission-allow-once").click();
  await expect(card(page)).toHaveCount(0, { timeout: ASK_MS });
  await runDone(page);
  // The answer allowed the call; the agent's redo, if it made one, passed without a card.
  await expect(lines(page).first()).toHaveText(
    "Allowed once: start the general subagent: Look around",
  );
  await expect(lines(page).filter({ hasText: /^Denied|Ended without an answer/ })).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);
});

test("the spending limit saves the workspace's amounts through the Worker and reads them back", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/settings/spending");
  await expect(page.getByRole("heading", { name: "Spending limit" })).toBeVisible();
  const warn = page.getByTestId("spending-warn");
  const pause = page.getByTestId("spending-pause");
  await expect(warn).toBeEnabled();
  try {
    await warn.fill("3");
    await pause.fill("6.50");
    await page.getByTestId("spending-save").click();
    await expect(page.getByText("Saved")).toBeVisible();

    await page.reload();
    await expect(warn).toHaveValue("3");
    await expect(pause).toHaveValue("6.50");

    // The form refuses a warning above the pause before anything is sent.
    await warn.fill("7");
    await page.getByTestId("spending-save").click();
    await expect(page.getByTestId("spending-form-problem")).toBeVisible();
  } finally {
    // Other lanes share the workspace, so its amounts go back to the defaults.
    await queryD1(`DELETE FROM workspace_limits WHERE workspace_id = '${workspaceId}'`);
  }
});
