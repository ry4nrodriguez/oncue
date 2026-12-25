import type { HarnessDefinition } from "./definition";
import { HOSTED_HARNESS_PORT } from "./ports";

export const CLAUDE_HARNESS = {
  id: "claude",
  name: "Claude Code",
  // The Claude Code that Agent SDK 0.3.310 carries.
  pinnedVersion: "2.1.310",
  inImage: true,
  installedByDefault: false,
  // Anthropic's Messages API only.
  providers: ["anthropic"],
  // Claude Code's own levels. It is started sending none, and the Model
  // Broker writes the run's into every request.
  effortLevels: ["low", "medium", "high", "xhigh", "max"],
  // Image blocks in a user message.
  images: true,
  // Its permission prompts come to the bridge (`can_use_tool`), which answers when ready.
  holdsToolCalls: true,
  liveModelSwitch: false,
  // Its built-in agents, started through `Agent` and held by a PreToolUse hook.
  subagents: ["general-purpose", "Explore", "Plan"],
  subagentStartsHeld: true,
  // Its file tools never ask, so only the hook on a subagent start reaches a card.
  permissionAsks: "subagent_starts",
  control: "native",
  port: HOSTED_HARNESS_PORT,
  spawn: {
    // Claude Code's stream-json mode talks JSON lines over stdio, under the
    // runtime host. Its keys: its state and temporary directories, the relay as
    // API origin, the entry point the Agent SDK names, the run's model for every
    // alias and any subagent, and switches that keep it to one session
    // (`claude.ts`'s `CLAUDE_LOCKDOWN_ENV`). It refuses to start without a
    // credential, so `ANTHROPIC_AUTH_TOKEN` is a placeholder key, accepted only
    // as `oncue-relay`, which the relay drops.
    kind: "hosted",
    // Root-owned (`CLAUDE_BIN_PATH` in `images.py`).
    binary: "/opt/claude/bin/claude",
    envKeys: [
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_TMPDIR",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_ENTRYPOINT",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
      "CLAUDE_CODE_EFFORT_LEVEL",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      "DISABLE_UPDATES",
      "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
      "ENABLE_TOOL_SEARCH",
      "CLAUDE_CODE_ENABLE_TASKS",
      "CLAUDE_CODE_DISABLE_WORKFLOWS",
      "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
      "CLAUDE_CODE_FORK_SUBAGENT",
      "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH",
    ],
    placeholderKeys: ["ANTHROPIC_AUTH_TOKEN"],
    freshDirKeys: ["CLAUDE_CONFIG_DIR"],
  },
  localBinaryVariable: "ONCUE_DEV_CLAUDE_BIN",
} as const satisfies HarnessDefinition<"claude">;
