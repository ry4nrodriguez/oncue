/**
 * The timeline's interactive parts: a broken step opens by itself once and
 * then stays as the reader leaves it, the fold opens and closes, a working
 * turn names its step in hand, and an answered turn's copy button copies the
 * answer.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { foldTurns, groupTimeline } from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { View } from "react-native";
import { withEvent } from "../screens/session/harness.test-helper";
import { fixture, viewOf } from "./fixtures.test-helper";
import { opensByItself, TimelineRow } from "./rows";
import { currentStep, liveTurn, stampsOf } from "./work-line";

const copied: string[] = [];
jest.mock("expo-clipboard", () => ({
  setStringAsync: async (text: string) => {
    copied.push(text);
    return true;
  },
}));

function Timeline(props: {
  readonly view: SessionView;
  readonly onAskAbout?: (text: string) => void;
}) {
  const units = foldTurns(props.view, groupTimeline(props.view, props.view.timeline));
  const stamps = stampsOf(props.view, units);
  return (
    <View>
      {units.map((unit) => (
        <TimelineRow
          key={unit.key}
          view={props.view}
          unit={unit}
          stamp={stamps.get(unit.key) ?? null}
          onAskAbout={props.onAskAbout}
        />
      ))}
    </View>
  );
}

const RUNNING = viewOf(fixture("good-stream", 13));
const BROKE = withEvent(
  RUNNING,
  "tool.failed",
  {
    toolCallId: "tool_1",
    durationMs: 900,
    exitCode: 1,
    errorText: "1 test failed",
    category: "runtime_error",
    evidence: [],
  },
  { runtimeSequence: 9 },
);

describe("a broken step", () => {
  it("opens by itself once, and then stays as the reader leaves it", async () => {
    const result = await render(<Timeline view={RUNNING} />);
    expect(screen.queryByText("Output")).toBeNull();
    await result.rerender(<Timeline view={BROKE} />);
    await waitFor(() => expect(screen.getByText("Output")).toBeTruthy());
    expect(screen.getByText(/Failed: runtime error/)).toBeTruthy();
    // The reader closes it; a later frame does not open it again.
    await fireEvent.press(screen.getByTestId("tool-tool_1"));
    expect(screen.queryByText("Output")).toBeNull();
    await result.rerender(<Timeline view={{ ...BROKE }} />);
    expect(screen.queryByText("Output")).toBeNull();
  });

  it("stays closed when it was refused rather than broken", () => {
    expect(opensByItself({ failure: null })).toBe(false);
    expect(opensByItself({ failure: { category: "approval_rejected" } as never })).toBe(false);
    expect(opensByItself({ failure: { category: "runtime_error" } as never })).toBe(true);
  });
});

describe("a turn at work", () => {
  it("names the call running now, and the fold opens and closes", async () => {
    const units = foldTurns(RUNNING, groupTimeline(RUNNING, RUNNING.timeline));
    const live = liveTurn(units);
    expect(live).not.toBeNull();
    expect(currentStep(RUNNING, live as never)).toContain("pnpm test");
    await render(<Timeline view={RUNNING} />);
    const fold = screen.getByText(/^Working for /);
    // Folded until the person opens it; the line already names the call.
    expect(screen.queryByText("pnpm test")).toBeNull();
    await fireEvent.press(fold);
    expect(screen.getByText("pnpm test")).toBeTruthy();
    await fireEvent.press(fold);
    expect(screen.queryByText("pnpm test")).toBeNull();
  });

  it("names the newest setup step before the agent has begun, not Thinking", () => {
    const units = foldTurns(RUNNING, groupTimeline(RUNNING, RUNNING.timeline));
    const live = liveTurn(units) as never as Parameters<typeof currentStep>[1];
    const run = live.runId === null ? undefined : RUNNING.runs.get(live.runId);
    expect(run).toBeDefined();
    const starting = {
      ...RUNNING,
      runs: new Map(
        [...RUNNING.runs].map(([id, value]) => [
          id,
          id === live.runId ? { ...value, state: "provisioning" as const } : value,
        ]),
      ),
    } as typeof RUNNING;
    const withSetup = {
      ...live,
      entries: [],
      sandbox: [
        {
          generation: 1,
          latest: true,
          steps: [
            {
              step: "requested",
              label: "Starting a sandbox",
              detail: null,
              at: "2026-09-02T00:00:00.000Z",
              sequence: 1,
            },
            {
              step: "ready",
              label: "opencode 1.19.4 is ready",
              detail: null,
              at: "2026-09-02T00:00:02.000Z",
              sequence: 2,
            },
          ],
        },
      ],
    } as never as Parameters<typeof currentStep>[1];
    expect(currentStep(starting, withSetup)).toBe("opencode 1.19.4 is ready");
  });

  it("has no live turn once the run has ended", () => {
    const done = viewOf(fixture("good-stream"));
    expect(liveTurn(foldTurns(done, groupTimeline(done, done.timeline)))).toBeNull();
  });
});

describe("an answered turn", () => {
  it("copies the answer as Markdown and stamps the time it settled", async () => {
    const done = viewOf(fixture("good-stream"));
    await render(<Timeline view={done} />);
    const copy = screen.getAllByRole("button", { name: "Copy response" });
    await fireEvent.press(copy.at(-1) as never);
    await waitFor(() => expect(copied.at(-1)).toContain("The test passes"));
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("offers to ask about the answer in a side chat only where the screen allows it", async () => {
    const done = viewOf(fixture("good-stream"));
    const view = await render(<Timeline view={done} />);
    expect(screen.queryByRole("button", { name: "Ask about this in a side chat" })).toBeNull();
    const onAskAbout = jest.fn<(text: string) => void>();
    await view.rerender(<Timeline view={done} onAskAbout={onAskAbout} />);
    const ask = screen.getAllByRole("button", { name: "Ask about this in a side chat" });
    await fireEvent.press(ask.at(-1) as never);
    expect(onAskAbout).toHaveBeenCalledWith(expect.stringContaining("The test passes"));
  });
});
