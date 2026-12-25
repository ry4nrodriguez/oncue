import type { HarnessDefinition } from "./definition";
import { HOSTED_HARNESS_PORT } from "./ports";

export const PI_HARNESS = {
  id: "pi",
  name: "Pi",
  pinnedVersion: "1.4.0",
  inImage: true,
  installedByDefault: true,
  // `anthropic-messages`, `openai-responses` (OpenAI, xAI and Meta) and
  // `google-generative-ai`, all through the relay.
  providers: ["anthropic", "openai", "google", "xai", "meta"],
  // Pi's thinking levels, with OnCue's `none` as Pi's `off`. OnCue's
  // extension maps each level the model documents to OnCue's own word
  // (`thinkingLevelMap`), so Pi names the run's level instead of clamping
  // `xhigh` and `max` to `high`, which the broker would refuse.
  effortLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  // A prompt's `images`.
  images: true,
  // OnCue's extension holds the call in Pi's `tool_call` handler until the bridge answers.
  holdsToolCalls: true,
  liveModelSwitch: false,
  subagents: [],
  subagentStartsHeld: true,
  // Pi has no permission gate of its own.
  permissionAsks: "none",
  control: "native",
  port: HOSTED_HARNESS_PORT,
  spawn: {
    // Pi's RPC mode talks JSON lines over stdio, under the runtime host. Its extra
    // keys keep it off the network except for the relay (no catalog refresh,
    // version check, or telemetry), name the document OnCue's extension reads,
    // which holds no credential, and name its configuration directory for this
    // start, which the runtime host creates new.
    kind: "hosted",
    // The pinned npm package installed from its lockfile, root-owned (`PI_BIN_PATH` in `images.py`).
    binary: "/opt/pi/bin/pi",
    envKeys: [
      "PI_OFFLINE",
      "PI_SKIP_VERSION_CHECK",
      "PI_TELEMETRY",
      "PI_ONCUE_CONFIG",
      "PI_CODING_AGENT_DIR",
    ],
    placeholderKeys: [],
    freshDirKeys: ["PI_CODING_AGENT_DIR"],
  },
  localBinaryVariable: "ONCUE_DEV_PI_BIN",
} as const satisfies HarnessDefinition<"pi">;
