import { RUNTIME_CATALOG } from "@oncue/protocol";
import {
  ANTIGRAVITY_HARNESS,
  ANTIGRAVITY_REFUSED_PATHS,
  ANTIGRAVITY_SETTINGS,
  ANTIGRAVITY_SETTINGS_PATH,
} from "@oncue/protocol/harnesses";
import { describe, expect, it } from "vitest";
import { RUNTIMES } from "../runtimes";
import {
  AGENT_UID,
  NODE_BINARY,
  RUNTIME_HOST_PATH,
  RUNTIME_SPAWN_RULES,
  reviewRequest,
} from "../supervisor-protocol";
import { ANTIGRAVITY_ACP, ANTIGRAVITY_THINKING, antigravityHome } from "./antigravity";
import { ACP_HARNESSES } from "./harnesses";
import { acpBaseEnv, plannedAcpSpawn } from "./plan";

const SPAWN_OPTIONS = {
  port: 4098,
  spawnId: "spawn_7",
  relayPort: 4300,
  toolPort: 4301,
  model: { provider: "google", modelId: "gemini-test" },
  modelSpec: null,
} as const;

const FRESH = "/home/oncue-agent/.tmp/agy-home-spawn_7";

describe("Antigravity's definition", () => {
  it("can be installed in the image, when the operator names it", () => {
    expect(RUNTIME_CATALOG.antigravity).toMatchObject({
      name: "Antigravity",
      pinnedVersion: "1.5.23",
      inImage: true,
      installedByDefault: false,
      providers: ["google"],
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      subagents: [],
    });
    expect(ACP_HARNESSES.antigravity).toBe(ANTIGRAVITY_ACP);
    expect(RUNTIMES.antigravity.id).toBe("antigravity");
  });

  it("gives the supervisor a hosted rule for agy with its own keys and one placeholder", () => {
    expect(RUNTIME_SPAWN_RULES.antigravity).toEqual({
      kind: "hosted",
      binary: "/opt/antigravity/bin/agy",
      envKeys: [
        "PATH",
        "HOME",
        "LANG",
        "TERM",
        "TMPDIR",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "GOOGLE_GEMINI_BASE_URL",
        "AGY_CLI_DISABLE_AUTO_UPDATE",
        "RUNTIME_FRESH_HOME",
      ],
      placeholderKeys: ["GEMINI_API_KEY"],
      // So the runtime host writes its settings, and no other harness's.
      fixedEnv: { RUNTIME_HARNESS: "antigravity" },
    });
  });

  it("writes settings that pick the Gemini API route and leave Auto mode", () => {
    expect(ANTIGRAVITY_HARNESS.spawn.seededFiles).toEqual([
      {
        dirKey: "RUNTIME_FRESH_HOME",
        path: ".gemini/antigravity-cli/settings.json",
        content: ANTIGRAVITY_SETTINGS,
      },
    ]);
    expect(ANTIGRAVITY_SETTINGS_PATH).toBe(".gemini/antigravity-cli/settings.json");
    expect(JSON.parse(ANTIGRAVITY_SETTINGS)).toEqual({ modelProvider: "gemini", agentMode: "" });
  });

  it("refuses a repository carrying hooks, MCP servers, plugins or agents in any of its folders", () => {
    for (const dir of [".agents", ".agent", "_agents", "_agent"]) {
      for (const name of ["hooks.json", "mcp_config.json", "plugins", "agents"]) {
        expect(ANTIGRAVITY_REFUSED_PATHS).toContain(`${dir}/${name}`);
      }
    }
    expect(ANTIGRAVITY_REFUSED_PATHS).toContain(".gemini/config.json");
    expect(RUNTIMES.antigravity.refusedRepositoryPaths).toBe(ANTIGRAVITY_REFUSED_PATHS);
    // Rules and skills are only text, and do not refuse it.
    expect(ANTIGRAVITY_REFUSED_PATHS).not.toContain(".agents/skills");
    expect(ANTIGRAVITY_REFUSED_PATHS).not.toContain("AGENTS.md");
  });
});

