import { describe, expect, it } from "@jest/globals";
import { CONNECTION_STATES, type ConnectionState } from "@oncue/client";
import { render, screen } from "@testing-library/react-native";
import { CONNECTION_WORDS, ConnectionMark, phoneConnectionOf, SessionStatusLine } from "./marks";

describe("the connection marks", () => {
  it("fold the client's five states into three", () => {
    const folded = Object.fromEntries(
      CONNECTION_STATES.map((state) => [state, phoneConnectionOf(state)]),
    );
    expect(folded).toEqual({
      connecting: "reconnecting",
      live: "live",
      reconnecting: "reconnecting",
      caught_up: "live",
      offline: "offline",
    });
  });

  it.each([
    ["reconnecting", "Reconnecting"],
    ["connecting", "Connecting"],
    ["offline", "Offline · saved copy"],
  ] as const)("show %s as %s, in words", async (state: ConnectionState, label: string) => {
    await render(<ConnectionMark state={state} />);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByTestId(`connection-${phoneConnectionOf(state)}`)).toBeTruthy();
  });

  it.each(["live", "caught_up"] as const)("show nothing while %s", async (state) => {
    await render(<ConnectionMark state={state} />);
    expect(screen.queryByTestId("connection-live")).toBeNull();
    expect(screen.queryByLabelText(/^Connection:/)).toBeNull();
  });

  it("never read as the agent stopping while reconnecting or offline", () => {
    for (const phone of ["reconnecting", "offline"] as const) {
      expect(CONNECTION_WORDS[phone].hint.toLowerCase()).toContain("the session keeps running");
      expect(CONNECTION_WORDS[phone].hint.toLowerCase()).not.toContain("stopped");
    }
    expect(new Set(Object.values(CONNECTION_WORDS).map((words) => words.pill)).size).toBe(3);
  });

  it("keeps the session's own status apart, with its own words", async () => {
    await render(
      <>
        <SessionStatusLine status="working" label="Working" />
        <ConnectionMark state="reconnecting" />
      </>,
    );
    expect(screen.getByLabelText("Session: Working")).toBeTruthy();
    expect(screen.getByLabelText(/^Connection: Reconnecting/)).toBeTruthy();
  });
});

describe("the session's status line", () => {
  it.each([
    ["verified", "Verified", "icon-check"],
    ["failed", "Failed", "icon-close"],
    ["waiting_for_approval", "Waiting for approval", "mark-needs_you"],
  ] as const)("draws %s with its words and its mark", async (status, label, mark) => {
    await render(<SessionStatusLine status={status} label={label} />);
    expect(screen.getByLabelText(`Session: ${label}`)).toBeTruthy();
    expect(screen.getByTestId(mark, { includeHiddenElements: true })).toBeTruthy();
  });

  it("draws working as shimmering words alone: the dot matrix belongs to the session list", async () => {
    await render(<SessionStatusLine status="working" label="Working" />);
    expect(screen.getByLabelText("Session: Working")).toBeTruthy();
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.queryByTestId("mark-working-matrix", { includeHiddenElements: true })).toBeNull();
  });

  it("says nothing for an idle session, and never says Done", async () => {
    await render(<SessionStatusLine status="idle" label="Idle" />);
    expect(screen.queryByTestId("session-status")).toBeNull();
    await render(<SessionStatusLine status="completed" label="Done" />);
    expect(screen.queryByText("Done")).toBeNull();
    await render(<SessionStatusLine status="verified" label="Verified" />);
    expect(screen.getByText("Checks passed")).toBeTruthy();
  });
});
