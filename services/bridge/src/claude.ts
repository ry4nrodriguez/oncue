/**
 * The Claude Code adapter's pure half: how the supervisor starts Claude Code
 * in stream-json mode under the runtime host, as the agent user. The bridge
 * speaks the stream-json protocol directly rather than depending on the Agent
 * SDK. The flags and environment make Claude Code:
 *
 * - send every model request to the loopback relay with the relay's
 *   placeholder as its token, so it holds no credential; resolve every model
 *   alias and any subagent's model to the run's, since the broker's token
 *   allows no other; and name no effort (`CLAUDE_CODE_EFFORT_LEVEL=unset`) so
 *   the broker writes the run's;
 * - read no settings, hooks, or memory files (`--setting-sources=`, no auto
 *   memory) and connect no MCP server but OnCue's (`--strict-mcp-config`);
 * - offer only the built-in tools `--tools` names, so it starts no subagent,
 *   workflow, background task, or schedule; ask the user only through
 *   `AskUserQuestion`, which reaches the bridge as a permission prompt and
 *   becomes the question card; and send every other permission prompt the
 *   allow list does not cover to the bridge;
 * - send no non-essential traffic, register no plugin marketplace, and never
 *   update itself.
 *
 * Built from the Agent SDK 0.3.310 type declarations and Claude Code's
 * documented settings, and checked against a local run with a scripted model
 * (`scripts/record-claude-session.ts`), not in a sandbox.
 */

import { BROWSER_TOOL_NAMES, RUNTIME_CATALOG } from "@oncue/protocol";
import { HARNESS_DEFINITIONS } from "@oncue/protocol/harnesses";
import type { SpawnRequest } from "./agent";
import { CLAUDE_AGENT_TOOL, classifyClaudeAsk } from "./ask-category";
import { CONNECTION_CALL_TOOL, CONNECTION_TOOLS_TOOL } from "./connection-tools";
import { AGENT_HOME, agentTmpDir, RELAY_PLACEHOLDER_API_KEY, WORKSPACE } from "./opencode";
import { PREVIEW_TOOL_NAME } from "./preview-tool";
import type { RuntimePlan, RuntimeSpawnOptions, SubagentSupport, ToolCategory } from "./runtime";
import { SECRET_TOOL_NAME } from "./secrets";
import { standingInstructionsFor } from "./standing-instructions";
import { AGENT_UID, CLAUDE_BINARY, hostedArgvPrefix } from "./supervisor-protocol";
import {
  BRANCH_RENAME_TOOL_NAME,
  CHECKS_TOOL_NAME,
  COMMIT_TOOL_NAME,
  DESCRIBE_TOOL_NAME,
  POLICY_TOOL_NAME,
  PUSH_TOOL_NAME,
  TOOL_SERVER_NAME,
  TOOL_SERVER_PATH,
} from "./tool-server";

export const CLAUDE_VERSION = RUNTIME_CATALOG.claude.pinnedVersion;
/** Where the runtime host serves Claude Code's stdio in the sandbox. */
export const CLAUDE_PORT = HARNESS_DEFINITIONS.claude.port;

/** The name the model sees one of OnCue's tools under: Claude Code's `mcp__<server>__<tool>`. */
export function claudeToolName(oncueName: string): string {
  return `mcp__${TOOL_SERVER_NAME}__${oncueName}`;
}

/**
 * Claude Code's question tool. It is offered but never pre-allowed, so every
 * call reaches the bridge as `can_use_tool` and waits for the user's card.
 */
export const CLAUDE_QUESTION_TOOL = "AskUserQuestion";

/** Claude Code's own coding tools that run without asking. */
const CLAUDE_CODING_TOOLS: readonly string[] = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
];

/**
 * Every built-in tool the model is offered (`--tools`): an allowlist, so a
 * tool a later Claude Code adds stays off until it is named here. MCP tools
 * are not built-in and `--tools` does not govern them; `--strict-mcp-config`
 * limits those to OnCue's server. `Agent` starts a built-in subagent, held
 * for the user by OnCue's PreToolUse hook (`CLAUDE_AGENT_HOOK_ID`).
 */
export const CLAUDE_TOOLS: readonly string[] = [
  ...CLAUDE_CODING_TOOLS,
  CLAUDE_QUESTION_TOOL,
  CLAUDE_AGENT_TOOL,
];

/**
 * Tools that run without asking: the coding tools and all of OnCue's but one.
 * `secret_request` is left out on purpose, so calling it asks, and the bridge
 * holds the ask for the user.
 */
export const CLAUDE_ALLOWED_TOOLS: readonly string[] = [
  ...CLAUDE_CODING_TOOLS,
  claudeToolName(POLICY_TOOL_NAME),
  claudeToolName(DESCRIBE_TOOL_NAME),
  claudeToolName(COMMIT_TOOL_NAME),
  claudeToolName(PUSH_TOOL_NAME),
  claudeToolName(CHECKS_TOOL_NAME),
  claudeToolName(PREVIEW_TOOL_NAME),
  claudeToolName(BRANCH_RENAME_TOOL_NAME),
  // Allowed by name whether or not this sandbox lists them: an unlisted tool is never called.
  ...BROWSER_TOOL_NAMES.map(claudeToolName),
];

