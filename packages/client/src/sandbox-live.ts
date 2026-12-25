import type { SandboxState } from "@oncue/protocol";

/** The sandbox states in which nothing is running that a steer could reach. */
const ENDED_SANDBOX_STATES: ReadonlySet<SandboxState> = new Set(["stopped", "failed", "replaced"]);

/** Whether a run could still be using the sandbox; the non-live states are those in which the object accepts a Continue. */
export function sandboxIsLive(state: SandboxState | null): boolean {
  return state !== null && !ENDED_SANDBOX_STATES.has(state);
}
