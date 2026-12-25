import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Every step of `pnpm check`. `--keep-going` runs every step even after one
 * fails, and every package's tests even after one package fails, so one CI
 * run shows every failure; the default stops at the first.
 */
export function checkSteps({ keepGoing = false } = {}) {
  return [
    { name: "biome", command: "pnpm", args: ["exec", "biome", "ci", "."] },
    { name: "tsc", command: "pnpm", args: ["run", "typecheck"] },
    // Every package's suite: Vitest, and the phone app's Jest under the Expo preset.
    keepGoing
      ? {
          name: "tests",
          command: "pnpm",
          args: ["-r", "--workspace-concurrency=1", "--no-bail", "test"],
        }
      : { name: "tests", command: "pnpm", args: ["run", "test"] },
    // The phone app's iOS and Android bundles, built by Metro with no simulator
    // or Xcode, then read to prove they hold exactly one React and React Native.
    {
      name: "mobile-bundle",
      command: "pnpm",
      args: ["--filter", "@oncue/mobile", "run", "check:bundle"],
    },
    // Before the controller: its Modal image copies the gitignored
    // `services/bridge/dist/bridge.mjs`, and a controller deployed without it
    // starts cleanly but cannot create a sandbox. `pnpm deploy:hosted` runs
    // `pnpm check`, so this enforces the order.
    {
      name: "bridge-bundle",
      command: "pnpm",
      args: ["--filter", "@oncue/bridge", "build"],
    },
    // The controller is Python, outside `pnpm -r test`. `--frozen` makes a
    // stale `uv.lock` fail instead of upgrading. A missing `uv` fails the step
    // rather than skipping the only tests of the provider side's credential
    // handling and network policy.
    {
      name: "controller",
      command: "uv",
      args: ["run", "--frozen", "pytest", "-q"],
      cwd: "services/sandbox-controller",
    },
    { name: "actor-boundary", command: "node", args: ["scripts/check-actor-boundary.mjs"] },
    { name: "records", command: "pnpm", args: ["run", "check-records"] },
    { name: "fixtures", command: "pnpm", args: ["run", "check-fixtures"] },
  ];
}

/**
 * Runs `steps` in order through `run`, which returns a step's exit status, or
 * `"missing"` when its command is not on PATH. Returns the process's exit
 * status: the first failing step's, after every step when `keepGoing`.
 */
export function runSteps(
  steps,
  run,
  { keepGoing = false, log = console.log, error = console.error } = {},
) {
  const failed = [];
  let firstStatus = 0;
  for (const step of steps) {
    log(`\n[check] running ${step.name}`);
    const status = run(step);
    if (status === 0) {
      log(`[check] ${step.name} passed`);
      continue;
    }
    if (status === "missing") {
      error(`[check] ${step.name} needs \`${step.command}\`, which is not on PATH`);
    } else {
      error(`[check] ${step.name} failed`);
    }
    if (!keepGoing) {
      return status === "missing" ? 1 : status;
    }
    failed.push(step.name);
    if (firstStatus === 0) {
      firstStatus = status === "missing" ? 1 : status;
    }
  }
  if (failed.length > 0) {
    error(`\n[check] failed: ${failed.join(", ")}`);
    return firstStatus;
  }
  log(`\n[check] ${steps.map((step) => step.name).join(", ")} all passed`);
  return 0;
}

function spawnStep(step) {
  const result = spawnSync(step.command, step.args, {
    stdio: "inherit",
    cwd: step.cwd === undefined ? root : new URL(`../${step.cwd}/`, import.meta.url).pathname,
  });
  if (result.error?.code === "ENOENT") {
    return "missing";
  }
  return result.status ?? 1;
}

const root = new URL("..", import.meta.url).pathname;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const keepGoing = process.argv.slice(2).includes("--keep-going");
  process.exit(runSteps(checkSteps({ keepGoing }), spawnStep, { keepGoing }));
}
