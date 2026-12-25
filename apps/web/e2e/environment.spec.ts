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
import { appOrigin, DEFAULT_APP_ORIGIN } from "./app-origin";
import { createSeedRepository } from "./github-bare-repo";
import { startGitHubDouble } from "./github-double-server";
import { chooseRepository } from "./home";
import { devVars, laneIdentity } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { type RunningDouble, startProviderDouble } from "./provider-double-server";
import { expectRuntimeReady } from "./runtime-ready";
import { type RunningControllerDouble, startControllerDouble } from "./sandbox-controller-double";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";
import { openWorked } from "./worked";

/**
 * Record 08's setup step, end to end against the real Worker, session object,
 * bridge, and OpenCode, with GitHub a double over real bare repositories:
 *
 *   - a repository's `setup` runs as the agent before the harness starts, with
 *     the setup-only secret the card disclosed in its environment, and the
 *     agent starts after it;
 *   - a setup that writes a setup-only value into a file keeps the agent from
 *     starting, and the session says which file and how to fix it.
 *
 * The local supervisor runs setup as the developer's own user and scans the
 * workspace for real; only test C covers the agent user's boundary. Runs in
 * its own project because it reseeds the GitHub double and serves the
 * controller double's port.
 */

const VALUE = "fake-registry-token-0001-not-a-secret";
const GOOD = "acme/api";
const LEAKY = "acme/legacy";
const CACHED = "acme/widgets";

// Installs once: a second run that finds the dependency directory says so.
const INSTALL =
  "if [ -f node_modules/.installed ]; then printf reused > .setup-result; else mkdir -p node_modules && printf x > node_modules/.installed && printf fresh > .setup-result; fi";

function projectFile(setup: string): string {
  return ["version: 1", `setup: ${setup}`, "secrets:", "  setup:", "    - NPM_TOKEN", ""].join(
    "\n",
  );
}

const FILES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Proves the value reached setup's environment without writing it anywhere.
  [GOOD]: {
    ".oncue/project.yaml": projectFile(`test -n "$NPM_TOKEN" && printf ran > .setup-ran`),
    ".gitignore": ".setup-ran\n",
  },
  // What the scan exists for: a literal value left in the work tree.
  [LEAKY]: {
    ".oncue/project.yaml": projectFile(`printf '%s' "$NPM_TOKEN" > .npmrc`),
    ".gitignore": ".npmrc\n",
  },
  // Record 08's environment snapshots: what setup installs comes back.
  [CACHED]: {
    ".oncue/project.yaml": projectFile(INSTALL),
    ".gitignore": "node_modules/\n.setup-result\n",
  },
};

let ORIGIN = DEFAULT_APP_ORIGIN;
let closers: Array<() => Promise<void>> = [];
let controller: RunningControllerDouble | null = null;
let workspaceId = "";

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
  controller = await startControllerDouble({ controlPlaneOrigin: ORIGIN });
  closers = [
    () => github.close(),
    () => provider.close(),
    () => (controller as RunningControllerDouble).close(),
  ];
  await queryD1Batch(
    await seedStatements({
      subject: DEV_SUBJECT,
      keyringSecret: devVars().get("ONCUE_BROKER_KEYRING") as string,
      modalPair: DOUBLE_MODAL_PAIR,
      modalWorkspaceName: "oncue-local-double",
      existing: await existingIdsFor(DEV_SUBJECT, queryD1),
    }),
  );
  workspaceId = await deriveWorkspaceId(DEV_SUBJECT);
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

/** Saves the setup-only value through the same route Settings uses. */
async function saveValue(fullName: string): Promise<void> {
  const [row] = await queryD1<{ repository_connection_id: string }>(
    `SELECT repository_connection_id FROM repository_connection WHERE workspace_id = '${workspaceId}' AND full_name = '${fullName}'`,
  );
  if (row === undefined) {
    throw new Error(`${fullName} is not connected`);
  }
  const saved = await fetch(
    `${ORIGIN}/api/repositories/${row.repository_connection_id}/secrets/NPM_TOKEN`,
    {
      method: "PUT",
      headers: {
        cookie: laneIdentity(ORIGIN, DEV_SUBJECT).cookie,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ value: VALUE }),
    },
  );
  expect(saved.status).toBeLessThan(300);
}

