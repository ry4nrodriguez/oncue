import { describe, expect, it } from "@jest/globals";
import { foldTurns, groupTimeline } from "@oncue/client";
import { type CommittedEvent, foldEvents, type SessionView } from "@oncue/protocol";
import { makeCommittedEvent, screenshotEvents } from "@oncue/protocol/testing";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { View } from "react-native";
import type { RawAnswer } from "../api/request";
import { fakeServices, withServices } from "../screens/details/details.test-helper";
import { TimelineRow } from "./rows";

const IMAGE_PATH = "/api/sessions/sess_1/artifacts/shot_1/image";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

function pictureAnswer(bytes: Uint8Array = JPEG): RawAnswer {
  return {
    kind: "answered",
    status: 200,
    response: {
      status: 200,
      json: async () => ({}),
      // A forged type is never believed: the row always draws a JPEG.
      headers: { get: () => "text/html" },
      arrayBuffer: async () => bytes.buffer as ArrayBuffer,
    },
  };
}

/** A session whose turn took the given events, finished unless `live`. */
function viewWith(events: readonly CommittedEvent[], live = false): SessionView {
  const next = 3 + events.length;
  return foldEvents([
    makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
    makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
    ...events,
    ...(live ? [] : [makeCommittedEvent("run.completed", {}, { sessionSequence: next })]),
  ]);
}

async function showTimeline(view: SessionView, raw: Record<string, RawAnswer> = {}) {
  const services = fakeServices({}, raw);
  const units = foldTurns(view, groupTimeline(view, view.timeline));
  await render(
    withServices(
      services,
      <View>
        {units.map((unit) => (
          <TimelineRow key={unit.key} view={view} unit={unit} />
        ))}
      </View>,
    ),
  );
  // Let each picture's read settle.
  await act(async () => undefined);
  return services;
}

describe("a picture from the agent's browser on the phone", () => {
  it("draws a finished turn's picture outside its fold, read with the sign-in header, captioned as text", async () => {
    const services = await showTimeline(
      viewWith(screenshotEvents(3, { caption: "<b>Cart</b> after checkout" })),
      { [IMAGE_PATH]: pictureAnswer() },
    );
    expect(services.calls.map((call) => call.path)).toEqual([IMAGE_PATH]);
    const thumbnail = screen.getByTestId("screenshot-thumbnail");
    expect(thumbnail.props.accessibilityLabel).toBe("View <b>Cart</b> after checkout");
    expect(screen.getByTestId("screenshot-caption").props.children).toBe(
      "<b>Cart</b> after checkout",
    );
    expect(screen.getByTestId("screenshot-image").props.source).toEqual({
      uri: "data:image/jpeg;base64,/9j/4A==",
    });
    // The fold stays closed, and the picture is not drawn a second time inside it.
    expect(screen.getAllByTestId("row-screenshot")).toHaveLength(1);
  });

  it("opens full size on tap and closes again", async () => {
    await showTimeline(viewWith(screenshotEvents(3, { caption: "Login form" })), {
      [IMAGE_PATH]: pictureAnswer(),
    });
    expect(screen.queryByTestId("screenshot-full")).toBeNull();
    await fireEvent.press(screen.getByTestId("screenshot-thumbnail"));
    expect(screen.getByTestId("screenshot-full")).toBeTruthy();
    expect(screen.getAllByText("Login form")).toHaveLength(2);
    await fireEvent.press(screen.getByTestId("screenshot-close"));
    expect(screen.queryByTestId("screenshot-full")).toBeNull();
  });

  it("says the picture is loading, then unavailable when the route refuses it, and keeps the caption", async () => {
    const fake = fakeServices({}, {});
    let release: (answer: RawAnswer) => void = () => undefined;
    const services = {
      ...fake,
      api: {
        ...fake.api,
        requestRaw: () =>
          new Promise<RawAnswer>((resolve) => {
            release = resolve;
          }),
      },
    };
    const view = viewWith(screenshotEvents(3, { caption: "Login form" }));
    const units = foldTurns(view, groupTimeline(view, view.timeline));
    await render(
      withServices(
        services,
        <View>
          {units.map((unit) => (
            <TimelineRow key={unit.key} view={view} unit={unit} />
          ))}
        </View>,
      ),
    );
    expect(screen.getByText("Loading picture…")).toBeTruthy();
    await act(async () => release({ kind: "answered", ...refused(404) }));
    expect(screen.getByText("Picture unavailable")).toBeTruthy();
    expect(screen.queryByTestId("screenshot-thumbnail")).toBeNull();
    expect(screen.getByText("Login form")).toBeTruthy();
  });

  it("names a picture whose call is not in view by the plain word", async () => {
    const events = screenshotEvents(3).filter(
      (event) => event.type !== "tool.requested" && event.type !== "tool.completed",
    );
    const renumbered = events.map((event, index) => ({ ...event, sessionSequence: 3 + index }));
    await showTimeline(viewWith(renumbered as CommittedEvent[]), { [IMAGE_PATH]: pictureAnswer() });
    expect(screen.getByTestId("screenshot-caption").props.children).toBe("Screenshot");
  });

  it("keeps a running turn's picture in its fold, drawn when the fold opens", async () => {
    await showTimeline(viewWith(screenshotEvents(3, { caption: "Login form" }), true), {
      [IMAGE_PATH]: pictureAnswer(),
    });
    expect(screen.queryByTestId("row-screenshot")).toBeNull();
    await fireEvent.press(screen.getByText(/^Working/));
    await act(async () => undefined);
    expect(screen.getByTestId("row-screenshot")).toBeTruthy();
    expect(screen.getByTestId("screenshot-caption").props.children).toBe("Login form");
  });

  it("leaves every other artifact a line, as before", async () => {
    const created = makeCommittedEvent(
      "artifact.created",
      {
        payload: {
          artifact: {
            artifactId: "art_1",
            kind: "file",
            contentType: "image/jpeg",
            byteSize: 10,
            label: "photo.jpg",
          },
          producer: "agent",
        },
      },
      { sessionSequence: 3 },
    );
    const services = await showTimeline(viewWith([created]));
    await fireEvent.press(screen.getByText(/^Worked/));
    expect(screen.getByText("Saved a file")).toBeTruthy();
    expect(screen.queryByTestId("row-screenshot")).toBeNull();
    expect(services.calls).toEqual([]);
  });

  it("draws no picture for a view that has no session yet", async () => {
    const view = { ...viewWith(screenshotEvents(3)), sessionId: null };
    const services = await showTimeline(view);
    expect(screen.queryByTestId("row-screenshot")).toBeNull();
    expect(services.calls).toEqual([]);
  });
});

function refused(status: number): Omit<Extract<RawAnswer, { kind: "answered" }>, "kind"> {
  return {
    status,
    response: { status, json: async () => ({ error: "artifact_unavailable" }) },
  };
}
