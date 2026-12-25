/**
 * Settings, Usage: the range and grouping it asks for, the totals and rows it
 * draws, a session's row opening the session, and each way a read can fail.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { UsageFigures, UsageRow } from "@oncue/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { fakeApi, servicesWith, withServices } from "../screen-harness.test-helper";
import { UsageScreen, usageDetail } from "./UsageScreen";

const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };

jest.mock("expo-router", () => {
  const { useEffect } = jest.requireActual<typeof import("react")>("react");
  return {
    useRouter: () => mockRouter,
    useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  };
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

function report(group: string, rows: readonly Record<string, unknown>[], extra = {}) {
  return {
    status: 200,
    body: {
      from: "2026-11-04",
      to: "2026-12-03",
      group,
      pricesReadOn: { prices: "2026-09-23", cachePrices: "2026-10-05" },
      recordedSince: "2026-12-01",
      totals: FIGURES,
      rows: rows.map((row) => ({ ...FIGURES, ...row })),
      truncated: false,
      ...extra,
    },
  };
}

const PATH_30 = "/api/usage?from=2026-11-04&to=2026-12-03&group=day";

async function show(replies: Parameters<typeof fakeApi>[0]) {
  const { api, calls } = fakeApi(replies);
  await render(withServices(await servicesWith(api), <UsageScreen now={NOW} />));
  return calls;
}

beforeEach(() => {
  mockRouter.push.mockClear();
});

describe("Usage", () => {
  it("reads the last 30 days by day, and shows the totals, each day, and what the estimate is", async () => {
    const calls = await show({ [`GET ${PATH_30}`]: report("day", [{ key: "2026-12-02" }]) });
    await screen.findByTestId("usage-totals");
    expect(calls.map((call) => call.path)).toEqual([PATH_30]);
    expect(screen.getByLabelText("Last 30 days").props.accessibilityState.checked).toBe(true);
    expect(screen.getByLabelText("By day").props.accessibilityState.checked).toBe(true);
    for (const [label, value] of [
      ["Estimated cost", "$1.25"],
      ["Tokens in", "21k"],
      ["Tokens out", "2k"],
      ["Model calls", "4"],
      ["Sandbox time", "1h 30m"],
    ] as const) {
      const totals = within(screen.getByTestId("usage-totals"));
      expect(totals.getByText(label)).toBeTruthy();
      expect(totals.getByText(value)).toBeTruthy();
    }
    expect(within(screen.getByTestId("usage-row-2026-12-02")).getByText("Dec 2")).toBeTruthy();
    expect(
      screen.getByText(
        /Estimated cost, from list prices as of 2026-09-23\..*Usage is recorded from Dec 1\./,
      ),
    ).toBeTruthy();
  });

  it("reads again for another range or grouping, and opens a listed session", async () => {
    const calls = await show({
      [`GET ${PATH_30}`]: report("day", [{ key: "2026-12-02" }]),
      "GET /api/usage?from=2026-11-27&to=2026-12-03&group=day": report("day", []),
      "GET /api/usage?from=2026-11-27&to=2026-12-03&group=session": report(
        "session",
        [
          {
            key: "ses_live",
            sessionId: "ses_live",
            title: "Fix the build",
            sessionState: "active",
            runs: 2,
          },
          { key: "ses_gone", sessionId: "ses_gone", title: null, sessionState: null, runs: 1 },
        ],
        { truncated: true },
      ),
    });
    await screen.findByTestId("usage-row-2026-12-02");

    await fireEvent.press(screen.getByLabelText("Last 7 days"));
    expect(await screen.findByText("Nothing recorded in this range.")).toBeTruthy();

    await fireEvent.press(screen.getByLabelText("By session"));
    const live = await screen.findByLabelText("Fix the build, $1.25");
    expect(calls.map((call) => call.path)).toEqual([
      PATH_30,
      "/api/usage?from=2026-11-27&to=2026-12-03&group=day",
      "/api/usage?from=2026-11-27&to=2026-12-03&group=session",
    ]);
    await fireEvent.press(live);
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: "/sessions/[id]",
      params: { id: "ses_live", title: "Fix the build" },
    });
    // A session whose index row is gone has nowhere to open.
    expect(
      within(screen.getByTestId("usage-row-ses_gone")).getByText("Untitled session"),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Untitled session, $1.25")).toBeNull();
    expect(screen.getByText(/Only the costliest sessions are listed\./)).toBeTruthy();
  });

  it("says it could not read, and says when it is not allowed to", async () => {
    await show({ [`GET ${PATH_30}`]: { status: 503, body: null } });
    expect(
      await screen.findByText("OnCue couldn't read your usage. Pull down to try again."),
    ).toBeTruthy();
    expect(screen.queryByTestId("usage-totals")).toBeNull();

    await show({ [`GET ${PATH_30}`]: { status: 403, body: { error: "forbidden" } } });
    await waitFor(() =>
      expect(screen.getByText("You are not allowed to read this workspace's usage.")).toBeTruthy(),
    );
  });
});

describe("usageDetail", () => {
  const row = (overrides: Partial<UsageRow>): UsageRow => ({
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
  });

  it("names runs and sandbox time only where the view can tell them apart", () => {
    expect(usageDetail(row({}))).toBe("4 calls · 21k in · 2k out · 1h 30m sandbox");
    expect(usageDetail(row({ runs: 3, calls: 1, sandboxSeconds: null }))).toBe(
      "3 runs · 1 call · 21k in · 2k out",
    );
  });
});
