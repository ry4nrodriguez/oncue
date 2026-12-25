/**
 * The phone's record of each command it sends over the session socket, and
 * the rule it keeps: a command is written once. Its
 * answer is the object's `command.acknowledged` or `command.rejected`, which
 * are durable events and so arrive live or in a replay. If the socket drops
 * before the answer, the ledger waits for the next socket's replay: an answer
 * in it settles the command, and none marks it not sent. A command that is
 * not sent stays so until the person taps retry, which writes the same
 * command under the same id, so the object applies it at most once. Nothing
 * here ever writes a command by itself.
 *
 * Pure apart from the timers and the `send` it is given, so it is tested
 * without React; `use-session-actions.ts` binds it to a screen.
 */
import {
  ANSWER_TIMEOUT_MS,
  type ConnectionState,
  type OutgoingCommand,
  type SendResult,
  type TimerHandle,
  type Timers,
} from "@oncue/client";
import type { CommandId, SessionView } from "@oncue/protocol";

export type NotSentWhy =
  /** No socket was open when it was sent. */
  | "no_connection"
  /** The socket dropped before the answer, and the next socket's replay did not show it. */
  | "dropped"
  /** The socket stayed up and no answer came in time. */
  | "unanswered";

export type ActionState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "sending";
      readonly commandId: string;
      /** `reconnect` once the socket dropped: the answer is looked for in the next replay. */
      readonly awaiting: "answer" | "reconnect";
    }
  | { readonly kind: "sent"; readonly commandId: string }
  | { readonly kind: "not_sent"; readonly commandId: string; readonly why: NotSentWhy }
  /** The object refused it; `reason` and `detail` are its own words. */
  | {
      readonly kind: "failed";
      readonly commandId: string;
      readonly reason: string;
      readonly detail: string;
    };

export const IDLE: ActionState = { kind: "idle" };

type Commands = SessionView["commands"];

type Entry = {
  command: OutgoingCommand;
  state: Exclude<ActionState, { readonly kind: "idle" }>;
  /** Whether the socket was open and caught up at some point since the write. */
  seenOpen: boolean;
  /** The socket dropped after it was seen open; the next replay decides. */
  awaitingReplay: boolean;
  timer: TimerHandle;
};

export type CommandLedger = {
  /**
   * Sends `key`'s command, or tells why not. `build` gets the command id: a
   * new one, or the id of a command on this key that was not sent, so a tap
   * after a failure to send is the same command. While one is sending, a
   * second press sends nothing. `build` returning null sends nothing.
   */
  readonly issue: (
    key: string,
    build: (commandId: string) => OutgoingCommand | null,
    /** An id to reuse when this ledger has none for the key: a message sent before the app restarted. */
    reuse?: string,
  ) => ActionState;
  /** Writes a not-sent command again, as it was, under its own id. */
  readonly retry: (key: string) => ActionState;
  /** Reads the session's answers and the socket's state; call on every change of either. */
  readonly observe: (commands: Commands, connection: ConnectionState) => void;
  readonly state: (key: string) => ActionState;
  /** Clears a settled action, so its button reads as new. A sending one is kept. */
  readonly forget: (key: string) => void;
  /** Hears every change; returns the unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Bumped on every change, for `useSyncExternalStore`. */
  readonly version: () => number;
  /** Stops every timer; nothing changes after it. */
  readonly dispose: () => void;
};

function isOpen(connection: ConnectionState): boolean {
  return connection === "live" || connection === "caught_up";
}

function answerOf(commands: Commands, commandId: string) {
  return commands.get(commandId as CommandId);
}

