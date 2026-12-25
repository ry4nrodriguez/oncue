import { describe, expect, it } from "@jest/globals";
import { foldTurns, groupTimeline } from "@oncue/client";
import { APPROVAL_NO_DEADLINE, type SessionView } from "@oncue/protocol";
import { fireEvent, render, screen } from "@testing-library/react-native";
import { View } from "react-native";
import { withEvent } from "../screens/session/harness.test-helper";
import { approvalRow, questionRow, runLine } from "./describe";
import { fixture, viewOf } from "./fixtures.test-helper";
import { TimelineRow, toolIcon } from "./rows";

async function showTimeline(view: SessionView) {
  const units = foldTurns(view, groupTimeline(view, view.timeline));
  await render(
    <View>
      {units.map((unit) => (
        <TimelineRow key={unit.key} view={view} unit={unit} />
      ))}
    </View>,
  );
}

describe("timeline rows", () => {
  it("shows the person's message, the answer, and the turn's work folded behind one line", async () => {
    await showTimeline(viewOf(fixture("good-stream")));
    expect(screen.getByText("Fix the failing unit test.")).toBeTruthy();
    expect(
      screen.getByText("Done. The test passes and the change is on the task branch."),
    ).toBeTruthy();
    expect(screen.queryByText("pnpm test")).toBeNull();

    // The sandbox starting before the first message has a fold of its own.
    const folds = screen.getAllByText(/^Worked/);
    expect(folds).toHaveLength(2);
    const fold = folds[1] as (typeof folds)[number];
    expect(fold.props.children).toMatch(/steps$/);
    await fireEvent.press(fold);
    expect(screen.getByText("pnpm test")).toBeTruthy();
  });

  it("opens a tool call's input and output on tap", async () => {
    await showTimeline(viewOf(fixture("good-stream")));
    await fireEvent.press(screen.getAllByText(/^Worked/)[1] as never);
    expect(screen.queryByText(/RUN src\/index\.test/)).toBeNull();
    await fireEvent.press(screen.getByTestId("tool-tool_1"));
    expect(screen.getByText(/RUN src\/index\.test/)).toBeTruthy();
  });

  it("keeps a running turn's work folded until it is opened, and says how long it has worked", async () => {
    await showTimeline(viewOf(fixture("good-stream", 16)));
    expect(screen.getByText(/^Working for \d/)).toBeTruthy();
    expect(screen.queryByText("pnpm test")).toBeNull();
    await fireEvent.press(screen.getByText(/^Working for \d/));
    expect(screen.getByText("pnpm test")).toBeTruthy();
  });

  it("names the step in hand on the running turn's line and sweeps the shimmer through it, as the web does", async () => {
    await showTimeline(viewOf(fixture("good-stream", 16)));
    const line = screen.getByText(/^Working for \d.* · \S/);
    // The band is sized from the line's own width, so it appears once the line is laid out.
    await fireEvent(line.parent as never, "layout", {
      nativeEvent: { layout: { x: 0, y: 0, width: 240, height: 20 } },
    });
    expect(screen.getByTestId("shimmer-band", { includeHiddenElements: true })).toBeTruthy();
  });

  it("shows an open approval as one waiting line; its answers wait above the composer", async () => {
    const view = viewOf(fixture("approval-flow", 8));
    await showTimeline(view);
    expect(screen.getByText("Waiting for you to approve")).toBeTruthy();
    expect(screen.getByTestId("waiting-open")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
  });

  it("shows an open question as one waiting line, and a settled one as settled", async () => {
    await showTimeline(viewOf(fixture("question-flow", 8)));
    expect(screen.getByText(/Waiting for your answer/)).toBeTruthy();
    const settled = viewOf(fixture("question-flow"));
    const item = settled.timeline.find((entry) => entry.kind === "question");
    expect(item?.kind === "question" ? questionRow(settled, item)?.open : undefined).toBe(false);
  });

  it("describes settled approvals and run transitions in words", () => {
    const view = viewOf(fixture("approval-flow"));
    const item = view.timeline.find((entry) => entry.kind === "approval");
    const row = item?.kind === "approval" ? approvalRow(view, item) : null;
    expect(row).toMatchObject({ open: false, title: "Approved: Push to the task branch" });
    expect(
      runLine({ kind: "run", sequence: 1, runId: "run_1" as never, transition: "verified" }),
    ).toBe("Verified");
    expect(
      runLine({ kind: "run", sequence: 1, runId: "run_1" as never, transition: "started" }),
    ).toBe("Run started");
    expect(
      runLine({
        kind: "run",
        sequence: 2,
        runId: "run_1" as never,
        transition: "paused",
        pause: {
          reason: "spending_limit",
          detail: "Model spend reached $2.04",
          checkpointId: null,
        },
      }),
    ).toBe("Paused at the spending limit");
  });
});

describe("an ask that ended without an answer", () => {
  /** The fixture's card is one stored before cards waited, with a real deadline. */
  function ended(effect: "tool_denied" | "run_paused", waits = false) {
    const asked = viewOf(fixture("permission-flow", 8));
    const open = waits
      ? withEvent(
          asked,
          "approval.requested",
          {
            approvalId: "apr_outside",
            title: "Read /etc/hosts, outside the project",
            intendedAction: "The agent wants to use a path outside the repository's work tree.",
            category: "outside_project",
            risk: "medium",
            resource: "/etc/hosts",
            requestedScope: "Files outside the project",
            expiresAt: APPROVAL_NO_DEADLINE,
            toolCallId: "tool_read_hosts",
            toolCategory: "file_read",
          },
          { runtimeSequence: 4 },
        )
      : viewOf(fixture("permission-flow", 9));
    const view = withEvent(open, "approval.expired", { approvalId: "apr_outside", effect });
    // The line is on the row of the ending, not of the asking.
    const item = view.timeline.findLast(
      (entry) => entry.kind === "approval" && entry.approvalId === "apr_outside",
    );
    return item?.kind === "approval" ? approvalRow(view, item) : null;
  }

  it("says the agent's call ended when the bridge withdrew a card that waits", () => {
    expect(ended("tool_denied", true)).toMatchObject({
      open: false,
      title: "Withdrawn, the agent's call ended: read /etc/hosts, outside the project",
    });
  });

  it("still reads an older card's tool_denied as its deadline passing", () => {
    expect(ended("tool_denied")).toMatchObject({
      open: false,
      title: "Denied, no answer in time: read /etc/hosts, outside the project",
    });
  });

  it("says it ended without an answer when its run did", () => {
    expect(ended("run_paused", true)).toMatchObject({
      open: false,
      title: "Ended without an answer: read /etc/hosts, outside the project",
    });
  });
});

describe("timeline row icons", () => {
  it("draw each kind of step with the design's icon", () => {
    expect(toolIcon("shell")).toBe("terminal");
    expect(toolIcon("file_read")).toBe("read");
    expect(toolIcon("file_write")).toBe("edit");
    expect(toolIcon("search")).toBe("search");
    expect(toolIcon("web")).toBe("globe");
    expect(toolIcon("git_remote")).toBe("branch");
  });

  it("put the person's words in the bubble", async () => {
    await showTimeline(viewOf(fixture("good-stream")));
    expect(screen.getByTestId("bubble")).toBeTruthy();
  });
});