/**
 * The outside connections' tools, left out of `CLAUDE_ALLOWED_TOOLS` so each
 * call reaches `can_use_tool`, which names a subagent's: the main agent's is
 * let through at once, and a subagent's is denied, since subagents get no
 * connections.
 */
export const CLAUDE_CONNECTION_TOOLS: readonly string[] = [
  claudeToolName(CONNECTION_TOOLS_TOOL),
  claudeToolName(CONNECTION_CALL_TOOL),
];

/**
 * Denied as well, in case `--tools` ever lets one through: anything else that
 * starts or messages other agents (record 12's one primary agent and its
 * bounded subagents), background tasks and stopping them, scheduling, leaving
 * the work tree, sending anything outside the session, plan mode, and skills.
 * `KillShell` is the old name of `TaskStop`.
 */
export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = [
  "Workflow",
  "SendMessage",
  "ListAgents",
  "TeamCreate",
  "TeamDelete",
  "TaskStop",
  "KillShell",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "Monitor",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  "EnterWorktree",
  "ExitWorktree",
  "PushNotification",
  "Artifact",
  "SendUserFile",
  "SendFeedback",
  "ShareOnboardingGuide",
  "EnterPlanMode",
  "ExitPlanMode",
  "Skill",
];

/** Claude Code's configuration directory for one start, inside the agent's own temporary directory. */
export function claudeStateDir(home: string, spawnId: string): string {
  return `${agentTmpDir(home)}/claude-${spawnId}`;
}

/** The flags after `claude`. A test reads them flag by flag. */
export function claudeArgs(options: {
  readonly modelId: string;
  readonly toolPort: number;
}): readonly string[] {
  const mcp = {
    mcpServers: {
      [TOOL_SERVER_NAME]: {
        type: "http",
        url: `http://127.0.0.1:${options.toolPort}${TOOL_SERVER_PATH}`,
      },
    },
  };
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    `--model=${options.modelId}`,
    "--permission-mode=default",
    "--permission-prompt-tool=stdio",
    // An empty list as one argument, the way the Agent SDK passes it, so
    // reading no settings never depends on how an empty argument is parsed.
    "--setting-sources=",
    "--mcp-config",
    JSON.stringify(mcp),
    "--strict-mcp-config",
    `--tools=${CLAUDE_TOOLS.join(",")}`,
    `--allowedTools=${CLAUDE_ALLOWED_TOOLS.join(",")}`,
    `--disallowedTools=${CLAUDE_DISALLOWED_TOOLS.join(",")}`,
  ];
}

/**
 * `node runtime-host.mjs --port N -- claude <flags>` as the agent user in
 * `/workspace`, with exactly this environment: the relay's placeholder as the
 * one credential-shaped key, no `ONCUE_*`, and Claude Code's state under the
 * agent's own home. The supervisor's `claude` row checks the argv's head,
 * every key, and the placeholder's value.
 */
