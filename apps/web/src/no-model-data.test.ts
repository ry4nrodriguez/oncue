/**
 * The browser app reads prices from the Worker and never bundles the model
 * data, so a tab left open is never the copy that is out of date. Only the
 * Worker imports `@oncue/models`.
 */
import { describe, expect, it } from "vitest";

const SOURCES = import.meta.glob<string>(["./**/*.{ts,tsx}", "!./**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const MODEL_IMPORT = /from\s+["']@oncue\/models(\/[^"']*)?["']|import\(\s*["']@oncue\/models/;

describe("the browser app's source", () => {
  it("imports nothing from the model data", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(50);
    const importers = Object.entries(SOURCES)
      .filter(([, text]) => MODEL_IMPORT.test(text))
      .map(([path]) => path);
    expect(importers).toEqual([]);
  });

  it("would catch a static or a dynamic import", () => {
    expect(MODEL_IMPORT.test('import { MODEL_ENTRIES } from "@oncue/models";')).toBe(true);
    expect(MODEL_IMPORT.test('const m = await import("@oncue/models");')).toBe(true);
    expect(MODEL_IMPORT.test('import { costOf } from "@oncue/client";')).toBe(false);
  });
});
