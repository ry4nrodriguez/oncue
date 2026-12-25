/**
 * The harnesses the bridge has runtime adapters for: the coding-agent programs
 * that run the model loop. Shared by the bridge, the session object, and the
 * browser so they agree on which harnesses exist and what each can drive.
 * Having an adapter is not offering it: a harness runs only when `inImage` says
 * the sandbox image can install it and `ONCUE_RUNTIME_ALLOWLIST` names it
 * (OpenCode alone when unset), both checked in `apps/web/worker/runtime/resolve.ts`,
 * and the operator's image installs it (`installedByDefault`, or named in the
 * controller's `ONCUE_SANDBOX_HARNESSES`), checked before a sandbox is created.
 */

import type { SubagentName } from "./families/agents";
import { HARNESS_DEFINITIONS, HARNESS_IDS, type HarnessDefinition } from "./harnesses";
import type { EffortLevel } from "./schema";

/** Every harness with a definition (`./harnesses`), in the catalog's order. */
export const RUNTIME_IDS = HARNESS_IDS;
export type RuntimeId = (typeof RUNTIME_IDS)[number];

/** What a stored run that names no runtime reads as. */
export const DEFAULT_RUNTIME_ID: RuntimeId = "opencode";

export interface RuntimeDescriptor {
  readonly id: RuntimeId;
  /** Plain words, never a vendor's mark as a product name. */
  readonly name: string;
  /** The version the image pins; `runtime.ready` reports the one the harness itself said. */
  readonly pinnedVersion: string;
  /**
   * Whether OnCue's sandbox image can install this harness's binary. OpenCode
   * is in the image's base layer and every other one has a row in
   * `HARNESS_LAYERS` (`services/sandbox-controller/images.py`);
   * `test_images.py` fails when the two disagree. A harness without it is
   * refused whatever the allowlist names, because its spawn could only fail.
   */
  readonly inImage: boolean;
  /**
   * Whether the image installs it unless the operator's controller setting
   * leaves it out: the open-source harnesses. A proprietary one is installed
   * only when the operator names it in `ONCUE_SANDBOX_HARNESSES` (record 02).
   */
  readonly installedByDefault: boolean;
  /** Providers the harness can drive through the Model Broker's relay. */
  readonly providers: readonly string[];
  /** The effort levels the harness can send; the broker enforces the run's own on every request. */
  readonly effortLevels: readonly EffortLevel[];
  /** Accepts image content in a prompt. The composer hides attachments when false. */
  readonly images: boolean;
  /** Can hold one tool call for the user, which a mid-run secret request needs. */
  readonly holdsToolCalls: boolean;
  /**
   * Whether a running harness takes another model on its next prompt, so a
   * session can change model without a new sandbox (record 15). True only
   * where that was observed; false sends the change to a new generation.
   */
  readonly liveModelSwitch: boolean;
  /**
   * The built-in subagents the primary agent may start in this harness, by its
   * own names (record 12). Empty where OnCue starts none: the harness has no
   * subagents, or the bridge cannot yet hold, show, and bound them.
   */
  readonly subagents: readonly SubagentName[];
  /**
   * Whether the harness holds each subagent start for the user's approval
   * mode. Codex starts its own without asking, so its starts are admitted
   * without a card and bounded after the fact (record 12).
   */
  readonly subagentStartsHeld: boolean;
  /**
   * What the harness asks the person about through the approval mode (record
   * 09, "Harnesses"): its actions, only its subagent starts, or nothing,
   * because it runs with its own approvals off. Clients say so where the mode
   * is chosen, so a choice is never shown as doing what it cannot.
   */
  readonly permissionAsks: "actions" | "subagent_starts" | "none";
}

/** The catalog half of a definition: what the Worker and both apps read. */
function descriptorOf<Id extends RuntimeId>(
  definition: HarnessDefinition<Id>,
): RuntimeDescriptor & {
  readonly id: Id;
} {
  return {
    id: definition.id,
    name: definition.name,
    pinnedVersion: definition.pinnedVersion,
    inImage: definition.inImage,
    installedByDefault: definition.installedByDefault,
    providers: definition.providers,
    effortLevels: definition.effortLevels,
    images: definition.images,
    holdsToolCalls: definition.holdsToolCalls,
    liveModelSwitch: definition.liveModelSwitch,
    subagents: definition.subagents,
    subagentStartsHeld: definition.subagentStartsHeld,
    permissionAsks: definition.permissionAsks,
  };
}

export const RUNTIME_CATALOG: {
  readonly [Id in RuntimeId]: RuntimeDescriptor & { readonly id: Id };
} = {
  opencode: descriptorOf(HARNESS_DEFINITIONS.opencode),
  codex: descriptorOf(HARNESS_DEFINITIONS.codex),
  pi: descriptorOf(HARNESS_DEFINITIONS.pi),
  claude: descriptorOf(HARNESS_DEFINITIONS.claude),
  antigravity: descriptorOf(HARNESS_DEFINITIONS.antigravity),
};

/**
 * A bridge capability, named on `runtime.connected`: the bridge starts a
 * harness configured for every model its model grant lists, and refuses a
 * grant for a model the running harness was not configured for. The session
 * object changes model in a live sandbox only for a bridge that says so and a
 * harness with `liveModelSwitch` (record 15).
 */
export const MODEL_SWITCH_CAPABILITY = "model_switch";

/**
 * A bridge capability, named on `runtime.connected`: the bridge reads the
 * effort level `minimal` and configures its harnesses for Google, xAI and
 * Meta. An older bridge refuses a whole model grant that names a level it
 * does not know, so the session object sends it only Anthropic's and
 * OpenAI's rows without `minimal`.
 */
export const FIVE_PROVIDERS_CAPABILITY = "five_providers";

export function isRuntimeId(value: unknown): value is RuntimeId {
  return typeof value === "string" && (RUNTIME_IDS as readonly string[]).includes(value);
}

export function runtimeDescriptor(id: RuntimeId): RuntimeDescriptor {
  return RUNTIME_CATALOG[id];
}

/** The controller setting that names the proprietary harnesses its image installs. */
export const SANDBOX_HARNESSES_SETTING = "ONCUE_SANDBOX_HARNESSES";

/**
 * Why a session cannot run a harness the deployment allows but its sandbox
 * image does not install, and what the operator changes to install it.
 */
export function harnessNotInstalledMessage(id: RuntimeId): string {
  const { name } = RUNTIME_CATALOG[id];
  return `${name} is allowed on this OnCue but is not installed in its sandbox image, so this session cannot run it. The operator installs it by adding \`${id}\` to the sandbox controller's ${SANDBOX_HARNESSES_SETTING} and deploying the controller again.`;
}