/** Home on `fullName`, a message sent, and the card's setup group answered. */
async function launch(page: Page, fullName: string, text: string): Promise<string> {
  await page.goto(`${ORIGIN}/dev/sign-in?as=${DEV_SUBJECT}`);
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible({ timeout: 15_000 });
  await chooseRepository(page, fullName);
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
  const disclosure = page.getByTestId("disclosure-card");
  await expect(disclosure.getByTestId("disclosure-setup")).toContainText("NPM_TOKEN", {
    timeout: 15_000,
  });
  await disclosure.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(/\/sessions\//, { timeout: 15_000 });
  const sessionId = new URL(page.url()).pathname.split("/").pop();
  if (sessionId === undefined) {
    throw new Error("no session id in the URL");
  }
  return sessionId;
}

test("setup runs with its setup-only secret before the agent starts", async ({ page }) => {
  test.setTimeout(180_000);
  await saveValue(GOOD);
  const sessionId = await launch(page, GOOD, "Say hello.");

  await expectRuntimeReady(page.getByTestId("row-sandbox").first());
  // Setup saw the value (its test passed) and wrote only its own marker.
  expect(await controller?.readWorkspaceFile(sessionId, 1, ".setup-ran")).toBe("ran");
  // Nothing the browser was shown carries the value.
  expect(await page.evaluate(() => document.body.innerText)).not.toContain(VALUE);
});

test("a setup that leaves a setup-only value in a file keeps the agent from starting", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await saveValue(LEAKY);
  await launch(page, LEAKY, "Say hello.");

  const row = page.getByTestId("row-sandbox").first();
  await expect(row).toHaveAttribute("data-state-kind", "failed", { timeout: 90_000 });
  await expect(page.getByText(/\.npmrc/).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/so OnCue did not start the agent/).first()).toBeVisible();
  expect(await page.evaluate(() => document.body.innerText)).not.toContain(VALUE);
});

/** Launch to a ready runtime, and how long it took, for the snapshot timings. */
async function readySession(page: Page, text: string): Promise<{ id: string; ms: number }> {
  const began = Date.now();
  const id = await launch(page, CACHED, text);
  await expectRuntimeReady(page.getByTestId("row-sandbox").first());
  return { id, ms: Date.now() - began };
}

/**
 * The sandbox row, expanded so every step it went through is shown: its
 * message's fold opened, the row opened, and the short list of steps widened.
 */
async function expectStep(page: Page, label: string): Promise<void> {
  const row = page.getByTestId("row-sandbox").first();
  await openWorked(page);
  const steps = row.getByTestId("action-steps");
  if (!(await steps.isVisible())) {
    await row.getByRole("button").first().click();
  }
  await expect(steps).toBeVisible();
  const all = row.getByTestId("sandbox-steps-toggle");
  if ((await all.count()) > 0 && ((await all.textContent()) ?? "").startsWith("Show all")) {
    await all.click();
  }
  await expect(steps).toContainText(label, { timeout: 15_000 });
}

test("a first session saves its installed tree, a second restores it, and an expired one clones fresh", async ({
  page,
}) => {
  test.setTimeout(420_000);
  await saveValue(CACHED);
  const row = (id: string) =>
    queryD1<{ state: string }>(
      `SELECT state FROM environment_snapshot WHERE session_id = '${id}' AND workspace_id = '${workspaceId}'`,
    );

  const first = await readySession(page, "Say hello.");
  expect(await controller?.readWorkspaceFile(first.id, 1, ".setup-result")).toBe("fresh");
  await expectStep(page, "Repository environment saved");
  await expect.poll(async () => (await row(first.id))[0]?.state, { timeout: 30_000 }).toBe("ready");

  const second = await readySession(page, "Say hello again.");
  expect(await controller?.readWorkspaceFile(second.id, 1, ".setup-result")).toBe("reused");
  await expectStep(page, "Prepared repository environment restored");

  await controller?.expireSnapshots();
  const third = await readySession(page, "Say hello once more.");
  expect(await controller?.readWorkspaceFile(third.id, 1, ".setup-result")).toBe("fresh");
  await expectStep(page, "The prepared repository environment was not available; cloning fresh");
  // The expired one is marked missing; the fresh clone saved the next session's.
  await expect
    .poll(async () => (await row(first.id))[0]?.state, { timeout: 30_000 })
    .toBe("missing");
  await expect.poll(async () => (await row(third.id))[0]?.state, { timeout: 30_000 }).toBe("ready");
  console.log(
    `snapshot timings (local doubles): build ${first.ms} ms, restore ${second.ms} ms, after expiry ${third.ms} ms`,
  );
  expect(await page.evaluate(() => document.body.innerText)).not.toContain(VALUE);
});
