import type {
  ReadUsageResult,
  UsageFigures,
  UsageGroup,
  UsageRange,
  UsageReport,
  UsageRow,
} from "@oncue/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readUsage } from "@/lib/api/usage";
import { UsageSection } from "./UsageSection";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const NOW = () => new Date("2026-12-03T12:00:00.000Z");

const FIGURES: UsageFigures = {
  runs: null,
  calls: 4,
  interruptedCalls: 0,
  longContextCalls: 0,
  inputTokens: 1_000,
  cachedInputTokens: 20_000,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 2_000,
  reasoningTokens: 0,
  estimatedUsd: 1.25,
  unpriced: false,
  costLow: false,
  longContext: false,
  sandboxSeconds: 5_400,
  sandboxSpans: 2,
};

function row(overrides: Partial<UsageRow>): UsageRow {
  return {
    key: "k",
    provider: null,
    modelId: null,
    modelName: null,
    runtimeId: null,
    sessionId: null,
    title: null,
    sessionState: null,
    ...FIGURES,
    ...overrides,
  };
}

function report(group: UsageGroup, rows: readonly UsageRow[]): UsageReport {
  return {
    from: "2026-11-04",
    to: "2026-12-03",
    group,
    pricesAsOf: "2026-09-23",
    recordedSince: "2026-12-01",
    totals: FIGURES,
    rows,
    truncated: false,
  };
}

const BY_GROUP: Record<UsageGroup, UsageReport> = {
  day: report("day", [row({ key: "2026-12-02" })]),
  model: report("model", [
    row({
      key: "anthropic/claude-sonnet-4-5-20250929",
      modelName: "Claude Sonnet 4.5",
      runs: 3,
      sandboxSeconds: null,
    }),
  ]),
  harness: report("harness", [
    row({ key: "opencode", runtimeId: "opencode", sandboxSeconds: null }),
  ]),
  session: {
    ...report("session", [
      row({
        key: "ses_live",
        sessionId: "ses_live",
        title: "Fix the build",
        sessionState: "active",
        runs: 2,
      }),
      row({ key: "ses_gone", sessionId: "ses_gone", title: null, sessionState: null, runs: 1 }),
    ]),
    truncated: true,
  },
};

function reader(answer?: ReadUsageResult) {
  return vi.fn(
    async (_range: UsageRange, group: UsageGroup): Promise<ReadUsageResult> =>
      answer ?? { kind: "read", report: BY_GROUP[group] },
  );
}

function show(read: ReturnType<typeof reader>) {
  render(
    <MemoryRouter>
      <UsageSection now={NOW} read={read} />
    </MemoryRouter>,
  );
}

