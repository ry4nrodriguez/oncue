import { PACKAGE_REGISTRY_HOSTS } from "@oncue/protocol";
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
import { cascadeDelete } from "./cascade-delete";
import { createSeedRepository } from "./github-bare-repo";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import {
  PROVIDER_DOUBLE_ORIGIN,
  type RecordedDoubleCall,
  type RunningDouble,
  startProviderDouble,
} from "./provider-double-server";
import { expectRuntimeReady } from "./runtime-ready";
import { type RunningControllerDouble, startControllerDouble } from "./sandbox-controller-double";
import { openModalPanel } from "./session-details";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";

/**
 * Record 09's network presets, end to end against the real Worker, session
 * object, bridge, and OpenCode: the preset saved in Settings, Repositories
 * reaches the create the controller receives, the agent's first prompt, and
 * the Modal tab; a change made while the sandbox runs waits for the next one,
 * which Stop and the next message start.
 *
 * The controller double records the policy and applies none: only real Modal
 * enforces it. Runs in its own project because it changes the dev
 * workspace's repository settings and serves the controller double's port;
 * it puts them back when it ends.
 */

const LANE_TITLE = "Egress presets,";
const REPOSITORY = SEED_REPOSITORIES[0]?.fullName as string;

let ORIGIN = DEFAULT_APP_ORIGIN;
let closers: Array<() => Promise<void>> = [];
let controller: RunningControllerDouble | null = null;
let workspaceId = "";

test.describe.configure({ mode: "serial" });

async function resetEgress(): Promise<void> {
  await queryD1(
    `UPDATE repository_connection SET egress_preset = NULL, egress_hosts = NULL, egress_updated_at = NULL WHERE workspace_id = '${workspaceId}'`,
  );
}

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
  await cascadeDelete(
    [
      {
        table: "session_index",
        where: `workspace_id = '${workspaceId}' AND title LIKE '${LANE_TITLE}%'`,
      },
    ],
    queryD1Batch,
  );
  await resetEgress();
});

test.afterAll(async () => {
  await resetEgress();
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

async function providerCalls(): Promise<RecordedDoubleCall[]> {
  const answer = await fetch(`${PROVIDER_DOUBLE_ORIGIN}/__calls`);
  return ((await answer.json()) as { calls: RecordedDoubleCall[] }).calls;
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

test("a repository's preset reaches the sandbox, the agent, and the Modal tab, and a change waits for the next sandbox", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${ORIGIN}/dev/sign-in?as=${DEV_SUBJECT}`);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 15_000 });

  // Settings, Repositories: package managers plus one listed host.
  await page.goto(`${ORIGIN}/repositories`);
  const row = page.getByTestId("repository-row").filter({ hasText: REPOSITORY });
  await expect(row.getByTestId("repository-network-summary")).toHaveText(
    "Network: All public HTTPS",
    { timeout: 15_000 },
  );
  await row.getByTestId("repository-network-toggle").click();
  const settings = row.getByTestId("repository-network");
  await expect(settings).toContainText("OnCue and GitHub stay reachable under every preset");
  await settings.getByTestId("network-preset-package_managers").check();
  await settings.getByTestId("network-hosts").fill("api.example.com");
  await settings.getByTestId("network-save").click();
  await expect(settings.getByTestId("network-saved")).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByTestId("repository-row")
      .filter({ hasText: REPOSITORY })
      .getByTestId("repository-network-summary"),
  ).toHaveText("Network: Package managers and listed domains, 1 listed host", {
    timeout: 15_000,
  });
  const audits = await queryD1<{ detail: string }>(
    `SELECT detail FROM audit_entry WHERE workspace_id = '${workspaceId}' AND action = 'repository.egress_changed' ORDER BY occurred_at DESC LIMIT 1`,
  );
  expect(JSON.parse(audits[0]?.detail ?? "{}")).toMatchObject({
    fullName: REPOSITORY,
    to: { preset: "package_managers", extraHosts: ["api.example.com"] },
  });

  // A session: the create carries the list, and the agent is told first.
  const callsBefore = (await providerCalls()).length;
  const sessionId = await launch(page, `${LANE_TITLE} say hello`);
  await expectRuntimeReady(page.getByTestId("row-sandbox").first());
  const first = await controller?.creates(sessionId);
  expect(first?.map((create) => create.generation)).toEqual([1]);
  // The GitHub double is plain HTTP, so only the API host is named for Git.
  expect(first?.[0]?.networkPolicy).toEqual({
    kind: "allowlist",
    domains: ["api.github.com", ...PACKAGE_REGISTRY_HOSTS, "api.example.com"],
  });
  await expect
    .poll(
      async () =>
        (await providerCalls())
          .slice(callsBefore)
          .some((call) => call.networkNote === "Package managers and listed domains"),
      { timeout: 60_000 },
    )
    .toBe(true);

  // The Modal tab says what this sandbox started with.
  await openModalPanel(page);
  await expect(page.getByTestId("panel-modal-network-preset")).toHaveText(
    "Package managers and listed domains, 1 listed host",
  );
  await expect(page.getByTestId("panel-modal-network-waiting")).toHaveCount(0);

  // Changed from the tab, for every session of the repository: it waits.
  await page.getByTestId("panel-modal-network-change").click();
  const inline = page.getByTestId("panel-modal-network").getByTestId("repository-network");
  await expect(inline).toContainText(`Network access for every session of ${REPOSITORY}`);
  await inline.getByTestId("network-preset-none").check();
  await inline.getByTestId("network-save").click();
  await expect(page.getByTestId("panel-modal-network-waiting")).toContainText(
    "now uses None. It applies when the sandbox next starts",
  );
  expect((await controller?.creates(sessionId))?.length).toBe(1);

  // Stop applies it: the next message starts a sandbox under None.
  await page.getByTestId("stop-sandbox").click();
  await page.getByTestId("stop-sandbox-confirm").click();
  await expect(page.getByTestId("panel-modal-phase")).toHaveText(/Stopped/, { timeout: 60_000 });
  const callsBeforeResume = (await providerCalls()).length;
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Say hello again.");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect
    .poll(async () => (await controller?.creates(sessionId))?.length, { timeout: 60_000 })
    .toBe(2);
  expect((await controller?.creates(sessionId))?.[1]).toEqual({
    generation: 2,
    networkPolicy: { kind: "allowlist", domains: ["api.github.com"] },
  });
  await expect(page.getByTestId("panel-modal-network-preset")).toHaveText("None", {
    timeout: 60_000,
  });
  await expect(page.getByTestId("panel-modal-network-waiting")).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await providerCalls())
          .slice(callsBeforeResume)
          .some((call) => call.networkNote === "None"),
      { timeout: 60_000 },
    )
    .toBe(true);
});
