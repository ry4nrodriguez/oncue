import { describe, expect, it, vi } from "vitest";
import { type ChecksToolRun, createChecksTool, NO_CHECKS_DECLARED } from "./checks-tool";
import type { PlannedCheck } from "./verify";

const check = (name: PlannedCheck["category"], command: string): PlannedCheck => ({
  checkId: `id_${name}`,
  name,
  category: name,
  classification: name === "test" ? "required" : "recommended",
  command,
  reason: "declared",
});

const TEST = check("test", "npm test");
const LINT = check("lint", "npm run lint");

const passed: ChecksToolRun = {
  kind: "exited",
  exitCode: 0,
  timedOut: false,
  durationMs: 1_234,
  tail: "ok",
};

function tool(
  runOne: (check: PlannedCheck) => Promise<ChecksToolRun>,
  options: { plan?: readonly PlannedCheck[]; sleep?: (ms: number) => Promise<void> } = {},
) {
  let now = 0;
  return createChecksTool({
    plan: () => options.plan ?? [TEST, LINT],
    runOne,
    // Never fires unless a test says so: a pass that finishes wins the race.
    sleep: options.sleep ?? (() => new Promise(() => undefined)),
    nowMs: () => {
      now += 7_000;
      return now;
    },
    waitMs: 20_000,
    checkTimeoutMs: 10 * 60_000,
  });
}

describe("the run_checks tool", () => {
  it("runs each declared check in order and says each one's result", async () => {
    const ran: string[] = [];
    const answer = await tool(async (planned) => {
      ran.push(planned.command);
      return passed;
    }).call();
    expect(ran).toEqual(["npm test", "npm run lint"]);
    expect(answer).toEqual({
      isError: false,
      text: [
        "OnCue ran the repository's checks on the code as it is now.",
        "test (required): passed in 1.2s",
        "lint (recommended): passed in 1.2s",
        "Every check passed.",
      ].join("\n"),
    });
  });

  it("gives the end of a failed check's output, and how many did not pass", async () => {
    const answer = await tool(async (planned) =>
      planned.name === "lint"
        ? { kind: "exited", exitCode: 2, timedOut: false, durationMs: 400, tail: "a.ts:1 unused" }
        : passed,
    ).call();
    expect(answer.text).toContain("lint (recommended): failed with exit code 2 in 0.4s");
    expect(answer.text).toContain("1 of 2 did not pass. Fix what they found");
    expect(answer.text).toContain(
      "--- lint: npm run lint (the end of its output) ---\na.ts:1 unused",
    );
    // A check that passed adds none of its output.
    expect(answer.text).not.toContain("--- test");
  });

  it("says when a check ran out of time, could not be run, or threw", async () => {
    const answer = await tool(
      async (planned) => {
        if (planned.name === "test") {
          return { kind: "exited", exitCode: null, timedOut: true, durationMs: 600_000, tail: "" };
        }
        throw new Error("the supervisor went away");
      },
      { plan: [TEST, LINT] },
    ).call();
    expect(answer.text).toContain("test (required): did not finish within 10 minutes");
    expect(answer.text).toContain("lint (recommended): could not be run");
    expect(answer.text).toContain("2 of 2 did not pass.");
  });

  it("says a repository declares no checks, and runs nothing", async () => {
    const runOne = vi.fn(async () => passed);
    expect(await tool(runOne, { plan: [] }).call()).toEqual({
      text: NO_CHECKS_DECLARED,
      isError: false,
    });
    expect(runOne).not.toHaveBeenCalled();
  });

  it("answers that a long pass is still running, and the next call waits on the same pass", async () => {
    let finish: (run: ChecksToolRun) => void = () => undefined;
    const runOne = vi.fn(
      () =>
        new Promise<ChecksToolRun>((resolve) => {
          finish = resolve;
        }),
    );
    // The wait ends at once, as if twenty seconds had passed.
    const checks = tool(runOne, { plan: [TEST], sleep: async () => undefined });

    const first = await checks.call();
    expect(first.text).toBe(
      "Still running test after 7s. Call run_checks again to keep waiting for this same run.",
    );
    const second = await checks.call();
    expect(second.text).toContain("Still running test");
    // One pass, however many calls waited on it.
    expect(runOne).toHaveBeenCalledOnce();

    finish(passed);
    const done = await checks.call();
    expect(done.text).toContain("Every check passed.");

    // Its results were read, so the next call starts a new pass.
    void checks.call();
    await Promise.resolve();
    expect(runOne).toHaveBeenCalledTimes(2);
  });
});
