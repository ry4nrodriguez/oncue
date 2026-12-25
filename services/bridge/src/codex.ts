/**
 * The Codex adapter's pure half: how the supervisor starts Codex's app-server
 * under the runtime host. The configuration is `-c key=value` arguments, so
 * OnCue writes no file for it and the supervisor reviews all of it as argv.
 * It makes Codex:
 *
 * - send every model request to the loopback relay as the Responses API with
 *   no login and no key, so Codex holds no credential;
 * - run commands with no sandbox or approvals of its own: the Modal sandbox
 *   and the Unix-user boundary are the sandbox, and bubblewrap may not start
 *   under gVisor;
 * - start its own subagents within OnCue's limits (record 12), and none of
 *   the desktop features that reach beyond the sandbox;
 * - send no analytics and never check for an update.
 *
 * Codex also loads `config.toml`, `agents/`, and `skills/` from its
 * `CODEX_HOME`, which the agent can write, and `-c` cannot remove an MCP
 * server, role, or skill found there. So every start gets a new `CODEX_HOME`,
 * which the runtime host creates and refuses to reuse, and nothing the agent
 * wrote before is loaded. `$HOME/.agents/skills` and a repository's
 * `.agents/skills` are still read; no 0.164.0 setting stops that.
 *
 * Subagents: `agents.enabled` turns them on, and the model catalog's entry
 * then picks the multi-agent version, whatever a feature flag says. For every
 * catalog model 0.164.0 picks its newer one, whose `spawn_agent` returns at
 * once and which reads no depth limit, so the bridge stops a subagent's own
 * subagents itself (`subagents.ts`). Codex holds the running limit
 * (`agents.max_concurrent_threads_per_session`, which counts subagents, not
 * the primary agent's thread). A subagent takes the model and the effort of
 * the turn that started it, so it sends what the run's token allows; a start
 * that names another model or effort is refused by the Model Broker. No
 * `agents.default_subagent_model` is set: with one, Codex gives the subagent
 * that model's default effort in place of the turn's, which the broker
 * refuses whenever the run's effort is another level. `agents.max_depth` is
 * read only by the older version, which a model outside the catalog gets.
 *
 * Every key and feature name is one the pinned Codex 0.164.0's source
 * accepts, and its macOS build ran with them against a scripted model; no
 * Linux build has run them yet.
 */

import { RUNTIME_CATALOG } from "@oncue/protocol";
import { HARNESS_DEFINITIONS } from "@oncue/protocol/harnesses";
import type { SpawnRequest } from "./agent";
import { classifyOtherAsk } from "./ask-category";
import { harnessContextWindow } from "./model-limits";
import { AGENT_HOME, agentTmpDir, WORKSPACE } from "./opencode";
import {
  browserCategories,
  type RuntimePlan,
  type RuntimeSpawnOptions,
  type SubagentSupport,
  type ToolCategory,
} from "./runtime";
import { standingInstructionsFor } from "./standing-instructions";
import { MAX_RUNNING_SUBAGENTS } from "./subagents";
import { AGENT_UID, CODEX_BINARY, hostedArgvPrefix } from "./supervisor-protocol";

export const CODEX_VERSION = RUNTIME_CATALOG.codex.pinnedVersion;
/**
 * Where the runtime host serves Codex's stdio in the sandbox. Not 4097: the
 * supervisor holds that port on every address for the preview relay, so a
 * host that asked for it could never listen.
 */
export const CODEX_PORT = HARNESS_DEFINITIONS.codex.port;
/** Beside the binary in the image: ripgrep and the helpers Codex looks for on its PATH. */
export const CODEX_PATH_DIR = "/opt/codex/codex-path";
/** The directory each start's own `CODEX_HOME` is made in: the image creates it, the agent's alone. */
export function codexStateRoot(home: string): string {
  return `${home}/.codex`;
}
/** The name the relay's model provider is given inside Codex. */
export const CODEX_PROVIDER_ID = "oncue";

/** Desktop features that reach beyond the sandbox. Each is a 0.164.0 feature key. */
export const CODEX_DISABLED_FEATURES: readonly string[] = [
  "goals",
  "apps",
  "plugins",
  "remote_plugin",
  "browser_use",
  "computer_use",
  "image_generation",
  "realtime_conversation",
  "tool_suggest",
  "hooks",
  "memories",
];

/** A TOML string, quoted, for a `-c` value. */
function toml(value: string): string {
  return JSON.stringify(value);
}

