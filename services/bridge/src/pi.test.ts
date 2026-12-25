import { RUNTIME_CATALOG } from "@oncue/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setConnectionsOffered } from "./connection-offer";
import {
  PI_CONFIG_ENV,
  PI_HOLD_TITLE,
  PI_PORT,
  PI_RUNTIME,
  PI_STANDING_INSTRUCTIONS,
  PI_THINKING_LEVELS,
  PI_VERSION,
  piArgs,
  piBaseUrl,
  piConfig,
  piThinkingLevel,
  piThinkingLevelMap,
  plannedPiSpawn,
} from "./pi";
import { parsePiOnCueDocument } from "./pi-extension";
import { FRESH_DIR_ENV_KEYS } from "./runtime-host";
import {
  AGENT_UID,
  ALLOWED_CWD,
  NODE_BINARY,
  PI_BINARY,
  PI_EXTENSION_PATH,
  RUNTIME_HOST_PATH,
  reviewRequest,
} from "./supervisor-protocol";
import { ONCUE_TOOL_DEFINITIONS, TOOL_SERVER_PATH } from "./tool-server";

// These tests read the lists and instructions of a deployment with connections on;
// `connection-offer.test.ts` holds what a deployment with them off gets.
beforeEach(() => setConnectionsOffered(true));
afterEach(() => setConnectionsOffered(false));

