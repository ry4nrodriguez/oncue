/**
 * The session composer with the real ledger and draft store: what Send
 * becomes (a steer, the next run, a held message), Stop, the link down, a
 * message lost in a drop shown as not sent with Try again, which writes it
 * once under its id, a refusal, the saved draft, and photos.
 */
import { describe, expect, it, type jest } from "@jest/globals";
import type { ConnectionState } from "@oncue/client";
import type { ModelRecord, SessionView } from "@oncue/protocol";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { TextInput } from "react-native";
import { createDraftStore, type DraftStore } from "../../actions/drafts";
import { DRAFT_SAVE_MS } from "../../actions/use-composer";
import type { PhoneApi } from "../../api/request";
import { memoryDatabase } from "../../cache/memory-database.test-helper";
import { fakeRecognizer } from "../../dictation/fake-recognizer.test-helper";
import type { Recognizer } from "../../dictation/recognizer";
import { type PickedFile, useAttachments } from "./Attachments";

/** What the Add sheet would hand back; the sheet itself is tested in `add-sheet.test.tsx`. */
type PhotoPicker = () => Promise<readonly PickedFile[]>;

import {
  answered,
  type FakeLink,
  fakeLink,
  fixture,
  ManualTimers,
  viewOf,
  WithActions,
} from "./harness.test-helper";
import { placeholderOf, SessionComposer } from "./SessionComposer";
import { handToComposer, resetSessionLink, takeForComposer } from "./session-link";

const RUNNING = viewOf(fixture("good-stream", 13));
const ENDED = viewOf(fixture("permission-flow"));

const NO_API: PhoneApi = {
  request: async () => ({ kind: "unreachable" }),
  requestRaw: async () => ({ kind: "unreachable" }),
};

function Composer(props: {
  readonly view: SessionView;
  readonly connection: ConnectionState;
  readonly link: FakeLink;
  readonly timers: ManualTimers;
  readonly store: DraftStore;
  readonly api: PhoneApi;
  readonly pick: PhotoPicker;
  readonly nextModel?: ModelRecord | null;
  readonly recognizer?: Recognizer | null;
}) {
  const attachments = useAttachments(props.api);
  return (
    <WithActions
      view={props.view}
      connection={props.connection}
      link={props.link}
      timers={props.timers}
    >
      {(actions) => (
        <SessionComposer
          sessionId="sess_1"
          view={props.view}
          connection={props.connection}
          actions={actions}
          store={props.store}
          timers={props.timers}
          sandboxLive
          runModelUsable
          needsNewKey={false}
          nextModel={props.nextModel ?? null}
          waiting={null}
          attachments={attachments}
          recognizer={props.recognizer ?? null}
          focused
          onAdd={() => void props.pick().then(attachments.add)}
        />
      )}
    </WithActions>
  );
}

async function show(
  view: SessionView,
  options: {
    connection?: ConnectionState;
    link?: FakeLink;
    store?: DraftStore;
    api?: PhoneApi;
    pick?: PhotoPicker;
    recognizer?: Recognizer;
  } = {},
) {
  const link = options.link ?? fakeLink();
  const timers = new ManualTimers();
  const store = options.store ?? (await createDraftStore(memoryDatabase()));
  const draw = (next: SessionView, connection: ConnectionState) => (
    <Composer
      view={next}
      connection={connection}
      link={link}
      timers={timers}
      store={store}
      api={options.api ?? NO_API}
      pick={options.pick ?? (async () => [])}
      recognizer={options.recognizer ?? null}
    />
  );
  const result = await render(draw(view, options.connection ?? "live"));
  return {
    link,
    store,
    timers,
    rerender: (next: SessionView, connection: ConnectionState) =>
      result.rerender(draw(next, connection)),
  };
}

const field = (placeholder: string) => screen.getByLabelText(placeholder);

