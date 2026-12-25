import { describe, expect, it } from "@jest/globals";
import {
  ANSWER_TIMEOUT_MS,
  type ConnectionState,
  type OutgoingCommand,
  pushCommand,
  type SendResult,
  type Timers,
} from "@oncue/client";
import type { CommandId, SessionView } from "@oncue/protocol";
import { createCommandLedger } from "./command-ledger";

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

type Answers = SessionView["commands"];

function answers(
  entries: Array<[string, "acknowledged" | { reason: string; detail: string }]>,
): Answers {
  return new Map(
    entries.map(([id, answer]) => [
      id as CommandId,
      {
        commandId: id as CommandId,
        commandType: "git.push",
        state: answer === "acknowledged" ? "acknowledged" : "rejected",
        acceptedBy: null,
        rejection:
          answer === "acknowledged"
            ? null
            : {
                reason: answer.reason,
                expectedState: null,
                actualState: null,
                detail: answer.detail,
              },
        at: "2026-11-30T10:00:00.000Z",
      },
    ]),
  ) as unknown as Answers;
}

/** A socket whose openness the test sets, recording every command written to it. */
function harness(open = true) {
  const socket = { open, written: [] as OutgoingCommand[] };
  const timers = new ManualTimers();
  let next = 0;
  const ledger = createCommandLedger({
    send: (command): SendResult => {
      if (!socket.open) {
        return "not_sent";
      }
      socket.written.push(command);
      return "sent";
    },
    timers,
    newId: () => `cmd_${++next}`,
  });
  const observe = (commands: Answers, connection: ConnectionState) =>
    ledger.observe(commands, connection);
  return { socket, timers, ledger, observe };
}

const push = { key: "git:push", build: (id: string) => pushCommand(id) };

