/**
 * The pure half of a harness driven over the Agent Client Protocol: a
 * `RuntimePlan` built from the harness's definition and the few facts the
 * protocol leaves to each agent (its arguments and switches, the names the
 * model sees OnCue's tools under, and which session settings carry the model
 * and the effort). Built against ACP protocol version 1, schema 1.22.0.
 *
 * Every ACP harness runs under the runtime host, as the agent user, in the
 * work tree, with an environment named here in full: no credential, no
 * `ONCUE_*`, and only what its definition's spawn rule allows.
 */

import type { EffortLevel } from "@oncue/protocol";
import type { HarnessDefinition } from "@oncue/protocol/harnesses";
import type { SpawnRequest } from "../agent";
import { AGENT_HOME, agentTmpDir, WORKSPACE } from "../opencode";
import type {
  RuntimeId,
  RuntimeModel,
  RuntimePlan,
  RuntimeSpawnOptions,
  ToolCategory,
} from "../runtime";
import { standingInstructionsFor } from "../standing-instructions";
import { AGENT_UID, hostedArgvPrefix } from "../supervisor-protocol";
import { classifyAcpAsk, kindCategory } from "./asks";

/** The ACP protocol version the adapter speaks (`initialize`'s `protocolVersion`). */
export const ACP_PROTOCOL_VERSION = 1;

/**
 * A session setting (`SessionConfigOption`) the adapter writes before each
 * prompt, found by its id or, where the agent's id is not known, its category.
 */
export interface AcpSetting<Value> {
  readonly configId?: string;
  readonly category: "model" | "thought_level";
  /** The agent's value for OnCue's; null leaves the setting as it is. */
  value(value: Value): string | null;
}

/**
 * What OnCue asks of the user through the agent's own requests: elicitation
 * forms where the agent sends them, nothing otherwise, and the agent then
 * asks in plain text.
 */
export interface AcpQuestions {
  readonly elicitation: boolean;
  /**
   * The agent's own question requests, which OnCue cannot show. Each is
   * refused with a note telling the agent to ask in its reply instead.
   */
  readonly declined?: readonly string[];
}

/** One ACP harness: its definition and what the protocol leaves to it. */
export interface AcpHarness {
  readonly definition: HarnessDefinition<RuntimeId> & { readonly control: "acp" };
  /** The arguments after the binary that start its ACP mode. */
  args(options: RuntimeSpawnOptions): readonly string[];
  /**
   * Its own switches, base address, and placeholder key, beyond the base
   * environment. Every key must be in its definition's `envKeys` or
   * `placeholderKeys`, or the supervisor refuses the start.
   */
  env(options: RuntimeSpawnOptions & { readonly home: string }): Readonly<Record<string, string>>;
  /** The name the model sees one of OnCue's MCP tools under. */
  presentToolName(oncueName: string): string;
  /** Its own tool names' categories; a name it does not list falls back to ACP's tool kinds. */
  readonly toolCategories?: Readonly<Record<string, ToolCategory>>;
  readonly model?: AcpSetting<RuntimeModel>;
  readonly effort?: AcpSetting<EffortLevel>;
  readonly questions: AcpQuestions;
  /**
   * Whether refusing a held call ends the agent's turn instead of handing the
   * refusal to the model. The client then sends a short follow-up prompt with
   * the refusal, a bounded number of times per turn.
   */
  readonly rejectEndsTurn: boolean;
  /**
   * The `_meta` key on `session/new` and on a resume or load that the agent
   * reads rules from, where its pinned version was seen to give them to the
   * model. OnCue's standing instructions go there, and are then not also put
   * in front of the first prompt.
   */
  readonly instructionsMeta?: string;
  /**
   * The session mode every session is held to, for an agent whose other modes
   * act without asking. A session that cannot be put in it is refused, and a
   * turn whose session leaves it is stopped.
   */
  readonly sessionMode?: string;
  /** Work-tree paths whose presence refuses the harness (`RuntimePlan.refusedRepositoryPaths`). */
  readonly refusedPaths?: readonly string[];
}

/** The base environment every hosted harness starts with, as Pi's and Claude Code's do. */
export function acpBaseEnv(home: string): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TMPDIR: agentTmpDir(home),
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_STATE_HOME: `${home}/.local/state`,
    XDG_CACHE_HOME: `${home}/.cache`,
  };
}

export function plannedAcpSpawn(harness: AcpHarness, options: RuntimeSpawnOptions): SpawnRequest {
  const home = options.home ?? AGENT_HOME;
  const { definition } = harness;
  return {
    runtime: definition.id,
    argv: [
      ...hostedArgvPrefix(
        options.port,
        options.binary ?? definition.spawn.binary,
        options.hostPaths,
      ),
      ...harness.args(options),
    ],
    cwd: options.cwd ?? WORKSPACE,
    env: { ...acpBaseEnv(home), ...harness.env({ ...options, home }) },
    uid: AGENT_UID,
  };
}

export function acpToolCategory(harness: AcpHarness, tool: string): ToolCategory {
  const own = harness.toolCategories;
  return own !== undefined && Object.hasOwn(own, tool)
    ? (own[tool] as ToolCategory)
    : kindCategory(tool);
}

export function acpRuntimePlan(harness: AcpHarness): RuntimePlan {
  const { definition } = harness;
  return {
    id: definition.id,
    pinnedVersion: definition.pinnedVersion,
    providers: definition.providers,
    defaultPort: definition.port,
    // The protocol's own system prompt, where the agent offers one, was not
    // seen applied by a pinned harness, so unless the harness has a channel
    // that was, the reducer also puts OnCue's instructions in front of each
    // conversation's first prompt.
    standingInstructions: standingInstructionsFor(harness.presentToolName),
    systemInstructionsConfirmed: harness.instructionsMeta !== undefined,
    profile: {
      control: "stdio-json-rpc",
      toolDelivery: "loopback-mcp",
      // ACP defines no steering: a prompt into a busy turn waits for it to end.
      steerIsOnePrompt: false,
      holdsToolCalls: definition.holdsToolCalls ? "permission_gate" : "none",
      images: definition.images,
      modelSwitch: definition.liveModelSwitch ? "per_prompt" : "none",
    },
    planSpawn: (options) => plannedAcpSpawn(harness, options),
    toolCategory: (tool) => acpToolCategory(harness, tool),
    presentToolName: harness.presentToolName,
    classifyAsk: classifyAcpAsk,
    // ACP answers each permission request on its own.
    rejectSettlesOtherAsks: false,
    // No ACP harness's subagents were seen held for the user, so each child
    // conversation one starts is stopped (`subagents.ts`).
    subagents: null,
    ...(harness.refusedPaths === undefined ? {} : { refusedRepositoryPaths: harness.refusedPaths }),
  };
}

/** The first of `paths` the work tree carries, or null. */
export function refusedPathIn(
  paths: readonly string[] | undefined,
  exists: (path: string) => boolean,
): string | null {
  for (const path of paths ?? []) {
    if (exists(path)) {
      return path;
    }
  }
  return null;
}

/** What the user reads when a repository refuses a harness. */
export function refusedPathMessage(harness: string, path: string): string {
  return `${harness} will not run on this repository: it carries ${path}, which ${harness} would run without asking. Remove it, or pick another harness.`;
}
