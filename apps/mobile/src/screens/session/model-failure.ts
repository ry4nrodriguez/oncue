/**
 * What a session says when its model stops it (record 15): the failure in
 * plain words and the way forward for the state the key and the sandbox are
 * in. A copy of the web's `features/session/model-failure.ts`, which lives in
 * the web app; both should move to the client package together.
 */
import { MODEL_FAILURE_WORDS, PROVIDER_LABEL } from "@oncue/client";
import type { PayloadOf, RunView } from "@oncue/protocol";

export type ModelFailure = NonNullable<PayloadOf<"run.paused">["modelFailure"]>;

/**
 * Where a run's model connection stands. `replaceable` is a key that stopped
 * working and can be replaced in place; `gone` was revoked or deleted.
 */
export type RunConnectionState = "active" | "replaceable" | "gone";

type ConnectionRef = { readonly modelConnectionId: string };

/** A run with no model record reads as active: nothing is known to be wrong. */
export function runConnectionStateOf(
  connectionId: string | null,
  active: readonly ConnectionRef[],
  inactive: readonly ConnectionRef[],
): RunConnectionState {
  if (connectionId === null) {
    return "active";
  }
  const named = (connection: ConnectionRef) => connection.modelConnectionId === connectionId;
  return active.some(named) ? "active" : inactive.some(named) ? "replaceable" : "gone";
}

/** The failure a run is stopped on, or null. Only while it is paused: a resumed run's pause is history. */
export function pausedModelFailureOf(
  run: Pick<RunView, "state" | "pause"> | null,
): ModelFailure | null {
  if (run === null || run.state !== "paused" || run.pause?.reason !== "model_failure") {
    return null;
  }
  return run.pause.modelFailure ?? null;
}

/** The category's plain words; the payload's own `message` is a diagnostic, not a sentence. */
export function modelFailureSentence(failure: ModelFailure): string {
  return `Model request failed: ${MODEL_FAILURE_WORDS[failure.category]}.`;
}

/**
 * The card's title: short, as the design draws it. A rejected key names its
 * provider; anything else is the failure's own words.
 */
export function modelFailureTitle(
  failure: ModelFailure,
  provider: keyof typeof PROVIDER_LABEL | null,
): string {
  if (failure.category === "authentication_failed" && provider !== null) {
    return `${PROVIDER_LABEL[provider]} rejected the key`;
  }
  return modelFailureSentence(failure);
}

export const KEY_GUIDANCE: Record<Exclude<RunConnectionState, "active">, string> = {
  replaceable:
    "The model key for this session has stopped working. Replace it under Settings, Model providers, then come back here to continue.",
  gone: "The model key for this session was removed. Add a working key under Settings, Model providers, then start a new session to continue the work.",
};

const REPLACE_THEN_CONTINUE =
  "Nothing is lost. Replace the key or pick another model, then carry on.";
const KEY_REMOVED =
  "The key this run used has since been removed. Add a working key, or pick another model.";
const KEY_LISTED_ACTIVE =
  "The key is listed as active. Replace it if the provider still rejects it.";
const CONTINUE_NOW = "Continue picks the run up from its last checkpoint.";
const CONTINUE_LATER =
  "A message can't reach the run while its sandbox is still running. Stop the run to send a new message, or wait: once the sandbox stops, the run can continue.";

export type ModelFailureNote = {
  /** What stopped the run. */
  readonly failure: string;
  /** What the person can do now, or null while the key's state is not known. */
  readonly next: string | null;
  /** Whether the way forward is in Settings, Model providers. */
  readonly linksToKeys: boolean;
};

/** The note for a run paused on a model failure; `connection` null until the key has been read since the pause. */
export function modelFailureNote(input: {
  readonly failure: ModelFailure;
  readonly sandboxLive: boolean;
  readonly connection: RunConnectionState | null;
}): ModelFailureNote {
  const { failure, sandboxLive, connection } = input;
  const sentence = modelFailureSentence(failure);
  const rejected = failure.category === "authentication_failed";
  switch (connection) {
    case null:
      return { failure: sentence, next: null, linksToKeys: rejected };
    case "gone":
      return { failure: sentence, next: KEY_REMOVED, linksToKeys: true };
    case "replaceable":
      return { failure: sentence, next: REPLACE_THEN_CONTINUE, linksToKeys: true };
    case "active": {
      const forward = sandboxLive ? CONTINUE_LATER : CONTINUE_NOW;
      return {
        failure: sentence,
        next: rejected ? `${KEY_LISTED_ACTIVE} ${forward}` : forward,
        linksToKeys: rejected,
      };
    }
  }
}

/** Why a paused or interrupted run takes no message now, as the web's note says it. */
export const WAIT_GUIDANCE: Record<"sandbox_running" | "replacing", string> = {
  sandbox_running:
    "Its sandbox is still running, so a message can't reach it. Stop the run to send a new message, or wait: once the idle sandbox stops, Continue picks the run up from its last checkpoint.",
  replacing:
    "OnCue is moving this run to a new sandbox and will resume it itself. Send your message once it is running again.",
};

/**
 * A run whose next message needs a key that no longer works: the composer
 * offers no send the object would refuse. Pure, as the web's.
 */
export function continueNeedsNewKey(
  run: Pick<RunView, "state" | "ending" | "pause" | "interruption"> | null,
  sandboxLive: boolean,
  runModelUsable: boolean,
): boolean {
  if (runModelUsable || sandboxLive || run === null) {
    return false;
  }
  if (run.ending !== null) {
    return true;
  }
  if (run.state === "interrupted") {
    return run.interruption?.reason !== "sandbox_replaced";
  }
  return run.state === "paused";
}