describe("the composer's send", () => {
  it("steers a working run, and the text goes once the object accepts it", async () => {
    const { link, rerender, store } = await show(RUNNING);
    await fireEvent.changeText(field("Steer, or queue the next message"), "Use fake timers.");
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(link.written).toHaveLength(1);
    expect(link.written[0]).toMatchObject({
      type: "run.follow_up",
      commandId: "cmd_1",
      payload: { text: "Use fake timers.", delivery: "steer_current_run" },
    });
    expect(screen.getByTestId("composer-sending")).toBeTruthy();
    await rerender(answered(RUNNING, [{ id: "cmd_1", state: "acknowledged" }]), "live");
    await waitFor(() => expect(field("Steer, or queue the next message").props.value).toBe(""));
    await waitFor(async () => expect(await store.read("sess_1")).toBeNull());
  });

  it("starts the next run on the same model once the run has ended", async () => {
    const { link } = await show(ENDED);
    await fireEvent.changeText(field("Ask for changes"), "Now add a test.");
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(link.written[0]).toMatchObject({
      type: "run.start",
      payload: { instruction: { text: "Now add a test." }, continuesRunId: "run_1" },
    });
  });

  it("carries a model chosen for the next run", async () => {
    const link = fakeLink();
    const timers = new ManualTimers();
    const store = await createDraftStore(memoryDatabase());
    const model: ModelRecord = {
      provider: "openai",
      modelId: "gpt-6-sol",
      modelConnectionId: "conn_2" as never,
      authenticationType: "api_key",
      contextWindow: 400000,
      effort: null,
    };
    await render(
      <Composer
        view={ENDED}
        connection="live"
        link={link}
        timers={timers}
        store={store}
        api={NO_API}
        pick={async () => []}
        nextModel={model}
      />,
    );
    await fireEvent.changeText(field("Ask for changes"), "Try again on the other model.");
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(link.written[0]).toMatchObject({
      type: "run.start",
      payload: { model: { modelId: "gpt-6-sol", modelConnectionId: "conn_2" } },
    });
  });

  it("keeps a refused message's text, with the object's reason", async () => {
    const { rerender } = await show(RUNNING);
    await fireEvent.changeText(field("Steer, or queue the next message"), "Do the thing.");
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    await rerender(
      answered(RUNNING, [{ id: "cmd_1", state: "rejected", detail: "the run ended" }]),
      "live",
    );
    expect(screen.getByText("Not accepted: the run ended.")).toBeTruthy();
    expect(field("Steer, or queue the next message").props.value).toBe("Do the thing.");
  });
});

describe("After this", () => {
  it("holds the words for the next run instead of steering the working one", async () => {
    const { link } = await show(RUNNING);
    expect(screen.queryByTestId("composer-after-this")).toBeNull();
    await fireEvent.changeText(field("Steer, or queue the next message"), "Then tidy up.");
    await fireEvent.press(screen.getByRole("button", { name: "Send after this run" }));
    expect(link.written[0]).toMatchObject({
      type: "run.follow_up",
      payload: { text: "Then tidy up.", delivery: "run_next" },
    });
  });

  it("is not offered once the run has ended", async () => {
    await show(ENDED);
    await fireEvent.changeText(field("Ask for changes"), "Now add a test.");
    expect(screen.queryByTestId("composer-after-this")).toBeNull();
  });

  it("is not offered while the link is down", async () => {
    await show(RUNNING, { connection: "reconnecting" });
    await fireEvent.changeText(field("Draft a reply"), "Later.");
    expect(screen.queryByTestId("composer-after-this")).toBeNull();
  });
});

describe("Stop", () => {
  it("takes Send's place while a run works and nothing is typed, and cancels the run", async () => {
    const { link } = await show(RUNNING);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Stop the run" }));
    expect(link.written[0]).toMatchObject({ type: "run.cancel", runId: "run_1" });
  });

  it("is not offered for a run that has ended", async () => {
    await show(ENDED);
    expect(screen.queryByRole("button", { name: "Stop the run" })).toBeNull();
  });
});

