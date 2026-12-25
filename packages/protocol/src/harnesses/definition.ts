/**
 * One harness, as data: what the catalog says about it and how the root
 * supervisor may start it. `RUNTIME_CATALOG`, the supervisor's spawn rules,
 * the runtime host's fresh directories, and the dev host's binary variables
 * are all built from these definitions, so adding a harness is one file here
 * plus its adapter in the bridge.
 *
 * Pure data with no Node API: the root supervisor's bundle imports it, and the
 * privilege boundary it carries is fixed when that bundle is built.
 */

import type { SubagentName } from "../families/agents";
import type { EffortLevel } from "../schema";

/**
 * How the bridge drives the harness: its own loopback HTTP server (OpenCode),
 * its own protocol over stdio under the runtime host (Codex, Pi, Claude Code),
 * or the Agent Client Protocol over stdio under the runtime host.
 */
export type HarnessControl = "http" | "native" | "acp";

/**
 * The key a harness names its own fresh home under. The runtime host creates
 * that directory new, like any fresh directory, and refuses to start the
 * harness unless `HOME` is the same path, so nothing the agent wrote in an
 * earlier home is loaded.
 */
export const FRESH_HOME_KEY = "RUNTIME_FRESH_HOME";

/**
 * A file the runtime host writes into one of the harness's fresh directories
 * before starting it, for a setting the harness reads only from a file.
 */
export interface SeededFile {
  /** The fresh directory's key, one of the harness's `freshDirKeys`. */
  readonly dirKey: string;
  /** A plain relative path inside it: no empty, `.`, or `..` segment. */
  readonly path: string;
  /** The file's text; a `{{KEY}}` naming one of `SEED_VALUE_PATTERNS` takes the start's value. */
  readonly content: string;
}

/**
 * The key naming which harness a hosted start is for. The runtime host writes
 * only that harness's seeded files and links, and the supervisor holds the
 * value to the definition's own id for any harness that has them.
 */
export const HARNESS_ENV_KEY = "RUNTIME_HARNESS";

/**
 * Values a seeded file can take from the start's environment, written
 * `{{KEY}}` in its content, each with the only shape the runtime host accepts:
 * the relay's loopback port, and the model's id.
 */
export const SEED_VALUE_PATTERNS: Readonly<Record<string, RegExp>> = {
  RUNTIME_RELAY_PORT: /^[1-9][0-9]{0,4}$/,
  RUNTIME_MODEL_ID: /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/,
};

/**
 * A path in a fresh directory that the runtime host points at something the
 * image prepared, root-owned, for a harness that would otherwise unpack it
 * into its home at every start. Made only when the target exists.
 */
export interface LinkedPath {
  readonly dirKey: string;
  /** A plain relative path inside the directory. */
  readonly path: string;
  /** An absolute path in the image. */
  readonly target: string;
}

export interface HarnessSpawn {
  /** `direct`: the supervisor starts `binary` itself. `hosted`: under the runtime host. */
  readonly kind: "direct" | "hosted";
  /** The one program the supervisor may start for this harness, in the image. */
  readonly binary: string;
  /** Environment keys beyond the base set (`BASE_ENV_KEYS` in the bridge). None ends in TOKEN, KEY, SECRET, or PASSWORD. */
  readonly envKeys: readonly string[];
  /** Keys accepted only with the relay's placeholder as their value, for a harness that refuses to start without one. */
  readonly placeholderKeys: readonly string[];
  /** Keys naming a state directory the runtime host must create new at every start. */
  readonly freshDirKeys: readonly string[];
  /**
   * Keys accepted only with a loopback password as their value (64 lowercase
   * hex digits, `LOOPBACK_PASSWORD_PATTERN` in the bridge), which keeps web
   * pages in the sandbox off the harness's port.
   */
  readonly loopbackPasswordKeys?: readonly string[];
  /** Files written new into those directories before every start. */
  readonly seededFiles?: readonly SeededFile[];
  /** Paths in those directories pointed at what the image prepared. */
  readonly linkedPaths?: readonly LinkedPath[];
  /**
   * Keys the start must carry with exactly these values, so a switch that
   * keeps the harness away from the repository's own settings cannot be
   * turned off by whoever asks for the start.
   */
  readonly fixedEnv?: Readonly<Record<string, string>>;
  /** Flags the harness must never be given, alone or as `flag=value`. */
  readonly refusedArgs?: readonly string[];
}

export interface HarnessDefinition<Id extends string = string> {
  readonly id: Id;
  /** Plain words, never a vendor's mark as a product name. */
  readonly name: string;
  /** The version the image pins; `runtime.ready` reports the one the harness itself said. */
  readonly pinnedVersion: string;
  /**
   * Whether OnCue's sandbox image can install this harness. OpenCode is in the
   * base layer and every other one has a row in `HARNESS_LAYERS`
   * (`services/sandbox-controller/images.py`); `test_images.py` fails when the
   * two disagree. A harness without it is refused whatever the allowlist names.
   */
  readonly inImage: boolean;
  /**
   * Whether the image installs it without the operator naming it in the
   * controller's `ONCUE_SANDBOX_HARNESSES`: true for the open-source harnesses,
   * false for a proprietary one, whose terms the operator who installs it
   * answers for (record 02). The controller reports what its image installs,
   * and the session object refuses a harness it lacks before creating a sandbox.
   */
  readonly installedByDefault: boolean;
  /** Providers the harness can drive through the Model Broker's relay. */
  readonly providers: readonly string[];
  /** The effort levels the harness can send; the broker enforces the run's own on every request. */
  readonly effortLevels: readonly EffortLevel[];
  /** Accepts image content in a prompt. */
  readonly images: boolean;
  /** Can hold one tool call for the user, which a mid-run secret request needs. */
  readonly holdsToolCalls: boolean;
  /** Takes another model on its next prompt; true only where that was observed. */
  readonly liveModelSwitch: boolean;
  /** The built-in subagents OnCue lets the primary agent start, by the harness's own names. */
  readonly subagents: readonly SubagentName[];
  /** Whether the harness holds each subagent start for the user's approval mode. */
  readonly subagentStartsHeld: boolean;
  /**
   * What the harness asks the person about through the approval mode (record
   * 09, "Harnesses"): its actions, only its subagent starts, or nothing,
   * because it runs with its own approvals off.
   */
  readonly permissionAsks: "actions" | "subagent_starts" | "none";
  readonly control: HarnessControl;
  /** The loopback port the harness, or the runtime host in front of it, serves on in the sandbox. */
  readonly port: number;
  readonly spawn: HarnessSpawn;
  /**
   * The variable naming this harness's binary on a developer's machine, which
   * the controller double hands to the bridge; null for OpenCode, whose
   * binary every local stack needs and names its own way.
   */
  readonly localBinaryVariable: string | null;
}
