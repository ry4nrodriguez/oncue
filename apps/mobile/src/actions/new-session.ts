/**
 * Starting a session from the phone: what the new-session screen offers
 * (repositories, models, harnesses), read from `GET /api/me`'s setup as the
 * web's Home reads it, and the start itself. The start's id is kept until
 * the Worker answers that the session exists, so a tap after no answer is
 * the same start, and the Worker makes it at most once.
 */
import {
  type CreateSessionResult,
  createFailureCopy,
  type IdGenerator,
  isModelProvider,
  type ModelConnectionSummary,
  type ModelProvider,
  type ModelSpecSummary,
  type RuntimeSummary,
  type SetupState,
} from "@oncue/client";
import { DEFAULT_RUNTIME_ID, RUNTIME_CATALOG, RUNTIME_IDS, type RuntimeId } from "@oncue/protocol";
import { useCallback, useRef, useState } from "react";
import type { Api } from "../api/request";
import { type CreateSessionInput, createSession } from "../api/sessions";
import { useRequest } from "./use-request";

export type HarnessState = "ready" | "needs_key" | "unavailable";

export type HarnessOption = {
  readonly id: RuntimeId;
  readonly name: string;
  readonly providers: readonly ModelProvider[];
  readonly state: HarnessState;
};

function isProvider(value: string): value is ModelProvider {
  return isModelProvider(value);
}

/** The providers the workspace holds a working key for. */
export function connectedProvidersOf(
  connections: readonly Pick<ModelConnectionSummary, "provider">[],
): ReadonlySet<ModelProvider> {
  const providers = new Set<ModelProvider>();
  for (const connection of connections) {
    if (connection.provider !== undefined) {
      providers.add(connection.provider);
    }
  }
  return providers;
}

/**
 * Every harness the sandbox image installs, with its readiness, as the web's
 * Settings lists them: ready (enabled, and a key for a provider it drives),
 * needs a key (enabled, no key), or unavailable (not enabled by the
 * deployment; nothing the person can do). `enabled` absent is an older Worker,
 * which offered OpenCode alone.
 */
export function harnessOptions(
  enabled: readonly Pick<RuntimeSummary, "id">[] | undefined,
  connected: ReadonlySet<ModelProvider>,
): readonly HarnessOption[] {
  const on = new Set<string>(
    enabled === undefined ? [DEFAULT_RUNTIME_ID] : enabled.map((runtime) => runtime.id),
  );
  return RUNTIME_IDS.filter((id) => RUNTIME_CATALOG[id].inImage).map((id) => {
    const descriptor = RUNTIME_CATALOG[id];
    const providers = descriptor.providers.filter(isProvider);
    const state: HarnessState = !on.has(id)
      ? "unavailable"
      : providers.some((provider) => connected.has(provider))
        ? "ready"
        : "needs_key";
    return { id, name: descriptor.name, providers, state };
  });
}

export type ModelOption = {
  readonly connectionId: string;
  readonly provider: ModelProvider | null;
  readonly modelId: string;
  readonly name: string;
  readonly effort: ModelSpecSummary["effort"];
  readonly defaultEffort: ModelSpecSummary["defaultEffort"];
  readonly recommended: boolean;
};

/**
 * The models a new session can run on: each connected key's current models,
 * or the key's own model where the Worker listed no catalog. Legacy models
 * are left out, as the web's picker leaves them out of a new choice.
 */
export function modelOptions(
  connections: readonly ModelConnectionSummary[],
): readonly ModelOption[] {
  const options: ModelOption[] = [];
  for (const connection of connections) {
    const provider = connection.provider ?? null;
    if (connection.models === undefined || connection.models.length === 0) {
      if (connection.modelId !== undefined) {
        options.push({
          connectionId: connection.modelConnectionId,
          provider,
          modelId: connection.modelId,
          name: connection.label,
          effort: null,
          defaultEffort: null,
          recommended: true,
        });
      }
      continue;
    }
    for (const spec of connection.models) {
      if (spec.status !== "current") {
        continue;
      }
      options.push({
        connectionId: connection.modelConnectionId,
        provider,
        modelId: spec.modelId,
        name: spec.name,
        effort: spec.effort,
        defaultEffort: spec.defaultEffort,
        recommended: spec.recommended,
      });
    }
  }
  return options;
}

export type StartChoices = {
  readonly repositories: readonly { readonly id: string; readonly fullName: string }[];
  readonly models: readonly ModelOption[];
  readonly harnesses: readonly HarnessOption[];
};

/** What the new-session screen can offer, or null while setup is unfinished. */
export function startChoices(setup: SetupState): StartChoices | null {
  if (setup.kind !== "ready") {
    return null;
  }
  return {
    repositories: setup.repositories.map((repository) => ({
      id: repository.repositoryConnectionId,
      fullName: repository.fullName,
    })),
    models: modelOptions(setup.modelConnections),
    harnesses: harnessOptions(setup.runtimes, connectedProvidersOf(setup.modelConnections)),
  };
}

/**
 * The model a start names when the person picked none: the recommended model
 * of the oldest key, since the Worker lists keys newest first and connecting a
 * second provider must not change a choice nobody made. Null with no key.
 */
export function defaultModel(options: readonly ModelOption[]): ModelOption | null {
  const oldest = options.at(-1)?.connectionId;
  if (oldest === undefined) {
    return null;
  }
  const own = options.filter((option) => option.connectionId === oldest);
  return own.find((option) => option.recommended) ?? own[0] ?? null;
}

/** A problem with the inputs before anything is sent, or null when they can go. Pure. */
export function startProblem(input: { readonly text: string }): string | null {
  return input.text.trim().length === 0 ? "Write what the agent should do." : null;
}

function startWords(result: CreateSessionResult): string | null {
  return result.kind === "created" || result.kind === "unreachable" || result.kind === "denied"
    ? null
    : createFailureCopy(result);
}

/**
 * The start button. The id is kept until a session is created, so a start
 * that got no answer and is tapped again is the same start.
 */
export function useNewSession(api: Api, newId: IdGenerator) {
  const pendingId = useRef<string | null>(null);
  const [lastId, setLastId] = useState<string | null>(null);
  const request = useRequest((input: CreateSessionInput) => createSession(api, input), startWords);
  const runRequest = request.run;
  const start = useCallback(
    async (input: Omit<CreateSessionInput, "commandId">): Promise<CreateSessionResult | null> => {
      if (startProblem(input) !== null) {
        return null;
      }
      const commandId = pendingId.current ?? newId();
      pendingId.current = commandId;
      setLastId(commandId);
      const result = await runRequest({ ...input, commandId });
      // Only an answer that the session exists, or a refusal, frees the id.
      if (result !== null && result.kind !== "unreachable") {
        pendingId.current = null;
      }
      return result;
    },
    [newId, runRequest],
  );
  const sessionId = request.result?.kind === "created" ? request.result.sessionId : null;
  return {
    status: request.status,
    result: request.result,
    problem: request.problem,
    sessionId,
    /** The id the last start went out under, for a test or a log that names no content. */
    commandId: lastId,
    start,
  };
}