describe("the link down", () => {
  it("lets the person type, keeps Send off, and sends nothing when the link returns", async () => {
    const link = fakeLink(false);
    const { rerender } = await show(RUNNING, { connection: "reconnecting", link });
    expect(screen.getByRole("button", { name: "Stop, unavailable" })).toBeTruthy();
    await fireEvent.changeText(field("Draft a reply"), "For later.");
    expect(screen.getByRole("button", { name: "Send, unavailable" })).toBeTruthy();
    expect(screen.getByTestId("composer-offline")).toBeTruthy();
    link.open = true;
    await rerender(RUNNING, "caught_up");
    expect(link.written).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("shows a message lost in a drop as not sent, and Try again writes it once under its id", async () => {
    const link = fakeLink();
    const { rerender } = await show(RUNNING, { link });
    await fireEvent.changeText(field("Steer, or queue the next message"), "Check the logs.");
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(link.written).toHaveLength(1);
    // The link drops before the answer: the next socket's replay decides.
    link.open = false;
    await rerender(RUNNING, "reconnecting");
    expect(screen.getByText("Waiting to hear whether it arrived…")).toBeTruthy();
    link.open = true;
    await rerender(RUNNING, "live");
    await rerender(RUNNING, "caught_up");
    expect(screen.getByText(/the connection dropped before OnCue had it/)).toBeTruthy();
    // Nothing went again by itself.
    expect(link.written).toHaveLength(1);
    await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(link.written).toHaveLength(2);
    expect(link.written[1]).toEqual(link.written[0]);
    expect(link.written[1]?.commandId).toBe("cmd_1");
  });

  it("settles a message the replay shows landed, writing nothing again", async () => {
    const link = fakeLink();
    const { rerender } = await show(RUNNING, { link });
    await fireEvent.changeText(field("Steer, or queue the next message"), "Landed.");
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    link.open = false;
    await rerender(RUNNING, "reconnecting");
    link.open = true;
    await rerender(answered(RUNNING, [{ id: "cmd_1", state: "acknowledged" }]), "caught_up");
    await waitFor(() => expect(field("Steer, or queue the next message").props.value).toBe(""));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(link.written).toHaveLength(1);
  });
});

describe("the draft", () => {
  it("comes back on the next open of the session", async () => {
    const store = await createDraftStore(memoryDatabase());
    await store.write("sess_1", { text: "Half a thought", pendingCommandId: null });
    await show(RUNNING, { store });
    await waitFor(() =>
      expect(field("Steer, or queue the next message").props.value).toBe("Half a thought"),
    );
  });

  it("adds an answer the side chat handed it after the saved draft, once", async () => {
    const store = await createDraftStore(memoryDatabase());
    await store.write("sess_1", { text: "Half a thought", pendingCommandId: null });
    handToComposer("sess_1", "From the side chat");
    await show(RUNNING, { store });
    await waitFor(() =>
      expect(field("Steer, or queue the next message").props.value).toBe(
        "Half a thought\n\nFrom the side chat",
      ),
    );
    expect(takeForComposer("sess_1")).toBeNull();
    // Handed while the composer shows, it is added at once.
    await act(async () => handToComposer("sess_1", "Another"));
    await waitFor(() =>
      expect(field("Steer, or queue the next message").props.value).toBe(
        "Half a thought\n\nFrom the side chat\n\nAnother",
      ),
    );
    resetSessionLink();
  });

  it("after a restart, offers a message the replay lacks as not sent, and sends it under its id", async () => {
    const store = await createDraftStore(memoryDatabase());
    await store.write("sess_1", { text: "Lost on the way.", pendingCommandId: "cmd_before" });
    const { link, rerender } = await show(RUNNING, { store, connection: "connecting" });
    await rerender(RUNNING, "caught_up");
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
    expect(link.written).toHaveLength(0);
    await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(link.written).toHaveLength(1);
    expect(link.written[0]).toMatchObject({
      commandId: "cmd_before",
      payload: { text: "Lost on the way." },
    });
  });
});

describe("photos", () => {
  it("upload as they are added, hold Send until they have, and go with the message", async () => {
    let release: (() => void) | null = null;
    const api: PhoneApi = {
      request: async () => ({ kind: "answered", status: 204, body: null }),
      requestRaw: (path) =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              kind: "answered",
              status: 201,
              response: {
                status: 201,
                ok: true,
                headers: { get: () => null },
                json: async () => ({
                  attachment: {
                    artifactId: "art_1",
                    kind: "file",
                    contentType: "image/png",
                    byteSize: 10,
                    label: "shot.png",
                  },
                }),
                text: async () => "",
                arrayBuffer: async () => new ArrayBuffer(0),
              } as never,
            });
          expect(path).toBe("/api/attachments");
        }),
    };
    const { link } = await show(RUNNING, {
      api,
      pick: async () => [{ uri: "file:///shot.png", name: "shot.png" }],
    });
    await fireEvent.changeText(field("Steer, or queue the next message"), "See the screenshot.");
    await fireEvent.press(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getByLabelText("shot.png, uploading")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Send, unavailable" })).toBeTruthy();
    await act(async () => release?.());
    await waitFor(() => expect(screen.getByLabelText("shot.png, ready")).toBeTruthy());
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(JSON.stringify(link.written[0])).toContain("art_1");
  });
});

