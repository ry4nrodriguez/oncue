import {
  FRESH_STATE_DIR_KEYS,
  HARNESS_DEFINITIONS,
  HARNESS_IDS,
  HOSTED_HARNESS_PORT,
  RUNTIME_CATALOG,
  RUNTIME_IDS,
} from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { FRESH_DIR_ENV_KEYS } from "./runtime-host";
import { RUNTIMES } from "./runtimes";
import {
  ALLOWED_BINARY,
  ALLOWED_ENV_KEYS,
  BASE_ENV_KEYS,
  CLAUDE_BINARY,
  CODEX_BINARY,
  PI_BINARY,
  RUNTIME_SPAWN_RULES,
  spawnRuleOf,
} from "./supervisor-protocol";

/**
 * The supervisor's rows as they were written by hand before the definitions
 * existed. The generated rows must equal them exactly: a definition is a new
 * way of writing the same privilege boundary, not a change to it.
 */
const HAND_WRITTEN_RULES = {
  opencode: {
    kind: "direct",
    binary: "/opt/opencode/opencode",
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
      "OPENCODE_DISABLE_PROJECT_CONFIG",
      "OPENCODE_CONFIG_CONTENT",
    ],
    placeholderKeys: [],
    loopbackPasswordKeys: ["OPENCODE_SERVER_PASSWORD"],
  },
  codex: {
    kind: "hosted",
    binary: "/opt/codex/bin/codex",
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
      "CODEX_HOME",
    ],
    placeholderKeys: [],
  },
  pi: {
    kind: "hosted",
    binary: "/opt/pi/bin/pi",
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
      "PI_OFFLINE",
      "PI_SKIP_VERSION_CHECK",
      "PI_TELEMETRY",
      "PI_ONCUE_CONFIG",
      "PI_CODING_AGENT_DIR",
    ],
    placeholderKeys: [],
  },
  claude: {
    kind: "hosted",
    binary: "/opt/claude/bin/claude",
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
  },
} as const;

