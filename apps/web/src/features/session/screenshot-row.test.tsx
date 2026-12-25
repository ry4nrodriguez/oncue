import { type CommittedEvent, foldEvents, type TimelineItem } from "@oncue/protocol";
import { makeCommittedEvent, screenshotEvents } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ScreenshotRow } from "./ScreenshotRow";
import { Timeline, TimelineRow } from "./Timeline";

afterEach(cleanup);

beforeAll(() => {
  if (!("ResizeObserver" in globalThis)) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

function viewWith(...events: readonly CommittedEvent[]) {
  return foldEvents([
    makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
    makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
    ...events,
  ]);
}

const pictureItem = (view: ReturnType<typeof viewWith>, artifactId = "shot_1") =>
  view.timeline.find(
    (item) => item.kind === "artifact" && item.artifactId === artifactId,
  ) as TimelineItem;

describe("a picture from the agent's browser on the web", () => {
  it("draws the picture from the inline route with the call's caption as plain text", () => {
    const view = viewWith(...screenshotEvents(3, { caption: "<b>Cart</b> after checkout" }));
    render(<TimelineRow view={view} item={pictureItem(view)} sessionId="sess_1" />);
    const row = screen.getByTestId("row-screenshot");
    const image = within(row).getByRole("img");
    expect(image.getAttribute("src")).toBe("/api/sessions/sess_1/artifacts/shot_1/image");
    expect(image.getAttribute("alt")).toBe("<b>Cart</b> after checkout");
    expect(screen.getByTestId("screenshot-caption").textContent).toBe("<b>Cart</b> after checkout");
    expect(row.querySelector("b")).toBeNull();
    expect(screen.queryByTestId("row-artifact")).toBeNull();
  });

  it("opens full size and closes again", () => {
    render(<ScreenshotRow sessionId="sess_1" artifactId="shot_1" caption="Login form" />);
    fireEvent.click(screen.getByRole("button", { name: "View Login form" }));
    const viewer = screen.getByTestId("attachment-viewer");
    expect(within(viewer).getByRole("img").getAttribute("src")).toBe(
      "/api/sessions/sess_1/artifacts/shot_1/image",
    );
    fireEvent.keyDown(viewer, { key: "Escape" });
    expect(screen.queryByTestId("attachment-viewer")).toBeNull();
  });

  it("says the picture is unavailable when the route refuses it", () => {
    render(<ScreenshotRow sessionId="sess_1" artifactId="shot_1" caption="Login form" />);
    fireEvent.error(screen.getByRole("img"));
    expect(screen.getByTestId("screenshot-unavailable").textContent).toContain(
      "Picture unavailable",
    );
    expect(screen.getByTestId("screenshot-caption").textContent).toBe("Login form");
  });

  it("keeps a download row for any other artifact, and falls back to the view's own session", () => {
    const view = viewWith(
      makeCommittedEvent(
        "artifact.created",
        { payload: { producer: "tool" } },
        { sessionSequence: 3 },
      ),
    );
    render(<TimelineRow view={view} item={pictureItem(view, "art_1")} sessionId="sess_1" />);
    expect(screen.getByTestId("row-artifact")).toBeTruthy();
    cleanup();
    const pictured = viewWith(...screenshotEvents(3));
    render(<TimelineRow view={pictured} item={pictureItem(pictured)} />);
    expect(screen.getByRole("img").getAttribute("src")).toBe(
      `/api/sessions/${pictured.sessionId}/artifacts/shot_1/image`,
    );
  });

  it("shows a finished turn's picture under its fold", () => {
    const view = viewWith(
      ...screenshotEvents(3),
      makeCommittedEvent("run.completed", {}, { sessionSequence: 7 }),
    );
    render(<Timeline view={view} sessionId="sess_1" />);
    const rows = screen.getAllByTestId("row-screenshot");
    expect(rows).toHaveLength(1);
    // Outside the closed fold: the fold's own rows are mounted but hidden.
    expect(rows[0]?.closest("[data-testid='worked-rows']")).toBeNull();
  });
});
