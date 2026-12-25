// Every runtime adapter the bridge carries, by id; the only list of harnesses.
// An ACP harness's plan is built from its entry in `acp/harnesses.ts`.

import {
  isRuntimeId as isProtocolRuntimeId,
  DEFAULT_RUNTIME_ID as PROTOCOL_DEFAULT,
} from "@oncue/protocol";
import { ANTIGRAVITY_ACP } from "./acp/antigravity";
import { acpRuntimePlan } from "./acp/plan";
import { CLAUDE_RUNTIME } from "./claude";
import { CODEX_RUNTIME } from "./codex";
import { OPENCODE_RUNTIME } from "./opencode";
import { PI_RUNTIME } from "./pi";
import type { RuntimeId, RuntimePlan } from "./runtime";

export const RUNTIMES: { readonly [Id in RuntimeId]: RuntimePlan & { readonly id: Id } } = {
  opencode: { ...OPENCODE_RUNTIME, id: "opencode" },
  codex: { ...CODEX_RUNTIME, id: "codex" },
  pi: { ...PI_RUNTIME, id: "pi" },
  claude: { ...CLAUDE_RUNTIME, id: "claude" },
  antigravity: { ...acpRuntimePlan(ANTIGRAVITY_ACP), id: "antigravity" },
};

/** The runtime a session runs when its grant names none. */
export const DEFAULT_RUNTIME_ID: RuntimeId = PROTOCOL_DEFAULT;

/**
 * A harness the bridge has an adapter for: in the shared catalog, with an
 * adapter here. Not every one is in the image; the session object refuses one
 * the operator's image does not install before a grant can name it.
 */
export function isRuntimeId(value: unknown): value is RuntimeId {
  return isProtocolRuntimeId(value) && Object.hasOwn(RUNTIMES, value);
}

export function runtimePlan(id: RuntimeId): RuntimePlan {
  return RUNTIMES[id];
}