describe("harness definitions", () => {
  it("generate exactly the four spawn rules that were written by hand", () => {
    for (const id of ["opencode", "codex", "pi", "claude"] as const) {
      expect(RUNTIME_SPAWN_RULES[id]).toEqual(HAND_WRITTEN_RULES[id]);
    }
  });

  it("generate a row for every definition and none besides", () => {
    expect(Object.keys(RUNTIME_SPAWN_RULES)).toEqual([...HARNESS_IDS]);
  });

  it("keep the binaries and OpenCode's keys the image and the tests name", () => {
    expect(ALLOWED_BINARY).toBe("/opt/opencode/opencode");
    expect(CODEX_BINARY).toBe("/opt/codex/bin/codex");
    expect(PI_BINARY).toBe("/opt/pi/bin/pi");
    expect(CLAUDE_BINARY).toBe("/opt/claude/bin/claude");
    expect(ALLOWED_ENV_KEYS).toEqual(HAND_WRITTEN_RULES.opencode.envKeys);
  });

  it("give the runtime host the fresh directories it created before", () => {
    // Antigravity adds its fresh home.
    expect(FRESH_DIR_ENV_KEYS).toEqual([
      "CODEX_HOME",
      "PI_CODING_AGENT_DIR",
      "CLAUDE_CONFIG_DIR",
      "RUNTIME_FRESH_HOME",
    ]);
    expect(FRESH_STATE_DIR_KEYS).toEqual(FRESH_DIR_ENV_KEYS);
  });

  it("name every fresh directory and placeholder among the keys the rule allows", () => {
    for (const id of HARNESS_IDS) {
      const { spawn } = HARNESS_DEFINITIONS[id];
      const allowed = [...BASE_ENV_KEYS, ...spawn.envKeys];
      for (const key of spawn.freshDirKeys) {
        expect(allowed, `${id} ${key}`).toContain(key);
      }
      for (const key of spawn.placeholderKeys) {
        expect(spawn.envKeys, `${id} ${key}`).not.toContain(key);
      }
    }
  });

  it("seed files only into a fresh directory of their own harness, by a plain relative path", () => {
    for (const id of HARNESS_IDS) {
      const { spawn } = HARNESS_DEFINITIONS[id];
      for (const file of spawn.seededFiles ?? []) {
        expect(spawn.freshDirKeys, `${id} ${file.path}`).toContain(file.dirKey);
        expect(
          file.path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
        ).toBe(true);
      }
    }
  });

  it("link only plain relative paths in a fresh directory of their own harness to absolute ones", () => {
    for (const id of HARNESS_IDS) {
      const { spawn } = HARNESS_DEFINITIONS[id];
      for (const link of spawn.linkedPaths ?? []) {
        expect(spawn.freshDirKeys, `${id} ${link.path}`).toContain(link.dirKey);
        expect(
          link.path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
        ).toBe(true);
        expect(link.target.startsWith("/")).toBe(true);
      }
    }
  });

  it("fix the harness's own id in the row of every harness with seeded files or links, and only theirs", () => {
    for (const id of HARNESS_IDS) {
      const { spawn } = HARNESS_DEFINITIONS[id];
      const rule = RUNTIME_SPAWN_RULES[id];
      const seeded = (spawn.seededFiles?.length ?? 0) + (spawn.linkedPaths?.length ?? 0) > 0;
      const fixed = rule?.kind === "hosted" ? rule.fixedEnv : undefined;
      expect(fixed?.RUNTIME_HARNESS, id).toBe(seeded ? id : undefined);
    }
    expect(RUNTIME_SPAWN_RULES.antigravity).toMatchObject({
      fixedEnv: { RUNTIME_HARNESS: "antigravity" },
    });
  });

  it("carry the values a definition fixes and the flags it refuses, beside its own id", () => {
    const { antigravity } = HARNESS_DEFINITIONS;
    const strict = {
      ...antigravity,
      spawn: {
        ...antigravity.spawn,
        fixedEnv: { HARNESS_FOLDER_TRUST: "1" },
        refusedArgs: ["--trust"],
      },
    };
    expect(spawnRuleOf(strict)).toEqual({
      ...RUNTIME_SPAWN_RULES.antigravity,
      fixedEnv: { RUNTIME_HARNESS: "antigravity", HARNESS_FOLDER_TRUST: "1" },
      refusedArgs: ["--trust"],
    });
    expect(RUNTIME_SPAWN_RULES.antigravity).not.toHaveProperty("refusedArgs");
  });

  it("allow no credential-shaped key outside the placeholder list", () => {
    for (const id of HARNESS_IDS) {
      for (const key of [
        ...HARNESS_DEFINITIONS[id].spawn.envKeys,
        ...Object.keys(HARNESS_DEFINITIONS[id].spawn.fixedEnv ?? {}),
      ]) {
        expect(key, `${id}`).not.toMatch(/(TOKEN|KEY|SECRET|PASSWORD)$/);
        expect(key, `${id}`).not.toMatch(/^ONCUE_/);
      }
    }
  });

  it("name a loopback password only apart from the plain keys, and only for OpenCode", () => {
    for (const id of HARNESS_IDS) {
      const { spawn } = HARNESS_DEFINITIONS[id];
      const passwords: readonly string[] =
        "loopbackPasswordKeys" in spawn ? (spawn.loopbackPasswordKeys ?? []) : [];
      expect(passwords, id).toEqual(id === "opencode" ? ["OPENCODE_SERVER_PASSWORD"] : []);
      for (const key of passwords) {
        expect(spawn.envKeys, `${id} ${key}`).not.toContain(key);
      }
    }
  });

  it("build the catalog from the definitions, in the same order", () => {
    expect(RUNTIME_IDS).toEqual(HARNESS_IDS);
    for (const id of RUNTIME_IDS) {
      const definition = HARNESS_DEFINITIONS[id];
      expect(RUNTIME_CATALOG[id]).toEqual({
        id,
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
      });
    }
  });

  it("put every harness under the runtime host on the one hosted port", () => {
    for (const id of HARNESS_IDS) {
      const definition = HARNESS_DEFINITIONS[id];
      expect(RUNTIMES[id].defaultPort).toBe(definition.port);
      if (definition.spawn.kind === "hosted") {
        expect(definition.port).toBe(HOSTED_HARNESS_PORT);
      }
    }
    expect(RUNTIMES.opencode.defaultPort).toBe(4096);
  });
});
