import { describe, expect, it } from "vitest";
import {
  BROWSER_TOOL_NAMES,
  isBrowserToolName,
  isJpeg,
  SCREENSHOT_LINE_PREFIX,
  screenshotArtifactIdOf,
  screenshotLine,
} from "./browser";

describe("browser tool names", () => {
  it("knows its four tools and nothing else", () => {
    for (const name of BROWSER_TOOL_NAMES) {
      expect(isBrowserToolName(name)).toBe(true);
    }
    expect(isBrowserToolName("oncue_browser_open")).toBe(false);
    expect(isBrowserToolName("preview_start")).toBe(false);
  });
});

describe("the screenshot line", () => {
  it("round-trips an artifact id", () => {
    const answer = `${screenshotLine("3f0c2a1e-1b2c-4d5e-8f90-0123456789ab")}\n{"action":"screenshot"}`;
    expect(screenshotArtifactIdOf(answer)).toBe("3f0c2a1e-1b2c-4d5e-8f90-0123456789ab");
  });

  it.each([
    ["another first line", "Not saved: the run's picture limit is reached."],
    ["the line on a later line", `ok\n${screenshotLine("art_1")}`],
    ["no closing full stop", `${SCREENSHOT_LINE_PREFIX}art_1`],
    ["an id with a slash", `${SCREENSHOT_LINE_PREFIX}../x.`],
    ["an empty id", `${SCREENSHOT_LINE_PREFIX}.`],
    ["an id longer than any OnCue makes", `${SCREENSHOT_LINE_PREFIX}${"a".repeat(65)}.`],
  ])("reads no id from %s", (_name, answer) => {
    expect(screenshotArtifactIdOf(answer)).toBeNull();
  });
});

describe("isJpeg", () => {
  it("accepts JPEG's start-of-image marker and nothing shorter or different", () => {
    expect(isJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(isJpeg(new Uint8Array([0xff, 0xd8]))).toBe(false);
    expect(isJpeg(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(isJpeg(new Uint8Array([0xff, 0xd9, 0xff]))).toBe(false);
    expect(isJpeg(new Uint8Array([0xff, 0xd8, 0x00]))).toBe(false);
  });
});
