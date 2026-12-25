/**
 * What a client sends over the session socket and what becomes of it, apart
 * from the React hooks that do the sending (`@oncue/client/react`). A send
 * resolves on the object's `command.acknowledged` or `command.rejected`,
 * never on the socket taking the frame.
 */
import type {
  CommandType,
  HeldMessageView,
  ProtocolCommand,
  SessionView,
  SideFrame,
} from "@oncue/protocol";
import type { ConnectionState } from "./transport";

/**
 * The fields a caller chooses for a command. The envelope fields are excluded;
 * the object takes `issuedByUserId` from the authenticated connection, never
 * the wire, so a caller cannot claim an identity.
 */
export type OutgoingCommand<T extends CommandType = CommandType> = Pick<
  Extract<ProtocolCommand, { readonly type: T }>,
  "commandId" | "runId" | "expected" | "payload"
> & { readonly type: T };

/** What became of a send: written to the socket, held for the next socket, or dropped. */
export type SendResult = "sent" | "queued" | "not_sent";

export type SendOptions = {
  /**
   * Hold the command while no socket is open and write it once one opens. Safe
   * because the object answers a repeated command id with its first answer.
   */
  readonly queue?: boolean;
  /** Called once the command is written to a socket, now or when a queued one is flushed. */
  readonly onSent?: () => void;
};

export type SessionConnection = {
  readonly view: SessionView;
  readonly connection: ConnectionState;
  /**
   * The control plane refused this session. "Not yours" and "does not exist"
   * look the same so session ids cannot be probed (record 05).
   */
  readonly denied: boolean;
  /**
   * Sends a command over the live socket. The result says whether it was
   * written, not whether it was admitted, which arrives later as
   * `command.acknowledged` or `command.rejected`. On `not_sent` the caller
   * keeps its idempotency id and retries.
   */
  readonly sendCommand: <T extends CommandType>(
    command: OutgoingCommand<T>,
    options?: SendOptions,
  ) => SendResult;
  /** Drops a queued command before it is written; false once it has left or was never queued. */
  readonly cancelQueued: (commandId: string) => boolean;
  /** The terminal's frames, which share the socket and never enter the store. */
  readonly terminal: TerminalChannel;
  /**
   * The messages waiting for the next run, oldest first, as the object last
   * said. Empty until it says, and on a server too old to say.
   */
  readonly held: readonly HeldMessageView[];
  /** The side chats' frames, which share the socket and never enter the store. */
  readonly side: SideChannel;
};

/**
 * Side-chat frames from the session socket (record 13, "Side chat"). Nothing
 * is held for a later socket, so a client reads its chats again on each new
 * one, which `epoch` counts.
 */
export type SideChannel = {
  /** Bumped each time a socket opens. */
  readonly epoch: number;
  /** Hears every well-formed side frame; returns the unsubscribe. */
  readonly subscribe: (listener: (frame: SideFrame) => void) => () => void;
};

/**
 * The terminal's side of the session socket (record 13). Its frames are a
 * stream outside the event log: nothing is held for a later socket, and a new
 * socket means attaching again, which `epoch` counts.
 */
export type TerminalChannel = {
  /** Bumped each time a socket opens; a terminal attaches again on each. */
  readonly epoch: number;
  /** Writes a frame to the open socket; false when none is open, and the frame is dropped. */
  readonly send: (frame: string) => boolean;
  /** Hears every frame starting with `TERMINAL_FRAME_PREFIX`, unparsed; returns the unsubscribe. */
  readonly subscribe: (listener: (frame: string) => void) => () => void;
};

/** A handshake that has not opened by now is abandoned and retried. */
export const CONNECT_TIMEOUT_MS = 10_000;

/**
 * How long a socket must stay open before the backoff starts again from its
 * first step, so a server that accepts and then closes at once is not
 * reconnected to every half second.
 */
export const STABLE_AFTER_MS = 10_000;

/**
 * While the platform reports itself offline, a socket is still tried this
 * often, because the browser's `navigator.onLine` can be wrong (some VPNs and
 * captive networks) and the `online` event would then never come.
 */
export const OFFLINE_RETRY_MS = 8_000;

/**
 * How often a client that asks for a keepalive sends one while its socket is
 * open and the app is in the foreground. Mobile networks drop a socket that
 * has been quiet for a minute or two without a close reaching either end.
 */
export const KEEPALIVE_INTERVAL_MS = 25_000;

/**
 * How long a keepalive waits for any frame back before the socket is taken
 * for dead, closed, and replaced. Any frame counts, since one queued behind a
 * replay batch proves the link as well as the reply does.
 */
export const KEEPALIVE_TIMEOUT_MS = 10_000;

/**
 * How long a sent command waits for the object's answer before the screen
 * says so. A socket that dropped before the object read the frame never
 * answers; the retry reuses the command id, so a late answer is harmless.
 */
export const ANSWER_TIMEOUT_MS = 15_000;

export type CommandOutcome =
  | { readonly kind: "acknowledged" }
  | { readonly kind: "rejected"; readonly reason: string; readonly detail: string }
  /** Written to a socket, and no answer came in time. */
  | { readonly kind: "unanswered" }
  /** No socket was open, and the command was not one to hold. */
  | { readonly kind: "not_sent" }
  /** Held for the next socket, then withdrawn before it left. */
  | { readonly kind: "withdrawn" };

/** Plain words for an outcome the person needs to act on; `null` for one they do not. */
export function outcomeProblem(outcome: CommandOutcome): string | null {
  switch (outcome.kind) {
    case "acknowledged":
    case "withdrawn":
      return null;
    case "rejected":
      return `Not accepted: ${outcome.detail}.`;
    case "unanswered":
      return "OnCue didn't answer in time. Try again.";
    case "not_sent":
      return "Not sent: OnCue is reconnecting. Try again in a moment.";
  }
}

/** A card's answer, sent as a command; the card is busy until the outcome and says what failed. */
export type AnswerHandler<A> = (answer: A) => Promise<CommandOutcome> | CommandOutcome;

export type Issued = {
  /** What the socket did with it. */
  readonly sent: SendResult | "answered";
  readonly outcome: Promise<CommandOutcome>;
};