/** The `-c` and `--disable` arguments, as a value a test reads key by key. */
export function codexConfigArgs(options: {
  readonly relayPort: number;
  readonly modelId: string;
  readonly effort: string | null;
  readonly contextWindow: number | null;
}): readonly string[] {
  const config: string[] = [
    `model_provider=${toml(CODEX_PROVIDER_ID)}`,
    `model_providers.${CODEX_PROVIDER_ID}={ name = "OnCue relay", base_url = ${toml(
      `http://127.0.0.1:${options.relayPort}/v1`,
    )}, wire_api = "responses", requires_openai_auth = false }`,
    `model=${toml(options.modelId)}`,
    `approval_policy="never"`,
    "agents.enabled=true",
    `agents.max_concurrent_threads_per_session=${MAX_RUNNING_SUBAGENTS}`,
    "agents.max_depth=1",
    `sandbox_mode="danger-full-access"`,
    "analytics.enabled=false",
    "feedback.enabled=false",
    "check_for_update_on_startup=false",
  ];
  if (options.effort !== null) {
    config.push(`model_reasoning_effort=${toml(options.effort)}`);
  }
  if (options.contextWindow !== null) {
    config.push(`model_context_window=${options.contextWindow}`);
  }
  return [
    ...config.flatMap((entry) => ["-c", entry]),
    ...CODEX_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
  ];
}

/**
 * `node runtime-host.mjs --port N -- codex app-server <config>` as the agent
 * user in `/workspace`, with exactly this environment: no key, no `ONCUE_*`,
 * and a `CODEX_HOME` of this start's own under the agent's home. The
 * supervisor's `codex` row checks the argv's head and every key.
 */
export function plannedCodexSpawn(options: RuntimeSpawnOptions): SpawnRequest {
  const home = options.home ?? AGENT_HOME;
  return {
    runtime: "codex",
    argv: [
      ...hostedArgvPrefix(options.port, options.binary ?? CODEX_BINARY, options.hostPaths),
      "app-server",
      ...codexConfigArgs({
        relayPort: options.relayPort,
        modelId: options.model.modelId,
        // Each turn names the run's effort itself (`turn/start`'s `effort`).
        effort: null,
        // The input limit where there is one: Codex compacts against this number,
        // and the provider refuses input past its cap before the window fills.
        contextWindow: options.modelSpec ? harnessContextWindow(options.modelSpec) : null,
      }),
    ],
    cwd: options.cwd ?? WORKSPACE,
    env: {
      PATH: `${options.pathPrefix ?? CODEX_PATH_DIR}:/usr/local/bin:/usr/bin:/bin`,
      HOME: home,
      LANG: "C.UTF-8",
      TMPDIR: agentTmpDir(home),
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_STATE_HOME: `${home}/.local/state`,
      XDG_CACHE_HOME: `${home}/.cache`,
      CODEX_HOME: `${codexStateRoot(home)}/${options.spawnId}`,
    },
    uid: AGENT_UID,
  };
}

/** Codex's own tool names -> protocol category. Unlisted is `other`. */
/** The prefix the model sees OnCue's tools under in Codex, as in OpenCode, so a tool list reads the same. */
export const CODEX_TOOL_PREFIX = "oncue_";

export const CODEX_TOOL_CATEGORY: Readonly<Record<string, ToolCategory>> = {
  exec_command: "shell",
  write_stdin: "shell",
  apply_patch: "file_write",
  view_image: "file_read",
  web_search: "web",
  ...browserCategories(CODEX_TOOL_PREFIX),
};

/** The call the client reports for each subagent Codex starts, which settles when that subagent's turn ends (`codex-client.ts`). */
export const CODEX_SPAWN_TOOL = "spawn_agent";

function inputText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Codex starts its subagents without asking, and app-server reports a start
 * by its task name alone, never the task's text.
 */
export const CODEX_SUBAGENT_SUPPORT: SubagentSupport = {
  startTool: CODEX_SPAWN_TOOL,
  names: RUNTIME_CATALOG.codex.subagents,
  describeStart: (input) => ({
    prompt: inputText(input.message) ?? "",
    description: inputText(input.task_name),
  }),
  resumedConversation: () => null,
  report: (output) => output.trim(),
  holdsStart: false,
};

/**
 * OnCue's standing instructions as Codex is given them: `developerInstructions`
 * on `thread/start`. Not confirmed against the pinned 0.164.0, so the reducer
 * also puts them in front of each thread's first prompt.
 */
export const CODEX_STANDING_INSTRUCTIONS = standingInstructionsFor(
  (oncueName) => `${CODEX_TOOL_PREFIX}${oncueName}`,
);

export const CODEX_RUNTIME: RuntimePlan = {
  id: "codex",
  standingInstructions: CODEX_STANDING_INSTRUCTIONS,
  systemInstructionsConfirmed: false,
  pinnedVersion: CODEX_VERSION,
  providers: RUNTIME_CATALOG.codex.providers,
  defaultPort: CODEX_PORT,
  profile: {
    control: "stdio-json-rpc",
    toolDelivery: "rpc-dynamic",
    // `turn/steer` adds a message to the active turn.
    steerIsOnePrompt: true,
    // The bridge answers a dynamic tool call when it is ready, so it holds one itself.
    holdsToolCalls: "permission_gate",
    // `localImage` input.
    images: true,
    // Never run against another model than the one it started on.
    modelSwitch: "none",
  },
  planSpawn: plannedCodexSpawn,
  toolCategory: (tool) => CODEX_TOOL_CATEGORY[tool] ?? "other",
  presentToolName: (oncueName) => `${CODEX_TOOL_PREFIX}${oncueName}`,
  classifyAsk: classifyOtherAsk,
  rejectSettlesOtherAsks: false,
  subagents: CODEX_SUBAGENT_SUPPORT,
};
