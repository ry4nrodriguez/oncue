// @vitest-environment node
// `pnpm check`'s order of steps, and what `--keep-going` changes.
import { describe, expect, it } from "vitest";
import { checkSteps, runSteps } from "../../../scripts/check.mjs";

const steps = [
  { name: "a", command: "a", args: [] },
  { name: "b", command: "b", args: [] },
  { name: "c", command: "c", args: [] },
];

function recorder(statuses) {
  const ran = [];
  const lines = [];
  const run = (step) => {
    ran.push(step.name);
    return statuses[step.name] ?? 0;
  };
  const io = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
  return { ran, lines, run, io };
}

describe("runSteps", () => {
  it("runs every step and passes when each passes", () => {
    const { ran, lines, run, io } = recorder({});
    expect(runSteps(steps, run, io)).toBe(0);
    expect(ran).toEqual(["a", "b", "c"]);
    expect(lines.at(-1)).toContain("a, b, c all passed");
  });

  it("stops at the first failure by default, with its status", () => {
    const { ran, lines, run, io } = recorder({ b: 3, c: 1 });
    expect(runSteps(steps, run, io)).toBe(3);
    expect(ran).toEqual(["a", "b"]);
    expect(lines.at(-1)).toBe("[check] b failed");
  });

  it("names a command that is not on PATH and stops with 1", () => {
    const { ran, lines, run, io } = recorder({ a: "missing" });
    expect(runSteps(steps, run, io)).toBe(1);
    expect(ran).toEqual(["a"]);
    expect(lines.at(-1)).toContain("needs `a`, which is not on PATH");
  });

  it("keeps going past failures, names each at the end, and fails with the first status", () => {
    const { ran, lines, run, io } = recorder({ a: "missing", c: 4 });
    expect(runSteps(steps, run, { ...io, keepGoing: true })).toBe(1);
    expect(ran).toEqual(["a", "b", "c"]);
    expect(lines.at(-1)).toBe("\n[check] failed: a, c");
  });

  it("keeps going with a failing status as the exit", () => {
    const { run, io } = recorder({ b: 2, c: 5 });
    expect(runSteps(steps, run, { ...io, keepGoing: true })).toBe(2);
  });
});

describe("checkSteps", () => {
  it("runs the same steps in the same order either way", () => {
    const names = checkSteps().map((step) => step.name);
    expect(names).toEqual([
      "biome",
      "tsc",
      "tests",
      "mobile-bundle",
      "bridge-bundle",
      "controller",
      "actor-boundary",
      "records",
      "fixtures",
    ]);
    expect(checkSteps({ keepGoing: true }).map((step) => step.name)).toEqual(names);
  });

  it("runs every package's tests past a failing one only when keeping going", () => {
    const tests = (keepGoing) => checkSteps({ keepGoing }).find((step) => step.name === "tests");
    expect(tests(false).args).toEqual(["run", "test"]);
    expect(tests(true).args).toEqual(["-r", "--workspace-concurrency=1", "--no-bail", "test"]);
  });
});
