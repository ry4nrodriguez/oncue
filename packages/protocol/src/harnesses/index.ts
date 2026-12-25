/**
 * Every harness definition, in the catalog's order. `@oncue/protocol/harnesses`
 * is its own entry point so the root supervisor's bundle carries these and
 * nothing else of the protocol package.
 */

import { ANTIGRAVITY_HARNESS } from "./antigravity";
import { CLAUDE_HARNESS } from "./claude";
import { CODEX_HARNESS } from "./codex";
import type { HarnessDefinition, LinkedPath, SeededFile } from "./definition";
import { OPENCODE_HARNESS } from "./opencode";
import { PI_HARNESS } from "./pi";

export {
  ANTIGRAVITY_HARNESS,
  ANTIGRAVITY_REFUSED_PATHS,
  ANTIGRAVITY_SETTINGS,
  ANTIGRAVITY_SETTINGS_PATH,
} from "./antigravity";
export type {
  HarnessControl,
  HarnessDefinition,
  HarnessSpawn,
  LinkedPath,
  SeededFile,
} from "./definition";
export { FRESH_HOME_KEY, HARNESS_ENV_KEY, SEED_VALUE_PATTERNS } from "./definition";
export { HOSTED_HARNESS_PORT, OPENCODE_HARNESS_PORT } from "./ports";

export const HARNESS_IDS = ["opencode", "codex", "pi", "claude", "antigravity"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const HARNESS_DEFINITIONS: {
  readonly [Id in HarnessId]: HarnessDefinition<Id>;
} = {
  opencode: OPENCODE_HARNESS,
  codex: CODEX_HARNESS,
  pi: PI_HARNESS,
  claude: CLAUDE_HARNESS,
  antigravity: ANTIGRAVITY_HARNESS,
};

/** Every key any harness asks the runtime host to create new, in definition order, once each. */
export const FRESH_STATE_DIR_KEYS: readonly string[] = [
  ...new Set(HARNESS_IDS.flatMap((id) => HARNESS_DEFINITIONS[id].spawn.freshDirKeys)),
];

/** What the runtime host prepares in one harness's fresh directories before it starts. */
export interface HarnessSeeds {
  readonly files: readonly SeededFile[];
  readonly links: readonly LinkedPath[];
}

/** Each harness that asks for seeded files or links, by id. */
export const HARNESS_SEEDS: Readonly<Record<string, HarnessSeeds>> = Object.fromEntries(
  HARNESS_IDS.flatMap((id) => {
    const { seededFiles = [], linkedPaths = [] } = HARNESS_DEFINITIONS[id].spawn;
    return seededFiles.length + linkedPaths.length > 0
      ? [[id, { files: seededFiles, links: linkedPaths }]]
      : [];
  }),
);
