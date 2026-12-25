import { RUNTIME_IDS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { MODEL_PROVIDERS } from "./api/setup";
import {
  BRAND_MARK_IDS,
  BRAND_MARK_SHAPE,
  BRAND_MARKS,
  HARNESS_BRAND_MARK,
  NEUTRAL_MARKS,
  PLAIN_HARNESS_MARK_PATH,
  PROVIDER_BRAND_MARK,
  PROVIDER_MARK_PATH,
  SERVICE_MARK_PATH,
} from "./brand-marks";

describe("brand marks", () => {
  it("gives every shape a four-number viewBox and paths that start with a move", () => {
    for (const mark of Object.values(NEUTRAL_MARKS)) {
      const box = mark.viewBox.split(" ").map(Number);
      expect(box).toHaveLength(4);
      expect(box.every((value) => Number.isFinite(value))).toBe(true);
      for (const path of mark.paths) {
        expect(path.d).toMatch(/^M/);
      }
    }
    expect(NEUTRAL_MARKS.harness.paths).toEqual([{ d: PLAIN_HARNESS_MARK_PATH }]);
    expect(NEUTRAL_MARKS.provider.paths).toEqual([{ d: PROVIDER_MARK_PATH }]);
    expect(NEUTRAL_MARKS.service.paths).toEqual([{ d: SERVICE_MARK_PATH }]);
  });

  it("draws every mark as one of OnCue's own shapes, and no third party's logo", () => {
    for (const id of BRAND_MARK_IDS) {
      const mark = BRAND_MARKS[id];
      expect(mark).toBe(NEUTRAL_MARKS[BRAND_MARK_SHAPE[id]]);
      expect(mark.shape).toBe(BRAND_MARK_SHAPE[id]);
    }
    expect(new Set(Object.values(BRAND_MARKS)).size).toBe(Object.keys(NEUTRAL_MARKS).length);
  });

  it("gives harnesses the terminal, providers the disc, and services the tile", () => {
    for (const id of RUNTIME_IDS) {
      expect(BRAND_MARK_SHAPE[HARNESS_BRAND_MARK[id]]).toBe("harness");
    }
    expect(BRAND_MARK_SHAPE["plain-harness"]).toBe("harness");
    for (const provider of MODEL_PROVIDERS) {
      expect(BRAND_MARK_SHAPE[PROVIDER_BRAND_MARK[provider]]).toBe("provider");
    }
    expect(BRAND_MARK_SHAPE.provider).toBe("provider");
    for (const id of ["github", "modal", "notion"] as const) {
      expect(BRAND_MARK_SHAPE[id]).toBe("service");
    }
  });

  it("maps each harness and provider to its own id", () => {
    expect(HARNESS_BRAND_MARK).toEqual({
      opencode: "opencode",
      codex: "codex",
      pi: "pi",
      claude: "claude",
      antigravity: "antigravity",
    });
    expect(PROVIDER_BRAND_MARK).toEqual({
      anthropic: "anthropic",
      openai: "openai",
      google: "google",
      xai: "xai",
      meta: "meta",
    });
  });
});