describe("UsageSection", () => {
  it("reads the last 30 days in every view, and shows the totals, each day, and what the estimate is", async () => {
    const read = reader();
    show(read);
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe("Reading usage…");
    const totals = await screen.findByRole("region", { name: "Totals" });
    for (const group of ["day", "model", "harness", "session"] as const) {
      expect(read).toHaveBeenCalledWith({ from: "2026-11-04", to: "2026-12-03" }, group);
    }
    const stat = (label: string) => {
      const name = within(totals).getByText(label);
      return [name.nextSibling?.textContent, name.nextSibling?.nextSibling?.textContent];
    };
    // Two sessions are listed, and the list is cut short.
    expect(stat("Estimated cost")).toEqual(["$1.25", "2 sessions or more"]);
    expect(stat("Tokens")).toEqual(["23k", "21k in · 2k out"]);
    expect(stat("Model calls")).toEqual(["4", "\u00a0"]);
    expect(stat("Sandbox time")).toEqual(["1h 30m", "2 sandboxes"]);

    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Day", "Cost"]);
    expect(screen.getByTestId("usage-row-2026-12-02").textContent).toBe("Dec 2$1.25");
    expect(screen.getByTestId("usage-notes").textContent).toBe(
      "Estimated cost, from list prices as of 2026-09-23. Your provider's bill may differ. Usage is recorded from Dec 1. Sessions from before then have no history here.",
    );
  });

  it("draws a bar for every day of the range, names the one under the pointer, and switches measure", async () => {
    show(reader());
    const chart = await screen.findByTestId("usage-chart");
    expect(within(chart).getAllByRole("button")).toHaveLength(30);
    const recorded = screen.getByTestId("usage-bar-2026-12-02");
    expect(recorded.getAttribute("aria-label")).toBe("Dec 2: $1.25");
    // $1.25 against a scale that tops out at the next round figure, $2.
    expect((recorded.firstElementChild as HTMLElement).style.height).toBe("62.5%");
    // A day with no row is drawn empty and says so.
    const quiet = screen.getByTestId("usage-bar-2026-12-01");
    expect(quiet.getAttribute("aria-label")).toBe("Dec 1: —");
    expect((quiet.firstElementChild as HTMLElement).style.height).toBe("0%");

    expect(screen.queryByTestId("usage-chart-tip")).toBeNull();
    fireEvent.focus(recorded);
    expect(screen.getByTestId("usage-chart-tip").textContent).toBe("$1.25Dec 2");
    fireEvent.blur(recorded);
    expect(screen.queryByTestId("usage-chart-tip")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Tokens" }));
    expect(screen.getByTestId("usage-bar-2026-12-02").getAttribute("aria-label")).toBe(
      "Dec 2: 23k",
    );
    fireEvent.click(screen.getByRole("button", { name: "Sandbox" }));
    expect(screen.getByTestId("usage-bar-2026-12-02").getAttribute("aria-label")).toBe(
      "Dec 2: 1h 30m",
    );
    expect(
      within(screen.getByRole("table"))
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Day", "Sandbox"]);
  });

  it("reads again for another range", async () => {
    const read = reader();
    show(read);
    await screen.findByRole("table");
    expect(read).toHaveBeenCalledTimes(4);

    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(8));
    expect(read).toHaveBeenLastCalledWith({ from: "2026-11-27", to: "2026-12-03" }, "session");
    expect(screen.getByRole("button", { name: "7 days" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    const chart = await screen.findByTestId("usage-chart");
    expect(within(chart).getAllByRole("button")).toHaveLength(7);
  });

  it("lists the models and harnesses with what each cost", async () => {
    show(reader());
    const models = await screen.findByRole("region", { name: "Models" });
    const model = within(models).getByTestId("usage-model-anthropic/claude-sonnet-4-5-20250929");
    expect(model.textContent).toBe("Claude Sonnet 4.53 runs23k$1.25");
    const harnesses = screen.getByRole("region", { name: "Harnesses" });
    // By harness a run cannot be counted once, so none is shown.
    expect(within(harnesses).getByTestId("usage-harness-opencode").textContent).toBe(
      "OpenCode23k$1.25",
    );
  });

  it("links a listed session to its page, names one that is gone, and says the list is cut short", async () => {
    show(reader());
    const sessions = await screen.findByRole("region", { name: "Sessions" });
    const link = within(sessions).getByRole("link", { name: "Fix the build" });
    expect(link.getAttribute("href")).toBe("/sessions/ses_live");
    const gone = screen.getByTestId("usage-session-ses_gone");
    expect(gone.textContent).toContain("Untitled session");
    expect(gone.textContent).toContain("1 run");
    expect(within(gone).queryByRole("link")).toBeNull();
    expect(sessions.textContent).toContain("Only the costliest sessions are listed.");
  });

  it("keeps the page when a breakdown cannot be read, and says which is missing", async () => {
    const read = vi.fn(
      async (_range: UsageRange, group: UsageGroup): Promise<ReadUsageResult> =>
        group === "model" ? { kind: "unreachable" } : { kind: "read", report: BY_GROUP[group] },
    );
    show(read);
    const models = await screen.findByRole("region", { name: "Models" });
    expect(models.textContent).toBe("ModelsNot available");
    expect(screen.getByTestId("usage-harness-opencode")).toBeTruthy();
  });

  it("says when nothing was recorded in the range", async () => {
    show(reader({ kind: "read", report: report("day", []) }));
    expect(await screen.findByText("Nothing recorded in this range.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("region", { name: "Models" })).toBeNull();
    expect(screen.getByRole("region", { name: "Totals" })).toBeTruthy();
  });

  it("offers another try when usage cannot be read, and none when it is denied", async () => {
    const read = reader({ kind: "unreachable" });
    show(read);
    expect((await screen.findByRole("alert")).textContent).toBe("Usage could not be read.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(8));

    cleanup();
    show(reader({ kind: "denied" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "You are not allowed to read this workspace's usage.",
    );
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("drops an answer that arrives after the range it was for has changed", async () => {
    let answerFirst: (result: ReadUsageResult) => void = () => {};
    const stale = report("day", [row({ key: "2026-11-10" })]);
    const read = vi.fn(
      (range: UsageRange, group: UsageGroup): Promise<ReadUsageResult> =>
        group === "day" && range.from === "2026-11-04"
          ? new Promise((resolve) => {
              answerFirst = resolve;
            })
          : Promise.resolve({ kind: "read", report: BY_GROUP[group] }),
    );
    show(read);
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    await screen.findByTestId("usage-row-2026-12-02");
    answerFirst({ kind: "read", report: stale });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByTestId("usage-row-2026-11-10")).toBeNull();
    expect(screen.getByTestId("usage-row-2026-12-02")).toBeTruthy();
  });
});

describe("readUsage", () => {
  it("asks the usage route for the range and grouping", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(url);
      return Response.json(
        { error: "group must be day, model, harness, or session" },
        { status: 400 },
      );
    });
    expect(await readUsage({ from: "2026-12-01", to: "2026-12-03" }, "model")).toEqual({
      kind: "invalid",
      error: "group must be day, model, harness, or session",
    });
    expect(seen).toEqual(["/api/usage?from=2026-12-01&to=2026-12-03&group=model"]);
  });

  it("is unreachable when the network fails, and reads a body that is not JSON as nothing", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    expect(await readUsage({ from: "2026-12-01", to: "2026-12-03" }, "day")).toEqual({
      kind: "unreachable",
    });
    vi.stubGlobal("fetch", async () => new Response("not json", { status: 502 }));
    expect(await readUsage({ from: "2026-12-01", to: "2026-12-03" }, "day")).toEqual({
      kind: "unreachable",
    });
  });
});
