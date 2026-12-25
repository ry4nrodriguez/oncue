import { RUNTIME_CATALOG } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_ALLOWED_TOOLS,
  CLAUDE_CONNECTION_TOOLS,
  CLAUDE_DISALLOWED_TOOLS,
  CLAUDE_PORT,
  CLAUDE_QUESTION_TOOL,
  CLAUDE_RUNTIME,
  CLAUDE_SECRET_TOOL,
  CLAUDE_SUBAGENT_SUPPORT,
  CLAUDE_TOOLS,
  CLAUDE_VERSION,
  claudeAgentReport,
  claudeArgs,
  plannedClaudeSpawn,
} from "./claude";
import {
  AGENT_UID,
  ALLOWED_CWD,
  CLAUDE_BINARY,
  NODE_BINARY,
  RUNTIME_HOST_PATH,
  reviewRequest,
  spawnRuleFor,
} from "./supervisor-protocol";

const OPTIONS = {
  port: CLAUDE_PORT,
  spawnId: "spawn_1",
  relayPort: 5001,
  toolPort: 5002,
  model: { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" },
  modelSpec: null,
} as const;

/** The value one flag was given, as `--name=value` or as `--name value`. */
function flag(args: readonly string[], name: string): string | undefined {
  const joined = args.find((arg) => arg.startsWith(`${name}=`));
  if (joined !== undefined) {
    return joined.slice(name.length + 1);
  }
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

/** A comma-separated flag's list. */
function list(args: readonly string[], name: string): readonly string[] {
  return (flag(args, name) ?? "").split(",");
}

describe("claudeArgs", () => {
  const args = claudeArgs({ modelId: "claude-sonnet-4-5-20250929", toolPort: 5002 });

  it("speaks stream-json both ways, streams partial messages, and runs the run's model", () => {
    expect(flag(args, "--input-format")).toBe("stream-json");
    expect(flag(args, "--output-format")).toBe("stream-json");
    expect(args).toContain("--verbose");
    expect(args).toContain("--include-partial-messages");
    expect(args).toContain("--model=claude-sonnet-4-5-20250929");
  });

  it("reads no settings file and connects OnCue's tool server alone", () => {
    // One argument, never `--setting-sources` followed by an empty one.
    expect(args).toContain("--setting-sources=");
    expect(args).not.toContain("--setting-sources");
    expect(args).not.toContain("");
    expect(JSON.parse(flag(args, "--mcp-config") ?? "")).toEqual({
      mcpServers: { oncue: { type: "http", url: "http://127.0.0.1:5002/mcp" } },
    });
    expect(args).toContain("--strict-mcp-config");
  });

  it("sends its permission prompts to the bridge, and asks for secret_request alone of OnCue's tools", () => {
    expect(args).toContain("--permission-mode=default");
    expect(args).toContain("--permission-prompt-tool=stdio");
    expect(list(args, "--allowedTools")).toEqual([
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
      "mcp__oncue__policy_propose",
      "mcp__oncue__pull_request_describe",
      "mcp__oncue__git_commit",
      "mcp__oncue__git_push",
      "mcp__oncue__run_checks",
      "mcp__oncue__preview_start",
      "mcp__oncue__branch_rename",
      "mcp__oncue__browser_open",
      "mcp__oncue__browser_act",
      "mcp__oncue__browser_read",
      "mcp__oncue__browser_screenshot",
    ]);
    expect(list(args, "--allowedTools")).toEqual([...CLAUDE_ALLOWED_TOOLS]);
    expect(list(args, "--allowedTools")).not.toContain(CLAUDE_SECRET_TOOL);
  });

  it("offers exactly the built-in tools it names, as one argument the way the Agent SDK passes it", () => {
    expect(args).toContain(
      "--tools=Bash,Read,Edit,Write,NotebookEdit,Glob,Grep,TodoWrite,WebFetch,WebSearch,AskUserQuestion,Agent",
    );
    expect(list(args, "--tools")).toEqual([...CLAUDE_TOOLS]);
    // Every tool allowed without asking is offered, except OnCue's, which
    // `--tools` does not govern.
    for (const tool of CLAUDE_ALLOWED_TOOLS) {
      expect(tool.startsWith("mcp__") || CLAUDE_TOOLS.includes(tool)).toBe(true);
    }
    expect(CLAUDE_TOOLS.filter((tool) => tool.startsWith("mcp__"))).toEqual([]);
  });

  it("offers subagents only through `Agent`, never allowed without OnCue's hook, and no workflow, background task, or way to stop one (record 12)", () => {
    expect(CLAUDE_TOOLS).toContain("Agent");
    // Its start is held by OnCue's PreToolUse hook, so it is never allowed up front.
    expect(CLAUDE_ALLOWED_TOOLS).not.toContain("Agent");
    expect(CLAUDE_DISALLOWED_TOOLS).not.toContain("Agent");
    expect(CLAUDE_DISALLOWED_TOOLS).not.toContain("Task");
    expect(list(args, "--disallowedTools")).toEqual([...CLAUDE_DISALLOWED_TOOLS]);
    for (const tool of [
      "Workflow",
      "SendMessage",
      "TeamCreate",
      "TeamDelete",
      "TaskStop",
      "KillShell",
      "TaskCreate",
      "TaskUpdate",
      "Monitor",
      "CronCreate",
      "ScheduleWakeup",
      "RemoteTrigger",
      "EnterWorktree",
      "PushNotification",
      "Artifact",
      "Skill",
    ]) {
      expect(CLAUDE_DISALLOWED_TOOLS).toContain(tool);
    }
    for (const tool of CLAUDE_DISALLOWED_TOOLS) {
      expect(CLAUDE_TOOLS).not.toContain(tool);
      expect(CLAUDE_ALLOWED_TOOLS).not.toContain(tool);
    }
  });

  it("names no tool Claude Code no longer has", () => {
    for (const tool of ["BashOutput", "MultiEdit", "LS", "SlashCommand", "NotebookRead"]) {
      expect(CLAUDE_TOOLS).not.toContain(tool);
      expect(CLAUDE_ALLOWED_TOOLS).not.toContain(tool);
      expect(CLAUDE_DISALLOWED_TOOLS).not.toContain(tool);
      expect(CLAUDE_RUNTIME.toolCategory(tool)).toBe("other");
    }
  });

  it("leaves the connection tools to can_use_tool, which tells a subagent's call apart", () => {
    expect(CLAUDE_CONNECTION_TOOLS).toEqual([
      "mcp__oncue__connection_tools",
      "mcp__oncue__connection_call",
    ]);
    for (const tool of CLAUDE_CONNECTION_TOOLS) {
      expect(CLAUDE_ALLOWED_TOOLS).not.toContain(tool);
      expect(CLAUDE_DISALLOWED_TOOLS).not.toContain(tool);
    }
  });

  it("offers its question tool, never pre-allowed, so every ask reaches the bridge", () => {
    expect(list(args, "--tools")).toContain(CLAUDE_QUESTION_TOOL);
    expect(list(args, "--disallowedTools")).not.toContain(CLAUDE_QUESTION_TOOL);
    expect(CLAUDE_ALLOWED_TOOLS).not.toContain(CLAUDE_QUESTION_TOOL);
    expect(list(args, "--allowedTools")).not.toContain(CLAUDE_QUESTION_TOOL);
  });
});

describe("plannedClaudeSpawn", () => {
  it("is exactly what the supervisor's claude row allows", () => {
    const plan = plannedClaudeSpawn(OPTIONS);
    expect(plan.argv.slice(0, 6)).toEqual([
      NODE_BINARY,
      RUNTIME_HOST_PATH,
      "--port",
      String(CLAUDE_PORT),
      "--",
      CLAUDE_BINARY,
    ]);
    expect(plan).toMatchObject({ runtime: "claude", cwd: ALLOWED_CWD, uid: AGENT_UID });
    expect(reviewRequest({ op: "start_agent", requestId: "r", ...plan })).toMatchObject({
      kind: "allowed",
    });
  });

  it("gives it exactly this environment", () => {
    const model = "claude-sonnet-4-5-20250929";
    expect(plannedClaudeSpawn(OPTIONS).env).toEqual({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/home/oncue-agent",
      LANG: "C.UTF-8",
      TMPDIR: "/home/oncue-agent/.tmp",
      // Never the sandbox's `/tmp`, which any user may write to.
      CLAUDE_CODE_TMPDIR: "/home/oncue-agent/.tmp",
      XDG_DATA_HOME: "/home/oncue-agent/.local/share",
      XDG_CONFIG_HOME: "/home/oncue-agent/.config",
      XDG_STATE_HOME: "/home/oncue-agent/.local/state",
      XDG_CACHE_HOME: "/home/oncue-agent/.cache",
      CLAUDE_CONFIG_DIR: "/home/oncue-agent/.tmp/claude-spawn_1",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:5001",
      ANTHROPIC_AUTH_TOKEN: "oncue-relay",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_DEFAULT_FABLE_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
      CLAUDE_CODE_EFFORT_LEVEL: "unset",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_UPDATES: "1",
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_ENABLE_TASKS: "0",
      CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_FORK_SUBAGENT: "0",
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    });
  });

  it("resolves every model alias, and any subagent's model, to the run's", () => {
    const env = plannedClaudeSpawn({
      ...OPTIONS,
      model: { provider: "anthropic", modelId: "claude-opus-5-5" },
    }).env;
    const models = Object.entries(env).filter(([key]) => /_MODEL$/.test(key));
    expect(models.map(([key]) => key).sort()).toEqual([
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]);
    expect(new Set(models.map(([, value]) => value))).toEqual(new Set(["claude-opus-5-5"]));
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
    // Deprecated, and no longer needed beside the Haiku alias.
    expect(env).not.toHaveProperty("ANTHROPIC_SMALL_FAST_MODEL");
  });

  it("sets only keys the supervisor's claude row lists, and the row lists none it does not set", () => {
    const rule = spawnRuleFor("claude");
    const keys = Object.keys(plannedClaudeSpawn(OPTIONS).env);
    expect(rule?.placeholderKeys).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect([...(rule?.envKeys ?? []), ...(rule?.placeholderKeys ?? [])].sort()).toEqual(
      [...keys, "TERM"].sort(),
    );
    expect(keys.filter((key) => /(TOKEN|KEY|SECRET|PASSWORD)$/.test(key))).toEqual([
      "ANTHROPIC_AUTH_TOKEN",
    ]);
  });

  it("is refused a real credential in the placeholder's place", () => {
    const plan = plannedClaudeSpawn(OPTIONS);
    expect(
      reviewRequest({
        op: "start_agent",
        requestId: "r",
        ...plan,
        env: { ...plan.env, ANTHROPIC_AUTH_TOKEN: "sk-ant-real" },
      }),
    ).toMatchObject({ kind: "refused", denial: "env_key_not_allowed" });
    expect(
      reviewRequest({
        op: "start_agent",
        requestId: "r",
        ...plan,
        env: { ...plan.env, ANTHROPIC_API_KEY: "oncue-relay" },
      }),
    ).toMatchObject({ kind: "refused", denial: "env_key_not_allowed" });
    // Nor a model, or a setting, the row does not name.
    for (const extra of ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SIMPLE"]) {
      expect(
        reviewRequest({
          op: "start_agent",
          requestId: "r",
          ...plan,
          env: { ...plan.env, [extra]: "x" },
        }),
      ).toMatchObject({ kind: "refused", denial: "env_key_not_allowed" });
    }
  });

  it("takes the dev host's binary, Node, host, home, and working directory", () => {
    const plan = plannedClaudeSpawn({
      ...OPTIONS,
      binary: "/dev/claude",
      hostPaths: { node: "/dev/node", host: "/dev/host.mjs" },
      home: "/dev/home",
      cwd: "/dev/work",
    });
    expect(plan.argv.slice(0, 6)).toEqual([
      "/dev/node",
      "/dev/host.mjs",
      "--port",
      "4098",
      "--",
      "/dev/claude",
    ]);
    expect(plan.env.CLAUDE_CONFIG_DIR).toBe("/dev/home/.tmp/claude-spawn_1");
    expect(plan.cwd).toBe("/dev/work");
  });
});

describe("CLAUDE_RUNTIME", () => {
  it("is the catalog's Claude Code: Anthropic only, the pinned version, images, and a held call", () => {
    expect(CLAUDE_VERSION).toBe(RUNTIME_CATALOG.claude.pinnedVersion);
    expect(CLAUDE_RUNTIME).toMatchObject({
      id: "claude",
      providers: ["anthropic"],
      defaultPort: CLAUDE_PORT,
      profile: {
        control: "stdio-json-rpc",
        toolDelivery: "loopback-mcp",
        steerIsOnePrompt: true,
        holdsToolCalls: "permission_gate",
        images: true,
      },
    });
    expect(CLAUDE_RUNTIME.presentToolName("secret_request")).toBe(CLAUDE_SECRET_TOOL);
    expect(CLAUDE_SECRET_TOOL).toBe("mcp__oncue__secret_request");
  });

  it("starts the catalog's built-in subagents through Agent, and never resumes one", () => {
    expect(CLAUDE_RUNTIME.subagents).toBe(CLAUDE_SUBAGENT_SUPPORT);
    expect(CLAUDE_SUBAGENT_SUPPORT.startTool).toBe("Agent");
    expect(CLAUDE_SUBAGENT_SUPPORT.names).toEqual(["general-purpose", "Explore", "Plan"]);
    expect(
      CLAUDE_SUBAGENT_SUPPORT.describeStart({
        subagent_type: "Explore",
        description: "Look",
        prompt: "Look around.",
      }),
    ).toEqual({ prompt: "Look around.", description: "Look" });
    expect(CLAUDE_SUBAGENT_SUPPORT.describeStart({ prompt: 7 })).toEqual({
      prompt: "",
      description: null,
    });
    expect(CLAUDE_SUBAGENT_SUPPORT.resumedConversation({ resume: "a1" })).toBeNull();
  });
});

describe("claudeAgentReport", () => {
  it("is the report a subagent handed back, without Claude Code's preamble or its indent", () => {
    expect(
      claudeAgentReport(
        "[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n  Found it.\n\n  It is in README.md.\n",
      ),
    ).toBe("Found it.\n\nIt is in README.md.");
  });

  it("is the whole output, trimmed, when Claude Code wrote no preamble", () => {
    expect(claudeAgentReport("  Just the words.\n")).toBe("Just the words.");
  });

  it.each([
    ["Bash", "shell"],
    ["Read", "file_read"],
    ["Edit", "file_write"],
    ["Write", "file_write"],
    ["NotebookEdit", "file_write"],
    ["Glob", "search"],
    ["Grep", "search"],
    ["WebFetch", "web"],
    ["TodoWrite", "other"],
    ["mcp__oncue__git_commit", "other"],
  ])("files %s under %s", (tool, category) => {
    expect(CLAUDE_RUNTIME.toolCategory(tool)).toBe(category);
  });
});