describe("Antigravity's start", () => {
  it("runs `agy acp` under the runtime host in a fresh home, against the relay, with no updater or telemetry", () => {
    expect(plannedAcpSpawn(ANTIGRAVITY_ACP, SPAWN_OPTIONS)).toEqual({
      runtime: "antigravity",
      argv: [
        NODE_BINARY,
        RUNTIME_HOST_PATH,
        "--port",
        "4098",
        "--",
        "/opt/antigravity/bin/agy",
        "acp",
        "--disable-telemetry",
        "--process-per-session",
      ],
      cwd: "/workspace",
      env: {
        ...acpBaseEnv("/home/oncue-agent"),
        HOME: FRESH,
        XDG_DATA_HOME: `${FRESH}/.local/share`,
        XDG_CONFIG_HOME: `${FRESH}/.config`,
        XDG_STATE_HOME: `${FRESH}/.local/state`,
        XDG_CACHE_HOME: `${FRESH}/.cache`,
        RUNTIME_FRESH_HOME: FRESH,
        RUNTIME_HARNESS: "antigravity",
        GEMINI_API_KEY: "oncue-relay",
        GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:4300",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      },
      uid: AGENT_UID,
    });
    // Its temporary files stay in the agent's own temporary directory.
    expect(plannedAcpSpawn(ANTIGRAVITY_ACP, SPAWN_OPTIONS).env.TMPDIR).toBe(
      "/home/oncue-agent/.tmp",
    );
  });

  it("is a start the supervisor allows, and one it refuses with a real key", () => {
    const planned = plannedAcpSpawn(ANTIGRAVITY_ACP, SPAWN_OPTIONS);
    expect(reviewRequest({ op: "start_agent", requestId: "r", ...planned })).toMatchObject({
      kind: "allowed",
    });
    expect(
      reviewRequest({
        op: "start_agent",
        requestId: "r",
        ...planned,
        env: { ...planned.env, GEMINI_API_KEY: "AIza-real" },
      }),
    ).toMatchObject({ kind: "refused" });
    // Nor may it name another harness, whose files the runtime host would write.
    expect(
      reviewRequest({
        op: "start_agent",
        requestId: "r",
        ...planned,
        env: { ...planned.env, RUNTIME_HARNESS: "claude" },
      }),
    ).toMatchObject({ kind: "refused", denial: "env_value_not_allowed" });
  });

  it("gets a new home for every start, and the dev host's home where it names one", () => {
    expect(antigravityHome("/home/oncue-agent", "spawn_1")).not.toBe(
      antigravityHome("/home/oncue-agent", "spawn_2"),
    );
    const planned = plannedAcpSpawn(ANTIGRAVITY_ACP, { ...SPAWN_OPTIONS, home: "/tmp/home" });
    expect(planned.env.HOME).toBe("/tmp/home/.tmp/agy-home-spawn_7");
    expect(planned.env.RUNTIME_FRESH_HOME).toBe(planned.env.HOME);
  });
});

describe("Antigravity's session settings", () => {
  it("names the model by its id and the thinking level by its own word", () => {
    expect(ANTIGRAVITY_ACP.model?.value({ provider: "google", modelId: "gemini-x" })).toBe(
      "gemini-x",
    );
    expect(ANTIGRAVITY_THINKING).toEqual({
      none: null,
      minimal: null,
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "Extra",
      max: "Max",
    });
    expect(ANTIGRAVITY_ACP.effort?.value("xhigh")).toBe("Extra");
  });

  it("is held to its default mode, takes forms, and hands a refusal to the model", () => {
    expect(ANTIGRAVITY_ACP.sessionMode).toBe("default");
    expect(ANTIGRAVITY_ACP.questions).toEqual({ elicitation: true });
    expect(ANTIGRAVITY_ACP.rejectEndsTurn).toBe(false);
    expect(ANTIGRAVITY_ACP.presentToolName("commit")).toBe("commit");
  });

  it("files its own tools under OnCue's categories, and the rest by ACP's kinds", () => {
    const plan = RUNTIMES.antigravity;
    expect(plan.toolCategory("run_command")).toBe("shell");
    expect(plan.toolCategory("edit_file")).toBe("file_write");
    expect(plan.toolCategory("read_file")).toBe("file_read");
    expect(plan.toolCategory("search_web")).toBe("web");
    expect(plan.toolCategory("fetch")).toBe("web");
    expect(plan.toolCategory("invoke_subagent")).toBe("other");
  });
});
