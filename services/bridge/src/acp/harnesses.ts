/**
 * Every harness the bridge drives over the Agent Client Protocol, by id. The
 * bridge's plan list (`runtimes.ts`) and its clients (`agent-io.ts`) are both
 * built from this, so an ACP harness is its definition in `@oncue/protocol`
 * plus its entry here.
 */

import type { RuntimeId } from "../runtime";
import { ANTIGRAVITY_ACP } from "./antigravity";
import type { AcpHarness } from "./plan";

export const ACP_HARNESSES: Readonly<Partial<Record<RuntimeId, AcpHarness>>> = {
  antigravity: ANTIGRAVITY_ACP,
};
