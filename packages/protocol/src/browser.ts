/**
 * The agent's browser (records 09 and 12): four tools the bridge's tool
 * server answers, and the pictures they save. A picture is an ordinary
 * `screenshot` artifact; what ties it to its tool call is the first line of
 * the call's answer, which names the artifact. Both clients read that line
 * with `screenshotArtifactIdOf` and show a picture only for a `screenshot`
 * artifact of the same session, so a forged line can at worst point at one of
 * the session's own pictures.
 */

export const BROWSER_OPEN_TOOL_NAME = "browser_open";
export const BROWSER_ACT_TOOL_NAME = "browser_act";
export const BROWSER_READ_TOOL_NAME = "browser_read";
export const BROWSER_SCREENSHOT_TOOL_NAME = "browser_screenshot";

export const BROWSER_TOOL_NAMES = [
  BROWSER_OPEN_TOOL_NAME,
  BROWSER_ACT_TOOL_NAME,
  BROWSER_READ_TOOL_NAME,
  BROWSER_SCREENSHOT_TOOL_NAME,
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

/** Whether a harness's bare tool name, prefix removed, is one of the browser's. */
export function isBrowserToolName(name: string): name is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(name);
}

/** Starting values; each is enforced in the bridge. */
export const BROWSER_LIMITS = {
  /** Browser tool calls in one run. */
  callsPerRun: 200,
  /** How long one call waits for a page before it answers "still loading". */
  callWaitMs: 20_000,
  /** Open tabs. */
  tabs: 5,
  /** Actions in one `browser_act` call. */
  actionsPerCall: 10,
  /** Characters of a snapshot or of page text one answer carries. */
  textChars: 16_000,
  /** The last console lines or failed requests one answer carries, and their characters. */
  logLines: 50,
  logChars: 8_000,
  /** Pictures saved in one run. */
  picturesSavedPerRun: 40,
  /** Pictures handed to the model in one run; later ones are saved and described in words. */
  picturesShownPerRun: 15,
  pictureMaxWidth: 1280,
  pictureMaxHeight: 2000,
  pictureMaxBytes: 1024 * 1024,
  jpegQuality: 80,
  /** A caption's characters; the clients show it as plain text. */
  captionChars: 200,
  /** With no tool call for this long, the bridge stops the browser. */
  idleStopMs: 10 * 60 * 1000,
} as const;

/** The only content type a picture has. */
export const SCREENSHOT_CONTENT_TYPE = "image/jpeg";

/** The first line of a `browser_screenshot` answer that saved a picture, before the artifact id. */
export const SCREENSHOT_LINE_PREFIX = "Screenshot saved as artifact ";

/** An artifact id the bridge makes: a UUID, or the test doubles' shorter ids. */
const ARTIFACT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The answer's first line for a saved picture. */
export function screenshotLine(artifactId: string): string {
  return `${SCREENSHOT_LINE_PREFIX}${artifactId}.`;
}

/** The artifact a `browser_screenshot` answer names on its first line, or null. */
export function screenshotArtifactIdOf(answer: string): string | null {
  const first = answer.split("\n", 1)[0] as string;
  if (!first.startsWith(SCREENSHOT_LINE_PREFIX) || !first.endsWith(".")) {
    return null;
  }
  const id = first.slice(SCREENSHOT_LINE_PREFIX.length, -1);
  return ARTIFACT_ID.test(id) ? id : null;
}

/** JPEG's start-of-image marker: what the Worker checks before it serves a picture inline. */
export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}
