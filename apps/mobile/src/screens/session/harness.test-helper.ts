/**
 * The session screen's parts under test with the real command ledger: a
 * socket that records what is written (or refuses while closed), timers the
 * test fires by hand, and the session's answers added to a view as the
 * object would add them.
 */
import type { ConnectionState, OutgoingCommand, SendResult, Timers } from "@oncue/client";
import {
  applyEvent,
  type CommandId,
  type CommittedEvent,
  parseCommittedEvent,
  type SessionView,
} from "@oncue/protocol";
import { createElement, Fragment, type ReactNode } from "react";
import { type SessionActions, useSessionActions } from "../../actions/use-session-actions";
import { fixture, viewOf } from "../../timeline/fixtures.test-helper";

export class ManualTimers implements Timers {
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

export type FakeLink = {
  open: boolean;
  readonly written: OutgoingCommand[];
  readonly send: (command: OutgoingCommand) => SendResult;
  /** Fresh command ids, `cmd_1` onward. */
  readonly newId: () => string;
};

export function fakeLink(open = true): FakeLink {
  let issued = 0;
  const link: FakeLink = {
    open,
    written: [],
    newId: () => `cmd_${++issued}`,
    send: (command) => {
      if (!link.open) {
        return "not_sent";
      }
      link.written.push(command);
      return "sent";
    },
  };
  return link;
}

/** The view after the object answered these commands. */
export function answered(
  view: SessionView,
  answers: readonly {
    readonly id: string;
    readonly state: "acknowledged" | "rejected";
    readonly detail?: string;
  }[],
): SessionView {
  const commands = new Map(view.commands);
  for (const answer of answers) {
    commands.set(answer.id as CommandId, {
      commandId: answer.id as CommandId,
      commandType: "run.follow_up",
      state: answer.state,
      acceptedBy: answer.state === "acknowledged" ? "control_plane" : null,
      rejection:
        answer.state === "rejected"
          ? {
              reason: "wrong_state",
              expectedState: null,
              actualState: null,
              detail: answer.detail ?? "the session refused it",
            }
          : null,
      at: "2026-11-30T10:00:00.000Z" as never,
    });
  }
  return { ...view, commands };
}

/** A fixture's durable events, numbered as the object numbers them. */
export function committed(name: string, take?: number): CommittedEvent[] {
  return fixture(name, take)
    .filter((fed) => fed.committed)
    .map((fed) => fed.event as CommittedEvent);
}

export { fixture, viewOf };

/** Gives its children the screen's ledger, bound to the fake link. */
export function WithActions(props: {
  readonly view: SessionView;
  readonly connection: ConnectionState;
  readonly link: FakeLink;
  readonly timers: Timers;
  readonly children: (actions: SessionActions) => ReactNode;
}) {
  const actions = useSessionActions(
    { view: props.view, connection: props.connection, sendCommand: props.link.send as never },
    { timers: props.timers, newId: props.link.newId },
  );
  return createElement(Fragment, null, props.children(actions));
}

/** The view after one more durable event, numbered after the last the view applied. */
export function withEvent(
  view: SessionView,
  type: string,
  payload: unknown,
  extra: { readonly runId?: string | null; readonly runtimeSequence?: number | null } = {},
): SessionView {
  const sequence = view.appliedThrough + 1;
  const parsed = parseCommittedEvent({
    eventId: `evt_extra_${sequence}`,
    sessionId: "sess_fixture",
    runId: extra.runId === undefined ? "run_1" : extra.runId,
    sandboxGeneration: 1,
    runtimeSequence: extra.runtimeSequence ?? null,
    type,
    occurredAt: "2026-09-02T00:10:00.000Z",
    protocolVersion: 1,
    payload,
    sessionSequence: sequence,
    committedAt: "2026-09-02T00:10:00.000Z",
  });
  if (!parsed.ok) {
    throw new Error(`${type}: ${parsed.reason}`);
  }
  return applyEvent(view, parsed.value);
}
