/**
 * Each harness the sandbox image installs, in catalog order, with what the
 * phone shows about it: ready (the deployment enables it and a key exists for
 * a provider it drives), needs a key, or not available (the deployment does
 * not enable it). A copy of the web's `harness-state.ts` rules, which should
 * move to `packages/client` with the web importing them.
 */
import { isModelProvider, type ModelProvider, PROVIDER_LABEL } from "@oncue/client";
import { DEFAULT_RUNTIME_ID, RUNTIME_CATALOG, RUNTIME_IDS, type RuntimeId } from "@oncue/protocol";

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

/** `enabled` absent (an older Worker) means the default harness alone. */
export function harnessOptions(
  enabled: readonly { readonly id: string }[] | undefined,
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

/** Which keys a harness works with, in one short line: "A or B", or "A, B or C". */
export function keysLine(providers: readonly ModelProvider[]): string {
  const names = providers.map((provider) => PROVIDER_LABEL[provider]);
  const last = names.pop();
  if (last === undefined) {
    return "Works with no provider OnCue connects";
  }
  if (names.length === 0) {
    // "An" before a name that starts with a vowel sound; "xAI" is said "ex-A-I".
    return `Works with ${/^[AEIOUx]/.test(last) ? "an" : "a"} ${last} key`;
  }
  return `Works with ${names.join(", ")} or ${last} keys`;
}
