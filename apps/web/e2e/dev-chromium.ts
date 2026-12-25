/**
 * The `chrome-headless-shell` Playwright installs for its own headless runs,
 * found so the local stack can offer the agent's browser
 * (`ONCUE_DEV_CHROMIUM_BIN`, `scripts/dev-runtimes.mjs`) without a download of
 * its own. A name already in the environment wins.
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

/** Where Playwright keeps its browsers on this machine. */
export function playwrightBrowsersDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  os: string = platform(),
  home: string = homedir(),
): string {
  const named = env.PLAYWRIGHT_BROWSERS_PATH;
  if (named !== undefined && named !== "" && named !== "0") {
    return named;
  }
  return os === "darwin"
    ? join(home, "Library", "Caches", "ms-playwright")
    : os === "win32"
      ? join(home, "AppData", "Local", "ms-playwright")
      : join(home, ".cache", "ms-playwright");
}

function revisionOf(name: string): number {
  return Number(name.slice(name.lastIndexOf("-") + 1)) || 0;
}

/** The newest installed headless shell under `dir`, or null when there is none. */
export function headlessShellIn(dir: string): string | null {
  if (!existsSync(dir)) {
    return null;
  }
  const installs = readdirSync(dir)
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort((a, b) => revisionOf(b) - revisionOf(a));
  for (const install of installs) {
    const root = join(dir, install);
    for (const build of readdirSync(root).filter((name) =>
      name.startsWith("chrome-headless-shell"),
    )) {
      for (const file of ["chrome-headless-shell", "chrome-headless-shell.exe"]) {
        const candidate = join(root, build, file);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

/** The headless shell the local stack hands the bridge, or null to offer no browser. */
export function devChromiumBin(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const named = env.ONCUE_DEV_CHROMIUM_BIN;
  if (named !== undefined && named.trim() !== "") {
    return named;
  }
  return headlessShellIn(playwrightBrowsersDir(env));
}
