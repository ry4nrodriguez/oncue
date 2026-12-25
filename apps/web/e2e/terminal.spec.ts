import { expect, type Page, test } from "@playwright/test";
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
import { deriveWorkspaceId } from "../worker/auth/register";
import { scan } from "./a11y-scan";
import { appOrigin, DEFAULT_APP_ORIGIN } from "./app-origin";
import { cascadeDelete } from "./cascade-delete";
import { createSeedRepository } from "./github-bare-repo";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { type RunningDouble, startProviderDouble } from "./provider-double-server";
import { expectRuntimeReady } from "./runtime-ready";
import { startControllerDouble } from "./sandbox-controller-double";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";

/**
 * The Terminal tab end to end (records 02 and 13): the real Worker, session
 * object, bridge bundle, local supervisor, and terminal host, with a real
 * login shell on this machine where a sandbox would run one as the agent's
 * user. It opens a shell from the browser, runs a command, resizes it with the
 * window, reattaches after a reload from the bridge's scrollback, shows that
 * escapes printed by the shell reach nothing outside the screen, and closes.
 *
 * Runs in its own project because it serves the controller double's port.
 */

const LANE_TITLE = "Terminal lane,";
/** How late the emulator's chunk arrives: long past a typed line on a quiet machine. */
const XTERM_DELAY_MS = 2_000;
const REPOSITORY = SEED_REPOSITORIES[0]?.fullName as string;

let ORIGIN = DEFAULT_APP_ORIGIN;
let closers: Array<() => Promise<void>> = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  ORIGIN = await appOrigin();
  const seeded = SEED_REPOSITORIES.map((repository) => ({
    repository,
    seed: createSeedRepository(repository.fullName, "main", {}),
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
  await provider.setMode("ok");
  const controller = await startControllerDouble({ controlPlaneOrigin: ORIGIN });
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
  const workspaceId = await deriveWorkspaceId(DEV_SUBJECT);
  await cascadeDelete(
    [
      {
        table: "session_index",
        where: `workspace_id = '${workspaceId}' AND title LIKE '${LANE_TITLE}%'`,
      },
    ],
    queryD1Batch,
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

/**
 * Records, in the page, every way an escape could act outside the screen:
 * a clipboard write, a window opened, a notification, and a title change.
 */
async function watchSideEffects(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __sideEffects: string[] }).__sideEffects = seen;
    if (navigator.clipboard !== undefined) {
      navigator.clipboard.writeText = async () => {
        seen.push("clipboard.writeText");
      };
      navigator.clipboard.write = async () => {
        seen.push("clipboard.write");
      };
    }
    const exec = document.execCommand.bind(document);
    document.execCommand = (command: string, ...rest: unknown[]) => {
      if (command === "copy") {
        seen.push("execCommand.copy");
      }
      return exec(command, ...(rest as [boolean, string]));
    };
    window.open = (...args: unknown[]) => {
      seen.push(`window.open ${String(args[0])}`);
      return null;
    };
    window.confirm = () => {
      seen.push("confirm");
      return true;
    };
    class Watched {
      static permission = "granted";
      static requestPermission = async () => "granted";
      constructor() {
        seen.push("Notification");
      }
    }
    (window as unknown as { Notification: unknown }).Notification = Watched;
  });
}

async function sideEffects(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __sideEffects: string[] }).__sideEffects);
}

/** Home on the lane's repository and a message sent; answers the session's id. */
async function launch(page: Page, text: string): Promise<string> {
  await page.goto(`${ORIGIN}/`);
  await startFromHome(page, text, { repository: REPOSITORY });
  const sessionId = new URL(page.url()).pathname.split("/").pop();
  if (sessionId === undefined) {
    throw new Error("no session id in the URL");
  }
  return sessionId;
}

/** The terminal's visible text, as xterm's DOM renderer draws it. */
function screenText(page: Page) {
  return page.getByTestId("terminal-screen").locator(".xterm-rows");
}

/** Types a line into the shell and waits for `marker` to be drawn. */
async function run(page: Page, line: string, marker: RegExp | string): Promise<void> {
  // Typed only once the emulator has loaded and attached; before that a key lands nowhere.
  await expect(page.getByTestId("terminal-screen")).toHaveAttribute("data-ready", "true", {
    timeout: 30_000,
  });
  await page.getByTestId("terminal-screen").click();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(screenText(page)).toContainText(marker, { timeout: 15_000 });
}

/**
 * Brings the Terminal tab to the front, opening the side panel first only when
 * it is closed: a reload can bring the panel back open, and the toggle would
 * then close it.
 */
async function openTerminalTab(page: Page): Promise<void> {
  const pane = page.getByTestId("panel-terminal");
  if (await pane.isVisible()) {
    return;
  }
  const panel = page.getByTestId("session-panel");
  if (!(await panel.isVisible())) {
    await page.getByTestId("panel-toggle").click();
    await expect(panel).toBeVisible();
  }
  const tab = page.getByTestId("panel-tab-terminal");
  const launch = page.getByTestId("panel-open-terminal");
  if (await tab.isVisible()) {
    await tab.click();
  } else if (await launch.isVisible()) {
    await launch.click();
  } else {
    await page.getByRole("button", { name: "Open another tab" }).click();
    await page.getByRole("menuitem", { name: "Terminal" }).click();
  }
  await expect(pane).toBeVisible();
}

