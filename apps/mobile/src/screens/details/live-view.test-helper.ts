/**
 * A session whose sandbox is still up: the protocol's good stream up to its
 * idle stop, with a bridge that offers a terminal and, when asked, a terminal
 * open or ended.
 */
import type { CommittedEvent, SessionView } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { fixture } from "../../timeline/fixtures.test-helper";
import { viewFrom } from "./details.test-helper";

export const TERMINAL_ID = "term_1";

export function liveEvents(
  options: {
    readonly capabilities?: readonly string[];
    readonly terminal?: "open" | "exited";
    /** False leaves the bridge as the idle sandbox had it, without a terminal. */
    readonly connect?: boolean;
  } = {},
): CommittedEvent[] {
  const all = fixture("good-stream")
    .filter((fed) => fed.committed)
    .map((fed) => fed.event as CommittedEvent);
  // The stream stops while the sandbox works, or, without a new bridge, once it went idle.
  const cut = all.findIndex(
    (event) => event.type === (options.connect === false ? "sandbox.checkpointed" : "sandbox.idle"),
  );
  const events = all.slice(0, cut);
  let sequence = events.length;
  const base = { sessionId: "sess_fixture", sandboxGeneration: 1, runId: null } as const;
  const add = (event: (sequence: number) => CommittedEvent) => {
    sequence += 1;
    events.push(event(sequence));
  };
  if (options.connect === false) {
    return events;
  }
  add(
    (sessionSequence) =>
      makeCommittedEvent(
        "runtime.connected",
        {
          ...base,
          eventId: "evt_live_runtime",
          occurredAt: "2026-09-02T00:01:00.000Z",
          payload: {
            bridgeVersion: "0.1.0",
            runtimeName: "opencode",
            runtimeVersion: "1.0.0",
            protocolVersion: 1,
            capabilities: [...(options.capabilities ?? ["tools", "terminal", "preview"])],
          },
        },
        { sessionSequence },
      ) as CommittedEvent,
  );
  if (options.terminal !== undefined) {
    add(
      (sessionSequence) =>
        makeCommittedEvent(
          "terminal.opened",
          {
            ...base,
            eventId: "evt_live_terminal",
            occurredAt: "2026-09-02T00:01:10.000Z",
            payload: { terminalId: TERMINAL_ID, rows: 24, cols: 80 },
          },
          { sessionSequence },
        ) as CommittedEvent,
    );
  }
  if (options.terminal === "exited") {
    add(
      (sessionSequence) =>
        makeCommittedEvent(
          "terminal.closed",
          {
            ...base,
            eventId: "evt_live_terminal_closed",
            occurredAt: "2026-09-02T00:01:20.000Z",
            payload: { terminalId: TERMINAL_ID, reason: "exited", exitCode: 2, signal: null },
          },
          { sessionSequence },
        ) as CommittedEvent,
    );
  }
  return events;
}

export function liveView(options: Parameters<typeof liveEvents>[0] = {}): SessionView {
  return viewFrom(liveEvents(options));
}