export function plannedClaudeSpawn(options: RuntimeSpawnOptions): SpawnRequest {
  const home = options.home ?? AGENT_HOME;
  return {
    runtime: "claude",
    argv: [
      ...hostedArgvPrefix(options.port, options.binary ?? CLAUDE_BINARY, options.hostPaths),
      ...claudeArgs({ modelId: options.model.modelId, toolPort: options.toolPort }),
    ],
    cwd: options.cwd ?? WORKSPACE,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      LANG: "C.UTF-8",
      TMPDIR: agentTmpDir(home),
      // Its own per-user temporary directory, where a subagent's output is
      // written, is `/tmp`'s unless this says otherwise, whatever `TMPDIR` is.
      CLAUDE_CODE_TMPDIR: agentTmpDir(home),
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_STATE_HOME: `${home}/.local/state`,
      XDG_CACHE_HOME: `${home}/.cache`,
      // Its settings, agents, plugins, and session files: new at every start,
      // made by the runtime host, so nothing an earlier start wrote is read.
      CLAUDE_CONFIG_DIR: claudeStateDir(home, options.spawnId),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${options.relayPort}`,
      ANTHROPIC_AUTH_TOKEN: RELAY_PLACEHOLDER_API_KEY,
      // What the Agent SDK sets, since the bridge speaks its control protocol.
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      ...claudeModelEnv(options.model.modelId),
      ...CLAUDE_LOCKDOWN_ENV,
    },
    uid: AGENT_UID,
  };
}

/**
 * Every model name Claude Code can resolve on its own, set to the run's model:
 * the four aliases (the Haiku one also names its background model) and the
 * model for any subagent, forced so an agent definition cannot pick another.
 * The broker's token allows the run's model alone.
 */
export function claudeModelEnv(modelId: string): Readonly<Record<string, string>> {
  return {
    ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
    ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
    ANTHROPIC_DEFAULT_FABLE_MODEL: modelId,
    CLAUDE_CODE_SUBAGENT_MODEL: modelId,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
  };
}

/** Switches that keep Claude Code to the one session OnCue started. */
export const CLAUDE_LOCKDOWN_ENV: Readonly<Record<string, string>> = {
  // `unset` makes Claude Code send no effort parameter at all (the Agent SDK's
  // declarations name it), so the broker writes the run's; a level of its own
  // that differed from the run's would be refused.
  CLAUDE_CODE_EFFORT_LEVEL: "unset",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  // Blocks manual updates as well as automatic ones.
  DISABLE_UPDATES: "1",
  // Not covered by the non-essential traffic switch.
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  // Behind a custom base URL, Claude Code 2.1.304 and later defer MCP tools
  // behind a search tool `--tools` does not offer; OnCue's five load upfront.
  ENABLE_TOOL_SEARCH: "false",
  // `TodoWrite`, which becomes the plan, rather than the task-tracking tools.
  CLAUDE_CODE_ENABLE_TASKS: "0",
  // Subagents run in the foreground, so `Agent` settles when one ends, never
  // fork the conversation, and cannot start more; no workflow or background work.
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_FORK_SUBAGENT: "0",
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
};

/** The PreToolUse hook callback OnCue registers on `Agent`, which holds each start for the user. */
export const CLAUDE_AGENT_HOOK_ID = "oncue-agent-start";

/** What precedes a subagent's report in the result its `Agent` call settles with. */
const HAND_BACK_LEAD = "The report follows:\n";

/**
 * A subagent's report, from its `Agent` call's result: the text after Claude
 * Code's hand-back preamble, unindented, or the whole result when it has none.
 */
export function claudeAgentReport(output: string): string {
  const at = output.indexOf(HAND_BACK_LEAD);
  if (at === -1) {
    return output.trim();
  }
  return output
    .slice(at + HAND_BACK_LEAD.length)
    .split("\n")
    .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
    .join("\n")
    .trim();
}

function inputText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Claude Code's `Agent` starts one of its built-in subagents. OnCue's hook holds
 * the start as a permission under the subagent's type; `system/task_started`
 * names the child, whose lines carry its `agent_id`. Nothing resumes an
 * earlier subagent.
 */
export const CLAUDE_SUBAGENT_SUPPORT: SubagentSupport = {
  startTool: CLAUDE_AGENT_TOOL,
  names: RUNTIME_CATALOG.claude.subagents,
  describeStart: (input) => ({
    prompt: inputText(input.prompt) ?? "",
    description: inputText(input.description),
  }),
  resumedConversation: () => null,
  report: claudeAgentReport,
  holdsStart: true,
};

/** Claude Code's own tool names -> protocol category. Unlisted is `other`. */
export const CLAUDE_TOOL_CATEGORY: Readonly<Record<string, ToolCategory>> = {
  Bash: "shell",
  Read: "file_read",
  Edit: "file_write",
  Write: "file_write",
  NotebookEdit: "file_write",
  Glob: "search",
  Grep: "search",
  WebFetch: "web",
  WebSearch: "web",
  ...Object.fromEntries(
    BROWSER_TOOL_NAMES.map((name) => [claudeToolName(name), "browser" as const]),
  ),
};

/**
 * OnCue's standing instructions as Claude Code is given them: `initialize`'s
 * `appendSystemPrompt`, which the pinned 2.1.310 binary's control handler
 * copies into the session's appended system prompt.
 */
export const CLAUDE_STANDING_INSTRUCTIONS = standingInstructionsFor(claudeToolName);

export const CLAUDE_RUNTIME: RuntimePlan = {
  id: "claude",
  standingInstructions: CLAUDE_STANDING_INSTRUCTIONS,
  systemInstructionsConfirmed: true,
  pinnedVersion: CLAUDE_VERSION,
  providers: RUNTIME_CATALOG.claude.providers,
  defaultPort: CLAUDE_PORT,
  profile: {
    control: "stdio-json-rpc",
    toolDelivery: "loopback-mcp",
    // A user message sent while a turn runs is queued by Claude Code itself.
    steerIsOnePrompt: true,
    // `can_use_tool` waits for the bridge's answer.
    holdsToolCalls: "permission_gate",
    // Image blocks in a user message.
    images: true,
    // Never run against another model than the one it started on.
    modelSwitch: "none",
  },
  planSpawn: plannedClaudeSpawn,
  toolCategory: (tool) => CLAUDE_TOOL_CATEGORY[tool] ?? "other",
  presentToolName: claudeToolName,
  classifyAsk: classifyClaudeAsk,
  rejectSettlesOtherAsks: false,
  subagents: CLAUDE_SUBAGENT_SUPPORT,
};

/** The permission key the reducer holds for the user: OnCue's secret tool under Claude Code's name. */
export const CLAUDE_SECRET_TOOL = claudeToolName(SECRET_TOOL_NAME);