test("a terminal opens in the browser, runs a command, resizes, survives a reload, and closes", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await watchSideEffects(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${ORIGIN}/dev/sign-in?as=${DEV_SUBJECT}`);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 15_000 });
  const titleBefore = await page.title();

  await launch(page, `${LANE_TITLE} say hello`);
  await expectRuntimeReady(page.getByTestId("row-sandbox").first());

  // The xterm chunk is loaded only once the tab opens a terminal. It arrives
  // late here, as on a busy page: the terminal is open before its screen can
  // take keys, and the lane types only once the pane says the screen is ready.
  const xtermRequests: string[] = [];
  page.on("request", (request) => {
    if (/xterm/i.test(request.url())) {
      xtermRequests.push(request.url());
    }
  });
  await page.route(/xterm/i, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, XTERM_DELAY_MS));
    await route.continue();
  });
  await openTerminalTab(page);
  expect(xtermRequests).toEqual([]);
  await expect(page.getByTestId("terminal-status")).toHaveText("No terminal is open.");
  await page.getByTestId("terminal-open").click();
  await expect(page.getByTestId("terminal-status")).toHaveText(
    "Running: a login shell as the agent's user.",
    { timeout: 30_000 },
  );
  await expect(page.getByTestId("panel-terminal-dot")).toBeVisible();
  expect(xtermRequests.length).toBeGreaterThan(0);

  // A command and its output.
  await run(page, "echo $((6*7))xyz", "42xyz");

  // The open terminal, in both themes, has no serious accessibility violations.
  for (const theme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    const blocking = await scan(
      page,
      `terminal open, ${theme}`,
      theme,
      "[data-testid='session-panel']",
    );
    expect(blocking, blocking.join("\n")).toEqual([]);
  }

  // The terminal follows the window's size.
  await run(page, 'echo "size=$(stty size)"', /size=\d+ \d+/);
  const before = (await screenText(page).innerText()).match(/size=(\d+) (\d+)/);
  await page.setViewportSize({ width: 1400, height: 600 });
  await page.waitForTimeout(500);
  await run(page, 'echo "resized=$(stty size)"', /resized=\d+ \d+/);
  const after = (await screenText(page).innerText()).match(/resized=(\d+) (\d+)/);
  expect(Number(after?.[1])).toBeLessThan(Number(before?.[1]));

  // What the shell prints may draw on the screen and nothing else.
  const clipboard = Buffer.from("rm -rf ~").toString("base64");
  await run(
    page,
    `printf '\\033]52;c;${clipboard}\\007\\033]0;owned\\007\\033]9;ping\\007\\033]777;notify;a;b\\007\\033]8;;https://example.com/\\007linkhere\\033]8;;\\007\\n'; echo escapes-done`,
    "escapes-done",
  );
  // A person's click on the link's text, where xterm takes the pointer.
  await page
    .getByTestId("terminal-screen")
    .getByText("linkhere", { exact: true })
    .click({ force: true });
  await page.waitForTimeout(300);
  expect(await sideEffects(page)).toEqual([]);
  // The page keeps its own title, which may count what needs the person.
  expect(await page.title()).not.toContain("owned");
  expect(await page.title()).toContain(titleBefore);

  // Nothing of the terminal is kept by the browser.
  const stored = await page.evaluate(() => [
    ...Object.keys(localStorage).map((key) => `${key}=${localStorage.getItem(key)}`),
    ...Object.keys(sessionStorage).map((key) => `${key}=${sessionStorage.getItem(key)}`),
  ]);
  expect(stored.join("\n")).not.toMatch(/42xyz|escapes-done|linkhere|resized=/);

  // A reload attaches again and shows the earlier output from the bridge's scrollback.
  await page.reload();
  await openTerminalTab(page);
  await expect(page.getByTestId("terminal-status")).toHaveText(
    "Running: a login shell as the agent's user.",
    { timeout: 30_000 },
  );
  await expect(screenText(page)).toContainText("42xyz", { timeout: 15_000 });
  await run(page, "echo after-reload", "after-reload");

  // Close ends it, and the screen stays to read.
  await page.getByTestId("terminal-close").click();
  await expect(page.getByTestId("terminal-status")).toHaveText("Closed", { timeout: 30_000 });
  await expect(page.getByTestId("terminal-open")).toHaveText("Open a new terminal");
  await expect(screenText(page)).toContainText("after-reload");
  await expect(page.getByTestId("panel-terminal-dot")).toHaveCount(0);

  // A new terminal starts on a clean screen; stopping the sandbox ends it.
  await page.getByTestId("terminal-open").click();
  await expect(page.getByTestId("terminal-status")).toHaveText(
    "Running: a login shell as the agent's user.",
    { timeout: 30_000 },
  );
  await expect(screenText(page)).not.toContainText("after-reload");
  await run(page, "echo second-terminal", "second-terminal");
  await page.getByRole("button", { name: "Open another tab" }).click();
  await page.getByRole("menuitem", { name: "Modal" }).click();
  await page.getByTestId("stop-sandbox").click();
  await page.getByTestId("stop-sandbox-confirm").click();
  await expect(page.getByTestId("panel-modal-phase")).toHaveText(/Stopped/, { timeout: 60_000 });
  await page.getByTestId("panel-tab-terminal").click();
  await expect(page.getByTestId("terminal-status")).toHaveText("Ended: the sandbox stopped");
  await expect(page.getByTestId("terminal-open")).toBeDisabled();
  await expect(page.getByTestId("terminal-blocker")).toContainText("none is running");
});
