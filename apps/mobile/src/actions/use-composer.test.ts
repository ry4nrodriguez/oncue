import { describe, expect, it } from "@jest/globals";
import type { ConnectionState, OutgoingCommand, SendResult, Timers } from "@oncue/client";
import type { CommandId, RunView, SessionView } from "@oncue/protocol";
import { act, renderHook, waitFor } from "@testing-library/react-native";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { fixture, viewOf } from "../timeline/fixtures.test-helper";
import { createDraftStore, type DraftStore } from "./drafts";
import { pushAction } from "./session-commands";
import { DRAFT_SAVE_MS, useComposer } from "./use-composer";
import { actionProblem, useSessionActions } from "./use-session-actions";

class ManualTimers implements Timers {
  pending = new Map<number, { run: () => void; ms: number }>();
  private next = 1;
  setTimer = (run: () => void, ms: number) => {
    this.pending.set(this.next, { run, ms });
    return this.next++;
  };
  clearTimer = (timer: unknown) => {
    this.pending.delete(timer as number);
  };
  fire(ms: number) {
    for (const [id, timer] of [...this.pending]) {
      if (timer.ms === ms) {
        this.pending.delete(id);
        timer.run();
      }
    }
  }
}

const RUNNING = viewOf(fixture("good-stream", 6));
const RUN = RUNNING.run as RunView;

function acknowledged(view: SessionView, ids: readonly string[]): SessionView {
  const commands = new Map(view.commands);
  for (const id of ids) {
    commands.set(id as CommandId, {
      commandId: id as CommandId,
      commandType: "run.follow_up",
      state: "acknowledged",
      acceptedBy: "control_plane",
      rejection: null,
      at: "2026-11-30T10:00:00.000Z" as never,
    });
  }
  return { ...view, commands };
}

function rejected(view: SessionView, id: string, detail: string): SessionView {
  const commands = new Map(view.commands);
  commands.set(id as CommandId, {
    commandId: id as CommandId,
    commandType: "run.follow_up",
    state: "rejected",
    acceptedBy: null,
    rejection: { reason: "wrong_state", expectedState: null, actualState: null, detail },
    at: "2026-11-30T10:00:00.000Z" as never,
  });
  return { ...view, commands };
}

type Props = { view: SessionView; connection: ConnectionState };

async function setup(options: { store: DraftStore; open?: boolean }) {
  const timers = new ManualTimers();
  const socket = { open: options.open ?? true, written: [] as OutgoingCommand[] };
  let next = 0;
  const sendCommand = (command: OutgoingCommand): SendResult => {
    if (!socket.open) {
      return "not_sent";
    }
    socket.written.push(command);
    return "sent";
  };
  const hook = await renderHook(
    ({ view, connection }: Props) => {
      const actions = useSessionActions(
        { view, connection, sendCommand: sendCommand as never },
        { timers, newId: () => `cmd_${++next}` },
      );
      const composer = useComposer({
        sessionId: "sess_1",
        view,
        connection,
        actions,
        store: options.store,
        timers,
      });
      return { actions, composer };
    },
    { initialProps: { view: RUNNING, connection: "live" } as Props },
  );
  return { hook, timers, socket };
}

describe("the session's actions", () => {
  it("send once, follow the answer, and put a refusal or a lost command in words", async () => {
    const store = await createDraftStore(memoryDatabase());
    const { hook, socket } = await setup({ store });
    await act(async () => {
      expect(hook.result.current.actions.send(pushAction()).kind).toBe("sending");
    });
    await hook.rerender({ view: acknowledged(RUNNING, ["cmd_1"]), connection: "live" });
    expect(hook.result.current.actions.stateOf("git:push:plain").kind).toBe("sent");
    expect(socket.written).toHaveLength(1);

    await act(async () => {
      hook.result.current.actions.send(pushAction({ pushAnyway: true }));
    });
    await hook.rerender({
      view: rejected(RUNNING, "cmd_2", "the checks failed"),
      connection: "live",
    });
    const refused = hook.result.current.actions.stateOf("git:push:anyway");
    expect(actionProblem(refused)).toBe("Not accepted: the checks failed.");
    expect(actionProblem({ kind: "not_sent", commandId: "x", why: "dropped" })).toContain(
      "Tap to try again",
    );
    expect(actionProblem({ kind: "not_sent", commandId: "x", why: "no_connection" })).toContain(
      "reconnecting",
    );
    expect(actionProblem({ kind: "not_sent", commandId: "x", why: "unanswered" })).toContain(
      "won't happen twice",
    );
    expect(actionProblem({ kind: "idle" })).toBeNull();
    await hook.unmount();
  });
});

