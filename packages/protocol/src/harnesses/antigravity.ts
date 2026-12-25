import { FRESH_HOME_KEY, type HarnessDefinition } from "./definition";
import { HOSTED_HARNESS_PORT } from "./ports";

/** Where Antigravity reads its settings, inside its home. */
export const ANTIGRAVITY_SETTINGS_PATH = ".gemini/antigravity-cli/settings.json";

/**
 * Its settings for every start. The Gemini API key route needs
 * `modelProvider`, which has no flag or variable, and an empty `agentMode` is
 * its documented way back from Auto mode, which would run commands without
 * asking.
 */
export const ANTIGRAVITY_SETTINGS = `${JSON.stringify({ modelProvider: "gemini", agentMode: "" }, null, 2)}\n`;

/**
 * Work-tree paths whose presence refuses the harness. Antigravity runs a
 * repository's hooks, and the commands of its stdio MCP servers, plugins and
 * custom agents, without asking, and has no switch found to stop it, so a
 * repository carrying any of them is not started at all. `.gemini/config.json`
 * can point its customizations at another directory.
 */
export const ANTIGRAVITY_REFUSED_PATHS: readonly string[] = [
  ...[".agents", ".agent", "_agents", "_agent"].flatMap((dir) =>
    [
      "hooks.json",
      "mcp_config.json",
      "mcp.json",
      "plugins.json",
      "plugins",
      "agents.json",
      "agents",
    ].map((name) => `${dir}/${name}`),
  ),
  ".gemini/config.json",
  ".gemini/settings.json",
];

export const ANTIGRAVITY_HARNESS = {
  id: "antigravity",
  name: "Antigravity",
  pinnedVersion: "1.5.23",
  inImage: true,
  installedByDefault: false,
  // The Gemini API, through the relay.
  providers: ["google"],
  // Its thinking levels Low, Medium, High, Extra and Max.
  effortLevels: ["low", "medium", "high", "xhigh", "max"],
  // Image blocks in an ACP prompt.
  images: true,
  // Its permission requests come to the bridge, which answers when ready.
  holdsToolCalls: true,
  // Documented as a session setting changed between turns, but not seen.
  liveModelSwitch: false,
  // Its own subagents cannot be limited or held, so the bridge stops each one.
  subagents: [],
  subagentStartsHeld: false,
  // Its permission requests come to the bridge as cards.
  permissionAsks: "actions",
  control: "acp",
  port: HOSTED_HARNESS_PORT,
  spawn: {
    // `agy acp` under the runtime host. Its extra keys point it at the relay,
    // turn its auto-updater off, and name the home it gets new at every
    // start, where the runtime host writes its settings.
    kind: "hosted",
    binary: "/opt/antigravity/bin/agy",
    envKeys: ["GOOGLE_GEMINI_BASE_URL", "AGY_CLI_DISABLE_AUTO_UPDATE", FRESH_HOME_KEY],
    // It refuses to start the Gemini API route without a key.
    placeholderKeys: ["GEMINI_API_KEY"],
    freshDirKeys: [FRESH_HOME_KEY],
    seededFiles: [
      { dirKey: FRESH_HOME_KEY, path: ANTIGRAVITY_SETTINGS_PATH, content: ANTIGRAVITY_SETTINGS },
    ],
  },
  localBinaryVariable: "ONCUE_DEV_ANTIGRAVITY_BIN",
} as const satisfies HarnessDefinition<"antigravity">;