const OPTIONS = {
  port: PI_PORT,
  spawnId: "spawn_1",
  relayPort: 5001,
  toolPort: 5002,
  model: { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" },
  modelSpec: {
    name: "Sonnet 4.5",
    contextWindow: 200_000,
    maxOutput: 64_000,
    effortLevels: ["low", "medium", "high"],
    imageInput: true,
  },
} as const;

describe("piArgs", () => {
  // As a session with connections on starts Pi; the file's `beforeEach` runs after this.
  setConnectionsOffered(true);
  const args = piArgs({ extensionPath: PI_EXTENSION_PATH, modelId: "m" });
  setConnectionsOffered(false);

  it("runs RPC mode with OnCue's extension and nothing a repository or home could add", () => {
    expect(args.slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(args[args.indexOf("--extension") + 1]).toBe(PI_EXTENSION_PATH);
    for (const flag of [
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
    ]) {
      expect(args).toContain(flag);
    }
  });

  it("keeps the session in memory, stays offline, and starts on OnCue's provider and the run's model", () => {
    expect(args).toContain("--no-session");
    expect(args).toContain("--offline");
    expect(args[args.indexOf("--provider") + 1]).toBe("oncue");
    expect(args[args.indexOf("--model") + 1]).toBe("m");
    expect(args.join(" ")).not.toMatch(/api-key|sk-/);
  });

  it("loads no built-in extension: from 0.99 `--no-extensions` also turns off codemode, tool search, MCP, and llama.cpp, unless one is named", () => {
    expect(args).toEqual([
      "--mode",
      "rpc",
      "--no-session",
      "--extension",
      PI_EXTENSION_PATH,
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
      "--offline",
      "--provider",
      "oncue",
      "--model",
      "m",
      "--append-system-prompt",
      PI_STANDING_INSTRUCTIONS,
    ]);
    expect(args.join(" ")).not.toMatch(/builtin:|--tools|--approve\b/);
  });

  it("appends OnCue's standing instructions, worded with Pi's tool names, to Pi's system prompt", () => {
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(PI_STANDING_INSTRUCTIONS);
    expect(PI_STANDING_INSTRUCTIONS).toContain("oncue_git_commit");
    expect(PI_RUNTIME.standingInstructions).toBe(PI_STANDING_INSTRUCTIONS);
    // Not run with the flag here, so the first prompt carries the block too.
    expect(PI_RUNTIME.systemInstructionsConfirmed).toBe(false);
    // The supervisor's hosted row checks the argv's head only, so the flag needs no rule.
    expect(
      reviewRequest({ op: "start_agent", requestId: "r", ...plannedPiSpawn(OPTIONS) }),
    ).toMatchObject({ kind: "allowed" });
  });
});

describe("piConfig", () => {
  it("points the provider at the relay with the placeholder, by the provider's own API", () => {
    const anthropic = piConfig(OPTIONS);
    expect(anthropic.provider).toEqual({
      id: "oncue",
      api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:5001",
      apiKey: "oncue-relay",
    });
    const openai = piConfig({ ...OPTIONS, model: { provider: "openai", modelId: "gpt-6-sol" } });
    expect(openai.provider.api).toBe("openai-responses");
    expect(openai.provider.baseUrl).toBe("http://127.0.0.1:5001/v1");
    expect(piBaseUrl("openai", 9)).toBe("http://127.0.0.1:9/v1");
    // A provider OnCue does not route falls back to the Messages API, which the relay serves.
    expect(piConfig({ ...OPTIONS, model: { provider: "other", modelId: "x" } }).provider.api).toBe(
      "anthropic-messages",
    );
  });

  it("tells Pi the input limit as its window where the grant carries one", () => {
    const gpt = {
      ...OPTIONS,
      model: { provider: "openai", modelId: "gpt-6.2-sol" },
      modelSpec: { ...OPTIONS.modelSpec, contextWindow: 1_050_000, maxOutput: 128_000 },
    };
    expect(piConfig(gpt).model.contextWindow).toBe(1_050_000);
    expect(
      piConfig({ ...gpt, modelSpec: { ...gpt.modelSpec, maxInput: 922_000 } }).model.contextWindow,
    ).toBe(922_000);
    expect(
      piConfig({
        ...gpt,
        modelSpec: { ...gpt.modelSpec, maxInput: 922_000, harnessWindow: 272_000 },
      }).model.contextWindow,
    ).toBe(272_000);
  });

  it("describes the model from the grant's catalog entry", () => {
    expect(piConfig(OPTIONS).model).toEqual({
      id: "claude-sonnet-4-5-20250929",
      name: "Sonnet 4.5",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 64_000,
      thinkingLevelMap: {
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: null,
        max: null,
      },
      forceAdaptiveThinking: true,
    });
    const noLevels = piConfig({
      ...OPTIONS,
      modelSpec: { ...OPTIONS.modelSpec, effortLevels: null, imageInput: false },
    });
    expect(noLevels.model).toMatchObject({ reasoning: false, input: ["text"] });
    expect(noLevels.model).not.toHaveProperty("thinkingLevelMap");
    expect(noLevels.model).not.toHaveProperty("forceAdaptiveThinking");
  });

  it("asks Anthropic's effort-steered thinking only of an Anthropic model with levels", () => {
    const openai = piConfig({
      ...OPTIONS,
      model: { provider: "openai", modelId: "gpt-6-sol" },
      modelSpec: { ...OPTIONS.modelSpec, effortLevels: ["none", "low", "medium", "high"] },
    });
    expect(openai.model).not.toHaveProperty("forceAdaptiveThinking");
    expect(openai.model.thinkingLevelMap).toMatchObject({ off: "none", low: "low" });
  });

  it("describes a model the catalog does not list conservatively: text only", () => {
    expect(piConfig({ ...OPTIONS, modelSpec: null }).model).toEqual({
      id: "claude-sonnet-4-5-20250929",
      name: "claude-sonnet-4-5-20250929",
      reasoning: true,
      input: ["text"],
      contextWindow: 200_000,
      maxTokens: 32_000,
    });
  });

  it("names the tool server, every OnCue tool, and the one held call", () => {
    const config = piConfig(OPTIONS);
    expect(config.toolUrl).toBe(`http://127.0.0.1:5002${TOOL_SERVER_PATH}`);
    expect(config.tools.map((tool) => tool.name)).toEqual(
      ONCUE_TOOL_DEFINITIONS.map((tool) => tool.name),
    );
    expect(config.held).toEqual(["secret_request"]);
    expect(config.holdTitle).toBe(PI_HOLD_TITLE);
  });

  it("is a document the extension reads back whole", () => {
    const config = piConfig(OPTIONS);
    expect(parsePiOnCueDocument(JSON.stringify(config))).toEqual({
      provider: config.provider,
      model: config.model,
      toolUrl: config.toolUrl,
      toolPrefix: config.toolPrefix,
      tools: config.tools,
      held: config.held,
      holdTitle: config.holdTitle,
      question: config.question,
    });
  });

  it("reads a document with no question tool as having none", () => {
    const { question: _dropped, ...older } = piConfig(OPTIONS);
    expect(parsePiOnCueDocument(JSON.stringify(older))?.question).toBeNull();
  });
});

describe("piThinkingLevelMap", () => {
  it("has Pi send every level a model documents as OnCue's own word, so the broker passes it", () => {
    for (const levels of [
      ["none", "low", "medium", "high", "xhigh", "max"],
      ["low", "medium", "high", "xhigh", "max"],
      ["low", "medium", "high"],
      ["high"],
    ] as const) {
      const map = piThinkingLevelMap(levels);
      for (const level of levels) {
        // The level Pi is set to, then the value Pi sends for it.
        expect(map[piThinkingLevel(level)]).toBe(level);
      }
    }
  });

  it("marks every level a model does not document unsupported, so Pi never names one", () => {
    expect(piThinkingLevelMap(["none", "low", "medium", "high", "xhigh", "max"])).toEqual({
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    // Without `none`, Pi's own `off` stays as Pi means it; OnCue never sets it.
    expect(piThinkingLevelMap(["low", "medium", "high", "xhigh", "max"])).toEqual({
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    expect(Object.keys(piThinkingLevelMap([]))).toEqual(
      PI_THINKING_LEVELS.filter((level) => level !== "off"),
    );
  });

  it("covers every level the catalog lets a Pi run record", () => {
    const map = piThinkingLevelMap(RUNTIME_CATALOG.pi.effortLevels);
    for (const level of RUNTIME_CATALOG.pi.effortLevels) {
      expect(map[piThinkingLevel(level)]).toBe(level);
    }
  });
});

describe("plannedPiSpawn", () => {
  it("is exactly what the supervisor's pi row allows", () => {
    const plan = plannedPiSpawn(OPTIONS);
    expect(plan.argv.slice(0, 8)).toEqual([
      NODE_BINARY,
      RUNTIME_HOST_PATH,
      "--port",
      String(PI_PORT),
      "--",
      PI_BINARY,
      "--mode",
      "rpc",
    ]);
    expect(plan).toMatchObject({ runtime: "pi", cwd: ALLOWED_CWD, uid: AGENT_UID });
    expect(reviewRequest({ op: "start_agent", requestId: "r", ...plan })).toMatchObject({
      kind: "allowed",
    });
  });

  it("turns off Pi's own network use and carries the extension's document, and no credential", () => {
    const plan = plannedPiSpawn(OPTIONS);
    expect(Object.keys(plan.env).sort()).toEqual([
      "HOME",
      "LANG",
      "PATH",
      "PI_CODING_AGENT_DIR",
      "PI_OFFLINE",
      "PI_ONCUE_CONFIG",
      "PI_SKIP_VERSION_CHECK",
      "PI_TELEMETRY",
      "TMPDIR",
      "XDG_CACHE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
    ]);
    expect(plan.env).toMatchObject({
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    });
    // New at every start, inside the agent's own temporary directory, so the
    // runtime host creates it (`FRESH_DIR_ENV_KEYS`) and nothing earlier is read.
    expect(plan.env.PI_CODING_AGENT_DIR).toBe(`/home/oncue-agent/.tmp/pi-agent-${OPTIONS.spawnId}`);
    expect(FRESH_DIR_ENV_KEYS).toContain("PI_CODING_AGENT_DIR");
    expect(JSON.parse(plan.env[PI_CONFIG_ENV] ?? "")).toEqual(piConfig(OPTIONS));
    expect(plan.env[PI_CONFIG_ENV]).not.toMatch(/sk-|ot1\./);
  });

  it("takes the dev host's command, Node, host, extension, home, and working directory", () => {
    const plan = plannedPiSpawn({
      ...OPTIONS,
      binary: "/dev/pi",
      hostPaths: { node: "/dev/node", host: "/dev/host.mjs" },
      extensionPath: "/dev/pi-extension.mjs",
      home: "/dev/home",
      cwd: "/dev/work",
    });
    expect(plan.argv.slice(0, 6)).toEqual([
      "/dev/node",
      "/dev/host.mjs",
      "--port",
      "4098",
      "--",
      "/dev/pi",
    ]);
    expect(plan.argv[plan.argv.indexOf("--extension") + 1]).toBe("/dev/pi-extension.mjs");
    expect(plan.env.HOME).toBe("/dev/home");
    expect(plan.cwd).toBe("/dev/work");
    expect(reviewRequest({ op: "start_agent", requestId: "r", ...plan })).toMatchObject({
      kind: "refused",
      denial: "binary_not_allowed",
    });
  });

  it("is refused a key its row does not list", () => {
    const plan = plannedPiSpawn(OPTIONS);
    expect(
      reviewRequest({
        op: "start_agent",
        requestId: "r",
        ...plan,
        env: { ...plan.env, ANTHROPIC_API_KEY: "sk-no" },
      }),
    ).toMatchObject({ kind: "refused", denial: "env_key_not_allowed" });
  });
});

describe("PI_RUNTIME", () => {
  it("is the catalog's Pi: every provider, the pinned version, images, and a held call", () => {
    expect(PI_VERSION).toBe(RUNTIME_CATALOG.pi.pinnedVersion);
    expect(PI_RUNTIME).toMatchObject({
      id: "pi",
      providers: ["anthropic", "openai", "google", "xai", "meta"],
      defaultPort: PI_PORT,
      profile: {
        control: "stdio-json-rpc",
        toolDelivery: "extension",
        steerIsOnePrompt: true,
        holdsToolCalls: "permission_gate",
        images: true,
      },
    });
    expect(PI_RUNTIME.presentToolName("secret_request")).toBe("oncue_secret_request");
  });

  it("calls no effort off, and every other level by OnCue's own word", () => {
    expect(piThinkingLevel("none")).toBe("off");
    expect(piThinkingLevel("xhigh")).toBe("xhigh");
    expect(piThinkingLevel("low")).toBe("low");
  });

  it.each([
    ["bash", "shell"],
    ["read", "file_read"],
    ["edit", "file_write"],
    ["write", "file_write"],
    ["grep", "search"],
    ["find", "search"],
    ["ls", "search"],
    ["oncue_git_commit", "other"],
  ])("files %s under %s", (tool, category) => {
    expect(PI_RUNTIME.toolCategory(tool)).toBe(category);
  });
});
