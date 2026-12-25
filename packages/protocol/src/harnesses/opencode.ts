import type { HarnessDefinition } from "./definition";
import { OPENCODE_HARNESS_PORT } from "./ports";

export const OPENCODE_HARNESS = {
  id: "opencode",
  name: "OpenCode",
  pinnedVersion: "1.19.4",
  inImage: true,
  installedByDefault: true,
  // Google through its own client; xAI and Meta through OpenAI's, on the Responses API.
  providers: ["anthropic", "openai", "google", "xai", "meta"],
  // A prompt names any level as its `variant`.
  effortLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  images: true,
  holdsToolCalls: true,
  // A prompt names its model, and the bridge points every catalog provider
  // at the relay when it starts OpenCode.
  liveModelSwitch: true,
  subagents: ["general", "explore"],
  subagentStartsHeld: true,
  permissionAsks: "actions",
  control: "http",
  port: OPENCODE_HARNESS_PORT,
  spawn: {
    kind: "direct",
    // The one program the supervisor starts directly. Not a prefix, not a directory.
    binary: "/opt/opencode/opencode",
    // The switch that ignores the repository's own configuration, and OnCue's configuration document.
    envKeys: ["OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_CONFIG_CONTENT"],
    placeholderKeys: [],
    freshDirKeys: [],
    // OpenCode's server password keeps a web page in the sandbox off its port;
    // the bridge makes a new one for each of its own processes.
    loopbackPasswordKeys: ["OPENCODE_SERVER_PASSWORD"],
  },
  localBinaryVariable: null,
} as const satisfies HarnessDefinition<"opencode">;