describe("dictation", () => {
  const STEER = "Steer, or queue the next message";

  async function dictating(store?: DraftStore) {
    const recognizer = fakeRecognizer();
    const shown = await show(RUNNING, { recognizer, ...(store === undefined ? {} : { store }) });
    await fireEvent.changeText(field(STEER), "Run now");
    await fireEvent(field(STEER), "selectionChange", {
      nativeEvent: { selection: { start: 3, end: 3 } },
    });
    await fireEvent.press(screen.getByRole("button", { name: "Dictate" }));
    await act(async () => recognizer.events().onStart());
    await act(async () => recognizer.events().onWords({ words: "the tests", final: false }));
    expect(field(STEER).props.value).toBe("Run the tests now");
    return { ...shown, recognizer };
  }

  it("puts interim words at the cursor, and Send ends it and writes the words shown once", async () => {
    const { link, recognizer, rerender } = await dictating();
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(recognizer.calls.at(-1)).toBe("abort");
    expect(link.written).toHaveLength(1);
    expect(link.written[0]).toMatchObject({ payload: { text: "Run the tests now" } });
    // Words dictated while the message is out would be emptied with it.
    await act(async () => recognizer.events().onEnd());
    expect(screen.getByRole("button", { name: "Dictate" }).props.accessibilityState.disabled).toBe(
      true,
    );
    await rerender(answered(RUNNING, [{ id: "cmd_1", state: "acknowledged" }]), "live");
    await waitFor(() => expect(field(STEER).props.value).toBe(""));
    // A late result does not refill the emptied field.
    await act(async () => recognizer.events().onWords({ words: "the tests again", final: true }));
    expect(field(STEER).props.value).toBe("");
    expect(link.written).toHaveLength(1);
  });

  it("keeps the words as the draft, and ends when Add opens", async () => {
    const store = await createDraftStore(memoryDatabase());
    const { timers, recognizer } = await dictating(store);
    await fireEvent.press(screen.getByRole("button", { name: "Add" }));
    expect(recognizer.calls.at(-1)).toBe("abort");
    await act(async () => timers.fire(DRAFT_SAVE_MS));
    expect(await store.read("sess_1")).toMatchObject({ text: "Run the tests now" });
  });

  it("leaves a steer's Stop alone: it never ends dictation", async () => {
    const recognizer = fakeRecognizer();
    const { link } = await show(RUNNING, { recognizer });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Dictate" }).props.accessibilityState.disabled,
      ).toBe(false),
    );
    await fireEvent.press(screen.getByRole("button", { name: "Dictate" }));
    await act(async () => recognizer.events().onStart());
    await fireEvent.press(screen.getByRole("button", { name: "Stop the run" }));
    expect(link.written[0]).toMatchObject({ type: "run.cancel" });
    expect(screen.getByRole("button", { name: "Stop dictating" })).toBeTruthy();
  });

  it("says why it stopped under the box", async () => {
    const { recognizer } = await dictating();
    await act(async () => recognizer.events().onProblem("network"));
    await act(async () => recognizer.events().onEnd());
    expect(screen.getByText(/^Dictation lost its connection/)).toBeTruthy();
    expect(field(STEER).props.value).toBe("Run the tests now");
  });

  it("focuses the field without a recognizer", async () => {
    await show(RUNNING);
    // The React Native preset's own mock of the field's methods.
    const { focus } = (TextInput as unknown as { prototype: { focus: jest.Mock } }).prototype;
    focus.mockClear();
    await fireEvent.press(screen.getByRole("button", { name: "Dictate with the keyboard" }));
    expect(focus).toHaveBeenCalledTimes(1);
  });
});

describe("the placeholder", () => {
  it("says what the box is for in each state", () => {
    expect(placeholderOf({ connected: false, intent: "steer", waiting: null })).toBe(
      "Draft a reply",
    );
    expect(placeholderOf({ connected: true, intent: "steer", waiting: "question" })).toBe(
      "Or answer in your own words",
    );
    expect(placeholderOf({ connected: true, intent: "steer", waiting: "approval" })).toBe(
      "Or tell it what to do instead",
    );
    expect(placeholderOf({ connected: true, intent: "start_next", waiting: null })).toBe(
      "Ask for changes",
    );
    expect(placeholderOf({ connected: true, intent: "resume", waiting: null })).toBe("Message");
  });
});
