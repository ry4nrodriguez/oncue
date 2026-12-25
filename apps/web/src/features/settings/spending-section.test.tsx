import type { LimitsResult, SpendLimits } from "@oncue/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpendingSection } from "./SpendingSection";

afterEach(cleanup);

const DEFAULTS: LimitsResult = {
  kind: "read",
  limits: { spend: { warnCents: 100, pauseCents: 200 } },
};

function api(
  read: () => Promise<LimitsResult> = async () => DEFAULTS,
  setSpend = vi.fn(
    async (spend: SpendLimits): Promise<LimitsResult> => ({ kind: "read", limits: { spend } }),
  ),
) {
  return { read, setSpend };
}

async function type(testId: string, value: string) {
  await act(async () => {
    fireEvent.change(screen.getByTestId(testId), { target: { value } });
  });
}

async function save() {
  await act(async () => {
    fireEvent.click(screen.getByTestId("spending-save"));
  });
}

describe("Settings, Spending limit", () => {
  it("shows the amounts in force, $1 and $2 by default, and says Modal is not counted", async () => {
    render(<SpendingSection api={api()} />);
    await waitFor(() =>
      expect((screen.getByTestId("spending-warn") as HTMLInputElement).value).toBe("1"),
    );
    expect((screen.getByTestId("spending-pause") as HTMLInputElement).value).toBe("2");
    expect(document.body.textContent).toContain("Modal compute is not counted");
  });

  it("saves new amounts in cents and says so", async () => {
    const calls = api();
    render(<SpendingSection api={calls} />);
    await screen.findByTestId("spending-form");
    await type("spending-warn", "2.50");
    await type("spending-pause", "$5");
    await save();
    expect(calls.setSpend).toHaveBeenCalledWith({ warnCents: 250, pauseCents: 500 });
    expect(screen.getByRole("status").textContent).toBe("Saved");
  });

  it("refuses an amount it cannot read, zero to pause at, or a warning past the pause, before sending", async () => {
    const calls = api();
    render(<SpendingSection api={calls} />);
    await screen.findByTestId("spending-form");
    for (const [warn, pause, words] of [
      ["two", "2", "Enter each amount"],
      ["0", "0", "Enter each amount"],
      ["3", "2", "The warning has to come at or before the pause."],
    ] as const) {
      await type("spending-warn", warn);
      await type("spending-pause", pause);
      await save();
      expect(screen.getByTestId("spending-form-problem").textContent).toContain(words);
    }
    expect(calls.setSpend).not.toHaveBeenCalled();
  });

  it("says when the save fails, and when the amounts cannot be read", async () => {
    render(
      <SpendingSection
        api={api(
          undefined,
          vi.fn(async (): Promise<LimitsResult> => ({ kind: "unreachable" })),
        )}
      />,
    );
    await screen.findByTestId("spending-form");
    await save();
    expect(screen.getByTestId("spending-form-problem").textContent).toBe(
      "OnCue couldn't save that. Try again.",
    );
    cleanup();
    render(<SpendingSection api={api(async () => ({ kind: "denied" }))} />);
    await waitFor(() =>
      expect(screen.getByTestId("spending-loading").textContent).toBe(
        "Could not read this setting.",
      ),
    );
  });
});
