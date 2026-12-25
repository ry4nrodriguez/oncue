import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { originsFor, slotPorts } from "../../../scripts/dev-ports.mjs";
import { devChromiumBin } from "./dev-chromium";

// The dev server, and every double a lane starts, use the slot's ports
// (`scripts/dev-ports.mjs`); `pnpm dev` below inherits `ONCUE_PORT_SLOT`.
const APP_ORIGIN = originsFor(slotPorts()).app;

// A project's own `testIgnore` REPLACES the top-level one rather than adding
// to it, so the perf exclusion has to be repeated on every project that could
// otherwise pick the perf test up.
// The agent's browser runs on the headless shell Playwright installed for these
// tests; `pnpm dev` and the controller double inherit the name, so every lane's
// bridge offers the browser tools.
const chromium = devChromiumBin();
if (chromium !== null) {
  process.env.ONCUE_DEV_CHROMIUM_BIN = chromium;
}

const PERF_IGNORE = process.env.ONCUE_PERF === "1" ? [] : ["**/perf.spec.ts"];

export default defineConfig({
  testDir: ".",
  // The `*.test.ts` files here are Vitest unit tests of the helpers and run in
  // `pnpm check`.
  testMatch: "**/*.spec.ts",
  // The perf test measures wall-clock paint time, which parallel workers
  // distort, so `pnpm test:perf` sets this flag and runs it alone.
  testIgnore: PERF_IGNORE,
  timeout: 30_000,
  fullyParallel: true,
  ...(process.env.CI ? {} : { workers: 2 }),
  // Fails the run when the server on this slot's port belongs to another checkout:
  // `reuseExistingServer` would otherwise test its code.
  globalSetup: "./same-checkout.ts",
  reporter: "list",
  use: {
    baseURL: APP_ORIGIN,
    trace: "on-first-retry",
    // A failed test keeps the screen it failed on, which the accessibility
    // snapshot cannot always show.
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "pnpm dev",
    url: APP_ORIGIN,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  },
  // The walkthrough runs alone, after everything else: it needs all three
  // doubles on the slot's ports and empties its subject's workspace. A project
  // dependency serialises one file without giving up parallelism elsewhere.
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: [
        ...PERF_IGNORE,
        "**/walkthrough.spec.ts",
        "**/forged-outcome.spec.ts",
        "**/attachments.spec.ts",
        "**/walkthrough-codex.spec.ts",
        "**/status-dots.spec.ts",
        "**/resume-and-review.spec.ts",
        "**/approvals.spec.ts",
        "**/questions.spec.ts",
        "**/resilience.spec.ts",
        "**/bridge-drops.spec.ts",
        "**/context-meter.spec.ts",
        "**/subagents.spec.ts",
        "**/branch-choice.spec.ts",
        "**/controller-timing.spec.ts",
        "**/model-switch.spec.ts",
        "**/delete-archive.spec.ts",
        "**/model-key-checks.spec.ts",
        "**/rejected-key.spec.ts",
        "**/environment.spec.ts",
        "**/notifications.spec.ts",
        "**/live-push.spec.ts",
        "**/agent-checks.spec.ts",
        "**/egress.spec.ts",
        "**/terminal.spec.ts",
        "**/preview.spec.ts",
        "**/live-list.spec.ts",
        "**/browser.spec.ts",
        "**/connections.spec.ts",
      ],
    },
    {
      name: "walkthrough",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/walkthrough.spec.ts"],
      dependencies: ["chromium"],
    },
    // The forged-outcome test serves the controller double's fixed port too,
    // so it runs after the walkthrough.
    {
      name: "forged",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/forged-outcome.spec.ts"],
      dependencies: ["walkthrough"],
    },
    // Composer attachments need all three doubles and the GitHub double's state,
    // so it runs alone. `--no-deps` runs it by itself.
    {
      name: "attachments",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/attachments.spec.ts"],
      dependencies: ["forged"],
    },
    // Status dots reseed the GitHub double with the `pnpm dev` subject's world
    // and switch the provider double's mode, so it runs alone. Run it by itself
    // with `--project=status-dots --no-deps`.
    {
      name: "status-dots",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/status-dots.spec.ts"],
      dependencies: ["attachments"],
    },
    // Resume after the base branch moved, and the review tree's file view. It
    // reseeds the GitHub double, switches the provider double's mode, and
    // serves the controller double's port, so it runs alone. Run it by itself
    // with `--project=resume-review --no-deps`.
    {
      name: "resume-review",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/resume-and-review.spec.ts"],
      dependencies: ["status-dots"],
    },
    // The browser under failure: a failed `/api/me`, a dropped socket, a
    // message sent while down, a double click on Allow, a paused run. It
    // reseeds the GitHub double and switches the provider double's mode, so
    // it runs alone. Run it by itself with `--project=resilience --no-deps`.
    {
      name: "resilience",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/resilience.spec.ts"],
      dependencies: ["resume-review"],
    },
    // The Codex walkthrough needs all three doubles and a real `codex` binary,
    // so it runs alone and skips itself without `ONCUE_DEV_CODEX_BIN`.
    {
      name: "codex",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/walkthrough-codex.spec.ts"],
      dependencies: ["resilience"],
    },
    // The agent's questions switch the provider double's mode and reseed the
    // GitHub double, so they run alone. Run them by themselves with
    // `--project=questions --no-deps`.
    {
      name: "questions",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/questions.spec.ts"],
      dependencies: ["codex"],
    },
    // Agent permissions change the dev workspace's approval default, which
    // every session of that workspace reads, so they run alone. Run them by
    // themselves with `--project=approvals --no-deps`.
    {
      name: "approvals",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/approvals.spec.ts"],
      dependencies: ["questions"],
    },
    // Drops and stalls one session's bridge link through the controller
    // double's proxy, so it serves that port and runs alone. Run it by itself
    // with `--project=bridge-drops --no-deps`.
    {
      name: "bridge-drops",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/bridge-drops.spec.ts"],
      dependencies: ["approvals"],
    },
    // The context gauge reads the provider double's call log, which another
    // session would add to, and serves the controller double's port, so it
    // runs alone. Run it by itself with `--project=context-meter --no-deps`.
    {
      name: "context-meter",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/context-meter.spec.ts"],
      dependencies: ["bridge-drops"],
    },
    // Subagents switch the provider double to its `subagents` mode and serve
    // the controller double's port, so they run alone. Run them by themselves
    // with `--project=subagents --no-deps`.
    {
      name: "subagents",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/subagents.spec.ts"],
      dependencies: ["context-meter"],
    },
    // Starting from a chosen branch and working directly on an existing one.
    // It reseeds the GitHub double, switches the provider double's mode, and
    // serves the controller double's port, so it runs alone: after the chain
    // above has finished, since a project with no dependency starts beside
    // `chromium` and its successors would then share the doubles with the
    // walkthrough. Run it by itself with `--project=branch-choice --no-deps`.
    {
      name: "branch-choice",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/branch-choice.spec.ts"],
      dependencies: ["subagents"],
    },
    // Modal's timing: an image still building and a create answered late. It
    // switches the controller double's one shared mode, so it runs alone. Run
    // it by itself with `--project=controller-timing --no-deps`.
    {
      name: "controller-timing",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/controller-timing.spec.ts"],
      dependencies: ["branch-choice"],
    },
    // Changing a session's model reads the provider double's call log, which
    // another session would add to, and serves the controller double's port,
    // so it runs alone. Run it by itself with `--project=model-switch --no-deps`.
    {
      name: "model-switch",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/model-switch.spec.ts"],
      dependencies: ["controller-timing"],
    },
    // Deleting and archiving stop sandboxes through the controller double and
    // read the local R2, so they run alone. Run them by themselves with
    // `--project=delete-archive --no-deps`.
    {
      name: "delete-archive",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/delete-archive.spec.ts"],
      dependencies: ["model-switch"],
    },
    // A rejected model key switches the provider double's mode and revokes and
    // reconnects the dev workspace's key, so it runs alone. Run it by itself
    // with `--project=model-key-checks --no-deps`.
    {
      name: "model-key-checks",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/model-key-checks.spec.ts"],
      dependencies: ["delete-archive"],
    },
    // A rejected key switches the provider double's mode and marks the dev
    // workspace's model connection invalid until it replaces the key, which
    // every session of that workspace reads, so it runs alone, last. Run it by
    // itself with `--project=rejected-key --no-deps`.
    {
      name: "rejected-key",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/rejected-key.spec.ts"],
      dependencies: ["model-key-checks"],
    },
    // The environment's setup step reseeds the GitHub double with project
    // files of its own and serves the controller double's port, so it runs
    // alone. Run it by itself with `--project=environment --no-deps`.
    {
      name: "environment",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/environment.spec.ts"],
      dependencies: ["rejected-key"],
    },
    // Notifications switch the provider double's mode and change the dev
    // workspace's notification settings, so they run alone. Run them by
    // themselves with `--project=notifications --no-deps`.
    {
      name: "notifications",
      // Full Chromium in its new headless mode: the default headless shell
      // has no notifications, so it answers "denied" whatever is granted.
      use: { ...devices["Desktop Chrome"], channel: "chromium" },
      testMatch: ["**/notifications.spec.ts"],
      dependencies: ["environment"],
    },
    // The agent's own command, the output cap, and Run checks (record 14) switch the
    // provider double's mode and serve the controller double's port, so they
    // run alone. `--project=agent-checks --no-deps` runs them by themselves.
    {
      name: "agent-checks",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/agent-checks.spec.ts"],
      dependencies: ["notifications"],
    },
    // Network presets change the dev workspace's repository settings and serve
    // the controller double's port, so they run alone, and put the settings
    // back. `--project=egress --no-deps` runs them by themselves.
    {
      name: "egress",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/egress.spec.ts"],
      dependencies: ["agent-checks"],
    },
    // The owner's terminal against a real login shell on this machine. It
    // serves the controller double's port, so it runs alone.
    // `--project=terminal --no-deps` runs it by itself.
    {
      name: "terminal",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/terminal.spec.ts"],
      dependencies: ["egress"],
    },
    // The live preview reseeds the GitHub double with a fixture app and serves
    // the controller double's port, so it runs alone, after the terminal's.
    // `--project=preview --no-deps` runs it by itself.
    {
      name: "preview",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/preview.spec.ts"],
      dependencies: ["terminal"],
    },
    // Two browsers watching one list reseed the GitHub double, switch the
    // provider double's mode, and serve the controller double's port, so they
    // run alone. `--project=live-list --no-deps` runs it by itself.
    {
      name: "live-list",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/live-list.spec.ts"],
      dependencies: ["preview"],
    },
    // The agent's browser opens a page this file serves on loopback and takes
    // a picture of it, and the walkthrough's doubles serve it, so it runs
    // alone, after the live list's. `--project=browser --no-deps` runs it by itself.
    {
      name: "browser",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/browser.spec.ts"],
      dependencies: ["live-list"],
    },
    // Connections sign the `pnpm dev` subject in to the Notion double and
    // reset its record of calls, so they run alone, after the agent's browser.
    // `--project=connections --no-deps` runs them by themselves.
    {
      name: "connections",
      use: { ...devices["Desktop Chrome"] },
      testMatch: ["**/connections.spec.ts"],
      dependencies: ["browser"],
    },
    // Opt-in only: the installed Google Chrome and Google's real push service,
    // which needs approval for each sitting. Never part of a
    // default run; `ONCUE_LIVE_PUSH=1 pnpm test:e2e --project=live-push --no-deps`.
    ...(process.env.ONCUE_LIVE_PUSH === "1"
      ? [
          {
            name: "live-push",
            use: { ...devices["Desktop Chrome"], channel: "chrome", headless: false },
            testMatch: ["**/live-push.spec.ts"],
          },
        ]
      : []),
  ],
});
