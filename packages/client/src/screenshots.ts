/**
 * Pictures from the agent's browser (record 13). A picture is a `screenshot`
 * artifact of the session; its caption is the `browser_screenshot` call's own
 * input, linked by the artifact id the call's answer names on its first line.
 * The sandbox wrote both, so a caption is plain text, and an id the answer
 * names is used only when the session holds a screenshot artifact of that id.
 */
import {
  type ArtifactView,
  BROWSER_LIMITS,
  BROWSER_SCREENSHOT_TOOL_NAME,
  SCREENSHOT_CONTENT_TYPE,
  type SessionView,
  screenshotArtifactIdOf,
  type ToolView,
} from "@oncue/protocol";

/** The id type the view keys its artifacts by. */
type ArtifactKey = Parameters<SessionView["artifacts"]["get"]>[0];

/** How many of a finished turn's pictures stay on the timeline outside its fold. */
export const PICTURES_OUTSIDE_FOLD = 3;

/** The caption when the call that took the picture is not in view. */
export const UNCAPTIONED_PICTURE = "Screenshot";

/** Whether an artifact is a picture the clients may draw: a stored JPEG screenshot. */
export function isPicture(artifact: ArtifactView | undefined): boolean {
  return (
    artifact !== undefined &&
    artifact.state === "created" &&
    artifact.kind === "screenshot" &&
    artifact.contentType === SCREENSHOT_CONTENT_TYPE
  );
}

/** `GET /api/sessions/:id/artifacts/:artifactId/image`, the inline picture route. */
export function artifactImagePath(sessionId: string, artifactId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/image`;
}

/** Whether a call is the browser's screenshot tool, under any harness's prefix. */
function isScreenshotCall(tool: ToolView): boolean {
  return (
    tool.runtimeName === BROWSER_SCREENSHOT_TOOL_NAME ||
    tool.runtimeName.endsWith(`_${BROWSER_SCREENSHOT_TOOL_NAME}`)
  );
}

/** The text a finished call answered with, as the bridge records it inline; empty otherwise. */
function answerOf(tool: ToolView): string {
  const result = tool.result;
  return result?.kind === "inline" && typeof result.value.output === "string"
    ? result.value.output
    : "";
}

/** A caption as the clients show it: one line, bounded, never empty. */
export function captionText(input: unknown): string {
  const raw =
    typeof input === "object" && input !== null && "caption" in input
      ? (input as { caption: unknown }).caption
      : null;
  if (typeof raw !== "string") {
    return UNCAPTIONED_PICTURE;
  }
  const line = raw.replace(/\s+/g, " ").trim().slice(0, BROWSER_LIMITS.captionChars);
  return line.length === 0 ? UNCAPTIONED_PICTURE : line;
}

/** Each picture's caption, keyed by artifact id, for the pictures this session holds. */
export function pictureCaptions(view: SessionView): ReadonlyMap<string, string> {
  const captions = new Map<string, string>();
  for (const tool of view.tools.values()) {
    if (tool.state !== "output-available" || !isScreenshotCall(tool)) {
      continue;
    }
    const artifactId = screenshotArtifactIdOf(answerOf(tool));
    if (artifactId !== null && isPicture(view.artifacts.get(artifactId as ArtifactKey))) {
      captions.set(artifactId, captionText(tool.input));
    }
  }
  return captions;
}

/** A picture's caption, or the plain word when no call names it. */
export function pictureCaption(view: SessionView, artifactId: string): string {
  return pictureCaptions(view).get(artifactId) ?? UNCAPTIONED_PICTURE;
}
