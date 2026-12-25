import { describe, expect, it } from "vitest";
import { keepGoingRuns, keepsGoing, playwrightArgs, projectNames } from "./playwright.mjs";

describe("playwrightArgs", () => {
  const base = ["test", "--config", "e2e/playwright.config.ts"];

  it("passes a worker count through whether or not pnpm kept a bare --", () => {
    expect(playwrightArgs(["--", "--workers=2"])).toEqual([...base, "--workers=2"]);
    expect(playwrightArgs(["--workers=2"])).toEqual([...base, "--workers=2"]);
    expect(playwrightArgs(["--", "--", "--workers=2", "e2e/github.spec.ts"])).toEqual([
      ...base,
      "--workers=2",
      "e2e/github.spec.ts",
    ]);
  });

  it("runs the whole suite with the config when given nothing", () => {
    expect(playwrightArgs([])).toEqual(base);
  });

  it("keeps a value that only contains dashes", () => {
    expect(playwrightArgs(["--grep", "a -- b"])).toEqual([...base, "--grep", "a -- b"]);
  });
});

describe("--keep-going", () => {
  const base = ["test", "--config", "e2e/playwright.config.ts"];

  it("is noticed, and never reaches Playwright", () => {
    expect(keepsGoing(["--", "--keep-going"])).toBe(true);
    expect(keepsGoing(["--workers=2"])).toBe(false);
    expect(playwrightArgs(["--keep-going", "--workers=2"])).toEqual([...base, "--workers=2"]);
  });

  it("runs chromium, then every other project without its chain at one worker", () => {
    expect(keepGoingRuns(["--keep-going"], ["chromium", "walkthrough", "forged"])).toEqual([
      { label: "chromium", args: [...base, "--project=chromium"] },
      {
        label: "walkthrough, forged",
        args: [...base, "--no-deps", "--workers=1", "--project=walkthrough", "--project=forged"],
      },
    ]);
  });

  it("makes one run when chromium is the only project", () => {
    expect(keepGoingRuns([], ["chromium"])).toEqual([
      { label: "chromium", args: [...base, "--project=chromium"] },
    ]);
  });

  it("reads the project names from a listing, in order", () => {
    const listing = JSON.stringify({ config: { projects: [{ name: "chromium" }, { name: "b" }] } });
    expect(projectNames(listing)).toEqual(["chromium", "b"]);
  });
});
