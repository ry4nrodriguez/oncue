import { expect, test } from "@playwright/test";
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
import {
  NOISY_TEST_COMMAND,
  NOISY_TEST_LAST_LINE,
  NOISY_TEST_SCRIPT,
} from "../worker/test/provider-double";
import { appOrigin, DEFAULT_APP_ORIGIN } from "./app-origin";
import { cascadeDelete } from "./cascade-delete";
import { createSeedRepository } from "./github-bare-repo";
import { startGitHubDouble } from "./github-double-server";
import { startFromHome } from "./home";
import { devVars } from "./lane-auth";
import { queryD1, queryD1Batch } from "./local-d1";
import { type RunningDouble, startProviderDouble } from "./provider-double-server";
import { expectRuntimeReady } from "./runtime-ready";
import { type RunningControllerDouble, startControllerDouble } from "./sandbox-controller-double";
import { pinSessionDetails } from "./session-details";
import { DEV_SUBJECT } from "./setup-local-auth.mjs";
import { openWorked } from "./worked";

/**
 * The agent's own test command, the output cap, and Run checks (record 14),
 * against the real Worker, session object, bridge, and OpenCode. The scripted
 * model runs the repository's declared test, which prints about 2.7 MB and
 * fails: the tool row is an ordinary command with the exit code the harness
 * reported, keeps only the start of the output and says so, the run ends
 * quietly with OnCue's checks not run, and Run checks then runs the same
 * command as OnCue's own check.
 *
 * Runs in its own project because it switches the provider double's mode and
 * serves the controller double's port.
 */

const LANE_TITLE = "Agent checks,";

let ORIGIN = DEFAULT_APP_ORIGIN;
let closers: Array<() => Promise<void>> = [];
let provider: RunningDouble | null = null;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  ORIGIN = await appOrigin();
  // Every seeded repository declares the noisy test, so whichever one Home
  // picks runs it.
  const seeded = SEED_REPOSITORIES.map((repository) => ({
    repository,
    seed: createSeedRepository(repository.fullName, "main", {
      ".oncue/project.yaml": `version: 1\ncommands:\n  test: ${NOISY_TEST_COMMAND}\n`,
      "noisy-test.js": NOISY_TEST_SCRIPT,
    }),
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
  provider = await startProviderDouble();
  const controller: RunningControllerDouble = await startControllerDouble({
    controlPlaneOrigin: ORIGIN,
  });
  closers = [
    () => github.close(),
    () => (provider as RunningDouble).close(),
    () => controller.close(),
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
  await provider?.setMode("ok");
  for (const close of closers) {
    await close();
  }
});

test("the agent's noisy test is shown as its own command, cut to its start, and Run checks runs it as OnCue's", async ({
  page,
}) => {
  test.setTimeout(420_000);
  await provider?.setMode("noisy_test");
  await page.goto(`${ORIGIN}/dev/sign-in?as=${DEV_SUBJECT}`);
  await startFromHome(page, `${LANE_TITLE} run the tests`);
  await expectRuntimeReady(page.getByTestId("row-sandbox").first());

  // A prompted run runs no OnCue checks: it ends Done. It changed no file, so
  // its ending is said only to a screen reader, and nothing under the reply
  // speaks for the agent's own commands: OnCue does not read them as checks.
  const outcomes = page.locator("[data-testid='row-run'][data-outcome]");
  await expect(outcomes.first()).toHaveAttribute("data-outcome", "completed", {
    timeout: 150_000,
  });
  await expect(outcomes.first()).toHaveText("Run finished.");
  await expect(outcomes.first().getByTestId("outcome-not-checked")).toHaveCount(0);

  // The tool row is the agent's command with the harness's exit code, and only
  // the start of the 2.7 MB it printed reached the timeline.
  // The whole output went to R2 as the call's tool output artifact, its own row.
  // Both sit in the message's fold, in activity groups that start closed and
  // render their rows once opened.
  await openWorked(page);
  const closedGroups = page.locator("[data-testid='row-activity'][data-open='false']");
  for (let guard = 0; guard < 10 && (await closedGroups.count()) > 0; guard += 1) {
    await closedGroups.first().getByTestId("activity-trigger").click();
  }
  await expect(page.getByText("tool_output · text/plain; charset=utf-8")).toBeVisible();
  const toolRow = page.getByTestId("row-tool").filter({ hasText: NOISY_TEST_COMMAND }).last();
  await expect(toolRow).toBeVisible();
  if (!(await toolRow.getByTestId("action-panel").isVisible())) {
    await toolRow.getByRole("button").first().click();
  }
  await expect(toolRow.getByTestId("action-panel")).toContainText("Exit code");
  const output = toolRow.getByTestId("action-output");
  // The row keeps the start of what OpenCode returned and says the rest was
  // cut, and the browser holds a short view of it, not megabytes.
  await expect(output).toContainText("noise line");
  await expect(output).not.toContainText(NOISY_TEST_LAST_LINE);
  const cut = toolRow.getByTestId("action-output-cut");
  await expect(cut).toContainText("kept the start of this output");
  const shown = (await output.textContent()) ?? "";
  expect(shown.length).toBeLessThan(20_000);
  // How much was cut says whether OpenCode handed over the whole output, which
  // is the harness's to decide; the run records what it saw.
  console.log(`[agent-checks] ${(await cut.textContent()) ?? ""}`);

  // Run checks runs the same declared command as OnCue's own check, which
  // fails, has nothing to compare on the base that passes, and keeps its log.
  await pinSessionDetails(page);
  const checksState = page.getByTestId("rail-checks-state");
  await expect(checksState).toHaveAttribute("data-state", "none");
  await expect(checksState).toHaveText("Not run yet in this session");
  await page.getByTestId("rail-run-checks").click();
  await expect(outcomes).toHaveCount(2, { timeout: 150_000 });
  await expect(outcomes.nth(1)).not.toHaveAttribute("data-outcome", "verified");
  await expect(checksState).not.toHaveAttribute("data-state", "none");
  // OnCue's own check captured the whole output itself, so its kept tail
  // holds the runner's last line, which the agent's view of the same command lost.
  await checksState.click();
  const review = page.getByTestId("review-panel");
  await expect(review.getByTestId("tests-view")).toBeVisible();
  const check = review.getByTestId("tests-check").first();
  await check.getByRole("button", { expanded: false }).click();
  await expect(check.getByTestId("check-summary")).toContainText(NOISY_TEST_LAST_LINE);
});
