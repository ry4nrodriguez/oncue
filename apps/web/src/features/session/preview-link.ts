/**
 * The way from the conversation to the Preview tab (record 13). When the agent
 * started the app with its preview tool, the reply says the app is "in the
 * Preview tab", which is a tab the reader may not have open; this says whether
 * to offer it under the reply, and the screen opens it once when the app comes
 * up while they are watching.
 */

import { previewStateOf } from "@oncue/client";
import type { SessionView } from "@oncue/protocol";

/** The tool's name ends the name every harness gives it (`preview_start`, `oncue_preview_start`, `mcp__oncue__preview_start`). */
const PREVIEW_TOOL = "preview_start";

export type PreviewLink = { readonly state: "starting" | "ready" };

/**
 * Offered when the newest run called the preview tool and the app it started
 * is coming up or up. A later run that does not touch the preview drops the
 * line; the tab itself stays in the side panel.
 */
export function previewLinkOf(view: SessionView): PreviewLink | null {
  const run = view.run;
  if (run === null) {
    return null;
  }
  let called = false;
  for (const tool of view.tools.values()) {
    if (
      tool.runId === run.runId &&
      (tool.runtimeName === PREVIEW_TOOL || tool.runtimeName.endsWith(`_${PREVIEW_TOOL}`))
    ) {
      called = true;
      break;
    }
  }
  if (!called) {
    return null;
  }
  const state = previewStateOf(view);
  if (state.kind === "app_ready") {
    return { state: "ready" };
  }
  return state.kind === "app_starting" ? { state: "starting" } : null;
}
