/**
 * Tells a workspace's open session lists to read again. It never rejects: the
 * change itself is already written, and a list that misses a signal reads
 * again on its slow fallback.
 */

import type { ListChangePace } from "@oncue/protocol";
import { log } from "../log";

/** Runs work past the response; `ctx.waitUntil` in the Worker. */
export type Defer = (work: Promise<unknown>) => void;

/** For a caller with no request to outlive, as in a test. */
export const runDetached: Defer = (work) => void work;

/** Whether the workspace object took the signal. */
export async function signalListChanged(
  env: Pick<Env, "WORKSPACE" | "ONCUE_RELEASE" | "ONCUE_ENV">,
  workspaceId: string,
  pace: ListChangePace,
): Promise<boolean> {
  try {
    await env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId)).listChanged(pace);
    return true;
  } catch {
    log({
      timestamp: new Date().toISOString(),
      severity: "warn",
      service: "web-worker",
      release: env.ONCUE_RELEASE,
      environment: env.ONCUE_ENV,
      operation: "workspace.list_changed",
      result: "failed",
    });
    return false;
  }
}
