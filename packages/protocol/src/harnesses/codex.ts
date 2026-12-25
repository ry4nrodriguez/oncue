import type { HarnessDefinition } from "./definition";
import { HOSTED_HARNESS_PORT } from "./ports";

export const CODEX_HARNESS = {
  id: "codex",
  name: "Codex",
  pinnedVersion: "0.164.0",
  inImage: true,
  installedByDefault: true,
  // Codex speaks only the Responses API; Claude through Codex would need
  // the broker to translate it, which it does not.
  providers: ["openai"],
  // `turn/start`'s `effort`, in OpenAI's words.
  effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],
  // `localImage` input.
  images: true,
  // The bridge answers a dynamic tool call when it is ready, so it can hold one.
  holdsToolCalls: true,
  liveModelSwitch: false,
  // Its own agents, which its newer multi-agent version names by task rather than by role.
  subagents: ["default"],
  subagentStartsHeld: false,
  // It runs with `approval_policy="never"` inside the sandbox, which is the boundary.
  permissionAsks: "none",
  control: "native",
  port: HOSTED_HARNESS_PORT,
  spawn: {
    // Codex's app-server talks JSON-RPC over stdio, under the runtime host. Its
    // configuration is argv (`-c`); its one extra key is its state directory.
    // It needs no key: its model provider sets `requires_openai_auth = false`.
    kind: "hosted",
    // The linux-x64 musl build from the pinned npm package, root-owned (`CODEX_BIN_PATH` in `images.py`).
    binary: "/opt/codex/bin/codex",
    envKeys: ["CODEX_HOME"],
    placeholderKeys: [],
    freshDirKeys: ["CODEX_HOME"],
  },
  localBinaryVariable: "ONCUE_DEV_CODEX_BIN",
} as const satisfies HarnessDefinition<"codex">;
