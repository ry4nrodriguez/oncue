/**
 * Antigravity's `agy acp` on the ACP adapter, as its 1.5.22 documentation and
 * changelog describe it. Every fact here not seen in a running process is
 * written down as unverified in record 04 and waits for its real-sandbox spike.
 *
 * - It reaches the model through the Gemini API route: a placeholder key, the
 *   relay as its base address, and `modelProvider` in a settings file the
 *   runtime host writes into a home made new at every start.
 * - Its auto-updater is off by its variable, and its telemetry by its flag.
 * - Every session is held to its `default` mode, since Auto mode runs commands
 *   without asking.
 * - A repository carrying hooks, MCP servers, plugins or custom agents for it
 *   refuses it, since it runs those without asking.
 */

import type { EffortLevel } from "@oncue/protocol";
import {
  ANTIGRAVITY_HARNESS,
  ANTIGRAVITY_REFUSED_PATHS,
  FRESH_HOME_KEY,
  HARNESS_ENV_KEY,
} from "@oncue/protocol/harnesses";
import { agentTmpDir, RELAY_PLACEHOLDER_API_KEY } from "../opencode";
import type { AcpHarness } from "./plan";

/** This start's own home, under the agent's temporary directory. */
export function antigravityHome(home: string, spawnId: string): string {
  return `${agentTmpDir(home)}/agy-home-${spawnId}`;
}

/** Its thinking levels by OnCue's; it has no level for none or minimal. */
export const ANTIGRAVITY_THINKING: Readonly<Record<EffortLevel, string | null>> = {
  none: null,
  minimal: null,
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

export const ANTIGRAVITY_ACP: AcpHarness = {
  definition: ANTIGRAVITY_HARNESS,
  // HTTP MCP servers passed over ACP need a process per session.
  args: () => ["acp", "--disable-telemetry", "--process-per-session"],
  env: ({ home, spawnId, relayPort }) => {
    const fresh = antigravityHome(home, spawnId);
    return {
      HOME: fresh,
      XDG_DATA_HOME: `${fresh}/.local/share`,
      XDG_CONFIG_HOME: `${fresh}/.config`,
      XDG_STATE_HOME: `${fresh}/.local/state`,
      XDG_CACHE_HOME: `${fresh}/.cache`,
      [FRESH_HOME_KEY]: fresh,
      [HARNESS_ENV_KEY]: "antigravity",
      GEMINI_API_KEY: RELAY_PLACEHOLDER_API_KEY,
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${relayPort}`,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    };
  },
  // How it names an MCP server's tools to its model is not documented.
  presentToolName: (name) => name,
  toolCategories: {
    read_file: "file_read",
    write_file: "file_write",
    edit_file: "file_write",
    run_command: "shell",
    search_web: "web",
  },
  model: { category: "model", value: (model) => model.modelId },
  effort: { category: "thought_level", value: (effort) => ANTIGRAVITY_THINKING[effort] },
  // Its questions, its subagents' too, arrive as forms.
  questions: { elicitation: true },
  rejectEndsTurn: false,
  sessionMode: "default",
  refusedPaths: ANTIGRAVITY_REFUSED_PATHS,
};