describe("the command ledger", () => {
  it("writes a command once and calls it sent when the object acknowledges it", () => {
    const { socket, ledger, observe } = harness();
    observe(new Map(), "live");
    expect(ledger.issue(push.key, push.build)).toEqual({
      kind: "sending",
      commandId: "cmd_1",
      awaiting: "answer",
    });
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    expect(ledger.state(push.key)).toEqual({ kind: "sent", commandId: "cmd_1" });
    expect(socket.written).toHaveLength(1);
  });

  it("says what the object refused, in its own words", () => {
    const { ledger, observe } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    observe(answers([["cmd_1", { reason: "wrong_state", detail: "a run is running" }]]), "live");
    expect(ledger.state(push.key)).toEqual({
      kind: "failed",
      commandId: "cmd_1",
      reason: "wrong_state",
      detail: "a run is running",
    });
  });

  it("calls a command sent with no socket not sent, and never writes it when one opens", () => {
    const { socket, ledger, observe } = harness(false);
    observe(new Map(), "reconnecting");
    expect(ledger.issue(push.key, push.build)).toEqual({
      kind: "not_sent",
      commandId: "cmd_1",
      why: "no_connection",
    });
    socket.open = true;
    observe(new Map(), "caught_up");
    observe(new Map(), "live");
    expect(socket.written).toHaveLength(0);
    expect(ledger.state(push.key).kind).toBe("not_sent");
  });

  it("waits for the replay after a drop, and calls the command sent when the replay shows it landed", () => {
    const { socket, ledger, observe } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    observe(new Map(), "reconnecting");
    expect(ledger.state(push.key)).toEqual({
      kind: "sending",
      commandId: "cmd_1",
      awaiting: "reconnect",
    });
    // The new socket's replay carries the acknowledgement, then catches up.
    observe(answers([["cmd_1", "acknowledged"]]), "reconnecting");
    observe(answers([["cmd_1", "acknowledged"]]), "caught_up");
    expect(ledger.state(push.key)).toEqual({ kind: "sent", commandId: "cmd_1" });
    expect(socket.written).toHaveLength(1);
  });

  it("calls a command not sent when the replay ends without it, and writes it again only on retry, under its id", () => {
    const { socket, ledger, observe } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    observe(new Map(), "reconnecting");
    observe(new Map(), "offline");
    observe(new Map(), "caught_up");
    expect(ledger.state(push.key)).toEqual({
      kind: "not_sent",
      commandId: "cmd_1",
      why: "dropped",
    });
    // Further changes of the socket write nothing.
    observe(new Map(), "live");
    observe(new Map(), "reconnecting");
    observe(new Map(), "caught_up");
    expect(socket.written).toHaveLength(1);

    expect(ledger.retry(push.key)).toEqual({
      kind: "sending",
      commandId: "cmd_1",
      awaiting: "answer",
    });
    expect(socket.written.map((command) => command.commandId)).toEqual(["cmd_1", "cmd_1"]);
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    expect(ledger.state(push.key).kind).toBe("sent");
  });

  it("judges a command written mid-replay only once the socket has caught up and dropped again", () => {
    const { ledger, observe } = harness();
    observe(new Map(), "reconnecting");
    ledger.issue(push.key, push.build);
    // The replay finishing is not a drop; the answer still comes.
    observe(new Map(), "caught_up");
    expect(ledger.state(push.key).kind).toBe("sending");
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    expect(ledger.state(push.key).kind).toBe("sent");
  });

  it("sends nothing on a second press while the first is out", () => {
    const { socket, ledger, observe } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    expect(ledger.issue(push.key, push.build)).toMatchObject({
      kind: "sending",
      commandId: "cmd_1",
    });
    expect(socket.written).toHaveLength(1);
  });

  it("calls a command not sent when a live socket gives no answer in time, and a late answer still settles it", () => {
    const { timers, ledger, observe } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    timers.fire(ANSWER_TIMEOUT_MS);
    expect(ledger.state(push.key)).toEqual({
      kind: "not_sent",
      commandId: "cmd_1",
      why: "unanswered",
    });
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    expect(ledger.state(push.key).kind).toBe("sent");
  });

  it("stops the answer's clock while the socket is down, so only the replay decides", () => {
    const { timers, ledger, observe } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    observe(new Map(), "reconnecting");
    expect(timers.pending.size).toBe(0);
    timers.fire(ANSWER_TIMEOUT_MS);
    expect(ledger.state(push.key)).toMatchObject({ kind: "sending", awaiting: "reconnect" });
  });

  it("reuses a not-sent command's id on the next press, and mints a new one after an answer", () => {
    const { socket, ledger, observe } = harness(false);
    observe(new Map(), "reconnecting");
    ledger.issue(push.key, push.build);
    socket.open = true;
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    expect(socket.written.map((command) => command.commandId)).toEqual(["cmd_1"]);
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    ledger.issue(push.key, push.build);
    expect(socket.written.map((command) => command.commandId)).toEqual(["cmd_1", "cmd_2"]);
  });

  it("sends nothing when the builder says the command cannot apply", () => {
    const { socket, ledger, observe } = harness();
    observe(new Map(), "live");
    expect(ledger.issue("cancel", () => null)).toEqual({ kind: "idle" });
    expect(socket.written).toHaveLength(0);
  });

  it("reuses a restored id, and settles at once without writing when the view already has its answer", () => {
    const { socket, ledger, observe } = harness();
    observe(answers([["cmd_old", "acknowledged"]]), "live");
    expect(ledger.issue("message", (id) => pushCommand(id), "cmd_old")).toEqual({
      kind: "sent",
      commandId: "cmd_old",
    });
    expect(socket.written).toHaveLength(0);
    observe(new Map(), "live");
    ledger.issue("other", (id) => pushCommand(id), "cmd_restored");
    expect(socket.written.map((command) => command.commandId)).toEqual(["cmd_restored"]);
  });

  it("forgets a settled action but keeps one that is sending, and tells its listeners", () => {
    const { ledger, observe } = harness();
    let heard = 0;
    const stop = ledger.subscribe(() => {
      heard += 1;
    });
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    ledger.forget(push.key);
    expect(ledger.state(push.key).kind).toBe("sending");
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    ledger.forget(push.key);
    expect(ledger.state(push.key)).toEqual({ kind: "idle" });
    expect(heard).toBeGreaterThanOrEqual(3);
    stop();
    expect(ledger.retry("nothing")).toEqual({ kind: "idle" });
  });

  it("stops every timer and changes nothing once disposed", () => {
    const { timers, ledger, observe, socket } = harness();
    observe(new Map(), "live");
    ledger.issue(push.key, push.build);
    ledger.dispose();
    expect(timers.pending.size).toBe(0);
    ledger.issue("other", push.build);
    observe(answers([["cmd_1", "acknowledged"]]), "live");
    expect(ledger.state(push.key).kind).toBe("sending");
    expect(socket.written).toHaveLength(1);
  });
});