export function createCommandLedger(input: {
  /** The session hook's `sendCommand`, never asked to queue. */
  readonly send: (command: OutgoingCommand) => SendResult;
  readonly timers: Timers;
  readonly newId: () => string;
}): CommandLedger {
  const { send, timers, newId } = input;
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let commands: Commands = new Map();
  let connection: ConnectionState = "connecting";
  let version = 0;
  let disposed = false;

  function changed() {
    version += 1;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function settleFromAnswer(entry: Entry): boolean {
    const answer = answerOf(commands, entry.state.commandId);
    if (answer === undefined) {
      return false;
    }
    timers.clearTimer(entry.timer);
    entry.timer = undefined;
    entry.awaitingReplay = false;
    entry.state =
      answer.state === "acknowledged"
        ? { kind: "sent", commandId: entry.state.commandId }
        : {
            kind: "failed",
            commandId: entry.state.commandId,
            reason: answer.rejection?.reason ?? "rejected",
            detail: answer.rejection?.detail ?? "the session refused it",
          };
    return true;
  }

  /** Writes `entry`'s command once, and starts waiting for its answer. */
  function write(key: string, entry: Entry): void {
    const commandId = entry.state.commandId;
    if (settleFromAnswer(entry)) {
      return;
    }
    const result = send(entry.command);
    if (result !== "sent") {
      entry.state = { kind: "not_sent", commandId, why: "no_connection" };
      return;
    }
    entry.state = { kind: "sending", commandId, awaiting: "answer" };
    entry.seenOpen = isOpen(connection);
    entry.awaitingReplay = false;
    timers.clearTimer(entry.timer);
    entry.timer = timers.setTimer(() => {
      const current = entries.get(key);
      if (disposed || current !== entry || entry.state.kind !== "sending" || entry.awaitingReplay) {
        return;
      }
      entry.timer = undefined;
      entry.state = { kind: "not_sent", commandId, why: "unanswered" };
      changed();
    }, ANSWER_TIMEOUT_MS);
  }

  return {
    issue(key, build, reuse) {
      const existing = entries.get(key);
      if (disposed || existing?.state.kind === "sending") {
        return existing?.state ?? IDLE;
      }
      const commandId =
        existing?.state.kind === "not_sent"
          ? existing.state.commandId
          : existing === undefined && reuse !== undefined
            ? reuse
            : newId();
      const command = build(commandId);
      if (command === null) {
        return existing?.state ?? IDLE;
      }
      timers.clearTimer(existing?.timer);
      const entry: Entry = {
        command,
        state: { kind: "sending", commandId, awaiting: "answer" },
        seenOpen: false,
        awaitingReplay: false,
        timer: undefined,
      };
      entries.set(key, entry);
      write(key, entry);
      changed();
      return entry.state;
    },

    retry(key) {
      const entry = entries.get(key);
      if (disposed || entry === undefined || entry.state.kind !== "not_sent") {
        return entry?.state ?? IDLE;
      }
      write(key, entry);
      changed();
      return entry.state;
    },

    observe(nextCommands, nextConnection) {
      if (disposed) {
        return;
      }
      commands = nextCommands;
      connection = nextConnection;
      let any = false;
      for (const entry of entries.values()) {
        const { kind } = entry.state;
        if (kind !== "sending" && kind !== "not_sent") {
          continue;
        }
        // A late answer settles a command even after it was called not sent.
        if (settleFromAnswer(entry)) {
          any = true;
          continue;
        }
        if (kind !== "sending") {
          continue;
        }
        const commandId = entry.state.commandId;
        if (isOpen(nextConnection)) {
          if (entry.awaitingReplay) {
            // The replay ran to the end without this command's answer.
            entry.awaitingReplay = false;
            entry.state = { kind: "not_sent", commandId, why: "dropped" };
            any = true;
          } else {
            entry.seenOpen = true;
          }
        } else if (entry.seenOpen && !entry.awaitingReplay) {
          // Dropped after it was written: the clock stops, and the replay decides.
          timers.clearTimer(entry.timer);
          entry.timer = undefined;
          entry.awaitingReplay = true;
          entry.state = { kind: "sending", commandId, awaiting: "reconnect" };
          any = true;
        }
      }
      if (any) {
        changed();
      }
    },

    state(key) {
      return entries.get(key)?.state ?? IDLE;
    },

    forget(key) {
      const entry = entries.get(key);
      if (entry === undefined || entry.state.kind === "sending") {
        return;
      }
      timers.clearTimer(entry.timer);
      entries.delete(key);
      changed();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    version: () => version,

    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        timers.clearTimer(entry.timer);
      }
      listeners.clear();
    },
  };
}