describe("the composer", () => {
  it("saves typing after a pause, and reads it back on the next open", async () => {
    const store = await createDraftStore(memoryDatabase());
    const { hook, timers } = await setup({ store });
    await waitFor(() => expect(hook.result.current.composer.loaded).toBe(true));
    await act(async () => hook.result.current.composer.setText("Half a tho"));
    expect(await store.read("sess_1")).toBeNull();
    await act(async () => timers.fire(DRAFT_SAVE_MS));
    await waitFor(async () =>
      expect(await store.read("sess_1")).toEqual({ text: "Half a tho", pendingCommandId: null }),
    );
    await hook.unmount();

    const again = await setup({ store });
    await waitFor(() => expect(again.hook.result.current.composer.text).toBe("Half a tho"));
    await again.hook.unmount();
  });

  it("keeps the text until the object accepts the message, then clears it", async () => {
    const store = await createDraftStore(memoryDatabase());
    const { hook, socket } = await setup({ store });
    await waitFor(() => expect(hook.result.current.composer.loaded).toBe(true));
    await act(async () => hook.result.current.composer.setText("Use tabs."));
    await act(async () => {
      hook.result.current.composer.send({ run: RUN, sandboxLive: true });
    });
    expect(socket.written[0]).toMatchObject({ type: "run.follow_up", commandId: "cmd_1" });
    await waitFor(async () =>
      expect(await store.read("sess_1")).toEqual({ text: "Use tabs.", pendingCommandId: "cmd_1" }),
    );
    expect(hook.result.current.composer.text).toBe("Use tabs.");
    await hook.rerender({ view: acknowledged(RUNNING, ["cmd_1"]), connection: "live" });
    await waitFor(() => expect(hook.result.current.composer.text).toBe(""));
    await waitFor(async () => expect(await store.read("sess_1")).toBeNull());
    await hook.unmount();
  });

  it("keeps a refused message's text to edit, and sends the next as a new message", async () => {
    const store = await createDraftStore(memoryDatabase());
    const { hook, socket } = await setup({ store });
    await waitFor(() => expect(hook.result.current.composer.loaded).toBe(true));
    await act(async () => hook.result.current.composer.setText("Do the thing."));
    await act(async () => {
      hook.result.current.composer.send({ run: RUN, sandboxLive: true });
    });
    await hook.rerender({ view: rejected(RUNNING, "cmd_1", "the run ended"), connection: "live" });
    await waitFor(() => expect(hook.result.current.composer.state.kind).toBe("failed"));
    expect(hook.result.current.composer.text).toBe("Do the thing.");
    await waitFor(async () =>
      expect(await store.read("sess_1")).toEqual({
        text: "Do the thing.",
        pendingCommandId: null,
      }),
    );
    await act(async () => {
      hook.result.current.composer.send({ run: RUN, sandboxLive: true });
    });
    expect(socket.written.map((command) => command.commandId)).toEqual(["cmd_1", "cmd_2"]);
    await hook.unmount();
  });

  it("after a restart, clears a message the replay shows landed, and never sends it again", async () => {
    const store = await createDraftStore(memoryDatabase());
    await store.write("sess_1", { text: "Sent before.", pendingCommandId: "cmd_before" });
    const { hook, socket } = await setup({ store });
    await waitFor(() => expect(hook.result.current.composer.text).toBe("Sent before."));
    await hook.rerender({ view: RUNNING, connection: "reconnecting" });
    expect(hook.result.current.composer.state).toMatchObject({
      kind: "sending",
      awaiting: "reconnect",
    });
    await hook.rerender({ view: acknowledged(RUNNING, ["cmd_before"]), connection: "caught_up" });
    await waitFor(() => expect(hook.result.current.composer.text).toBe(""));
    await waitFor(async () => expect(await store.read("sess_1")).toBeNull());
    expect(socket.written).toHaveLength(0);
    await hook.unmount();
  });

  it("after a restart, shows a message the replay lacks as not sent, and a tap sends it under its id", async () => {
    const store = await createDraftStore(memoryDatabase());
    await store.write("sess_1", { text: "Lost on the way.", pendingCommandId: "cmd_before" });
    const { hook, socket } = await setup({ store });
    await waitFor(() => expect(hook.result.current.composer.text).toBe("Lost on the way."));
    await hook.rerender({ view: RUNNING, connection: "caught_up" });
    expect(hook.result.current.composer.state).toEqual({
      kind: "not_sent",
      commandId: "cmd_before",
      why: "dropped",
    });
    expect(socket.written).toHaveLength(0);
    await act(async () => {
      hook.result.current.composer.send({ run: RUN, sandboxLive: true });
    });
    expect(socket.written).toHaveLength(1);
    expect(socket.written[0]).toMatchObject({
      commandId: "cmd_before",
      payload: { text: "Lost on the way." },
    });
    await hook.unmount();
  });

  it("does not overwrite what is typed before the saved draft is read", async () => {
    const store = await createDraftStore(memoryDatabase());
    await store.write("sess_1", { text: "Old", pendingCommandId: null });
    const { hook } = await setup({ store });
    await act(async () => hook.result.current.composer.setText("New"));
    await waitFor(() => expect(hook.result.current.composer.loaded).toBe(true));
    expect(hook.result.current.composer.text).toBe("New");
    await hook.unmount();
  });
});

describe("the draft store", () => {
  it("keeps one draft per session, removes an empty one, and clears them all", async () => {
    const db = memoryDatabase();
    const store = await createDraftStore(db, () => 1);
    await store.write("a", { text: "one", pendingCommandId: null });
    await store.write("b", { text: "two", pendingCommandId: "cmd" });
    await store.write("a", { text: "one more", pendingCommandId: null });
    expect(await store.read("a")).toEqual({ text: "one more", pendingCommandId: null });
    await store.write("a", { text: "", pendingCommandId: null });
    expect(await store.read("a")).toBeNull();
    await store.remove("b");
    expect(await store.read("b")).toBeNull();
    await store.write("c", { text: "x", pendingCommandId: null });
    await store.clear();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM composer_draft").get()).toEqual({ n: 0 });
  });
});
