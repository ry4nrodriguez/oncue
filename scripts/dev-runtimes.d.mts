// Types for `dev-runtimes.mjs`, which root scripts run as plain JavaScript and
// the web package's TypeScript imports.

type Env = Readonly<Record<string, string | undefined>>;

export const IMAGE_RUNTIMES: readonly string[];
export const LOCAL_RUNTIME_BINARIES: Readonly<Record<"codex" | "pi" | "claude", string>>;
export function machineRuntimes(env?: Env): string[];
export function localRuntimeBinaries(env?: Env): Record<string, string>;
export function localRuntimeAllowlist(
  kind: "image" | "machine",
  env?: Env,
  written?: string | undefined,
): string;
export function liveModels(env?: Env): {
  readonly models: string;
  readonly openaiKeyService: string | null;
};
