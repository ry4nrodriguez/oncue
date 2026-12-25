#!/usr/bin/env node
/**
 * Runs Playwright with this package's config and the caller's arguments,
 * dropping every bare `--`. pnpm keeps a `--` through its layers, and
 * Playwright reads `-- --workers=2` as a file filter, so without this the
 * worker count was silently ignored.
 *
 * `--keep-going` runs `chromium`, then every other project with `--no-deps`
 * at one worker, so a failing project no longer skips the chain after it;
 * one worker keeps the projects that share the doubles from overlapping.
 */

import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const KEEP_GOING = "--keep-going";
const FIRST_PROJECT = "chromium";

export function playwrightArgs(argv) {
  return [
    "test",
    "--config",
    "e2e/playwright.config.ts",
    ...argv.filter((arg) => arg !== "--" && arg !== KEEP_GOING),
  ];
}

/** Whether the caller asked for every project to run past a failure. */
export function keepsGoing(argv) {
  return argv.includes(KEEP_GOING);
}

/** The two runs of `--keep-going`, given the config's projects in order. */
export function keepGoingRuns(argv, projects) {
  const rest = projects.filter((name) => name !== FIRST_PROJECT);
  const runs = [
    { label: FIRST_PROJECT, args: [...playwrightArgs(argv), `--project=${FIRST_PROJECT}`] },
  ];
  if (rest.length > 0) {
    runs.push({
      label: rest.join(", "),
      args: [
        ...playwrightArgs(argv),
        "--no-deps",
        "--workers=1",
        ...rest.map((name) => `--project=${name}`),
      ],
    });
  }
  return runs;
}

/** The project names a `--list --reporter=json` run printed, in config order. */
export function projectNames(listJson) {
  return JSON.parse(listJson).config.projects.map((project) => project.name);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const argv = process.argv.slice(2);
  if (keepsGoing(argv)) {
    const listed = spawnSync(
      process.execPath,
      [cli, ...playwrightArgs([]), "--list", "--reporter=json"],
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    if (listed.status !== 0) {
      process.stderr.write(listed.stderr);
      process.exit(listed.status ?? 1);
    }
    const failed = [];
    for (const run of keepGoingRuns(argv, projectNames(listed.stdout))) {
      const result = spawnSync(process.execPath, [cli, ...run.args], { cwd, stdio: "inherit" });
      if (result.status !== 0) {
        failed.push(run.label);
      }
    }
    if (failed.length > 0) {
      console.error(`\n[e2e] failed in: ${failed.join("; ")}`);
      process.exit(1);
    }
    process.exit(0);
  }
  const child = spawn(process.execPath, [cli, ...playwrightArgs(argv)], { cwd, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal === null ? 1 : 128));
  });
}
