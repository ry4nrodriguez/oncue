import { describe, expect, it } from "vitest";
import { harnessContextWindow, harnessInputLimit } from "./model-limits";

describe("the limits a harness is told", () => {
  const window = { contextWindow: 1_050_000 };

  it("is the window alone where the grant carries no input limit", () => {
    expect(harnessInputLimit({})).toBeNull();
    expect(harnessContextWindow(window)).toBe(1_050_000);
  });

  it("is the provider's input cap where there is one", () => {
    expect(harnessInputLimit({ maxInput: 922_000 })).toBe(922_000);
    expect(harnessContextWindow({ ...window, maxInput: 922_000 })).toBe(922_000);
  });

  it("is the hold under a price line ahead of the cap", () => {
    expect(harnessInputLimit({ maxInput: 922_000, harnessWindow: 272_000 })).toBe(272_000);
    expect(harnessContextWindow({ ...window, maxInput: 922_000, harnessWindow: 272_000 })).toBe(
      272_000,
    );
  });
});
