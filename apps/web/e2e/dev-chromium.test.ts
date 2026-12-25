import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { devChromiumBin, headlessShellIn, playwrightBrowsersDir } from "./dev-chromium";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function browsers(installs: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "oncue-pw-"));
  made.push(dir);
  for (const [install, file] of Object.entries(installs)) {
    const build = join(dir, install, file.split("/")[0] as string);
    mkdirSync(build, { recursive: true });
    writeFileSync(join(dir, install, file), "");
  }
  return dir;
}

describe("the local stack's headless shell", () => {
  it("finds Playwright's browsers where each platform keeps them", () => {
    expect(playwrightBrowsersDir({ PLAYWRIGHT_BROWSERS_PATH: "/pw" }, "linux", "/h")).toBe("/pw");
    expect(playwrightBrowsersDir({ PLAYWRIGHT_BROWSERS_PATH: "0" }, "linux", "/h")).toBe(
      "/h/.cache/ms-playwright",
    );
    expect(playwrightBrowsersDir({}, "darwin", "/h")).toBe("/h/Library/Caches/ms-playwright");
    expect(playwrightBrowsersDir({}, "win32", "/h")).toBe("/h/AppData/Local/ms-playwright");
  });

  it("takes the newest installed headless shell, and none when there is none", () => {
    const dir = browsers({
      "chromium_headless_shell-1200": "chrome-headless-shell-linux64/chrome-headless-shell",
      "chromium_headless_shell-1234": "chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "chromium_headless_shell-1300": "chrome-headless-shell-linux64/README",
      "chromium-1400": "chrome-linux/chrome",
    });
    expect(headlessShellIn(dir)).toBe(
      join(
        dir,
        "chromium_headless_shell-1234",
        "chrome-headless-shell-mac-arm64",
        "chrome-headless-shell",
      ),
    );
    expect(headlessShellIn(join(dir, "missing"))).toBeNull();
    expect(headlessShellIn(browsers({ "chromium-1400": "chrome-linux/chrome" }))).toBeNull();
  });

  it("lets a name in the environment win, and finds one otherwise", () => {
    expect(devChromiumBin({ ONCUE_DEV_CHROMIUM_BIN: "/bins/shell" })).toBe("/bins/shell");
    const dir = browsers({
      "chromium_headless_shell-9": "chrome-headless-shell-win64/chrome-headless-shell.exe",
    });
    expect(devChromiumBin({ ONCUE_DEV_CHROMIUM_BIN: " ", PLAYWRIGHT_BROWSERS_PATH: dir })).toBe(
      join(
        dir,
        "chromium_headless_shell-9",
        "chrome-headless-shell-win64",
        "chrome-headless-shell.exe",
      ),
    );
  });
});
