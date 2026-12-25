import { describe, expect, it } from "vitest";
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  parseSidebarPreferences,
  parseSidebarPreferencesResponse,
  SIDEBAR_LIMITS,
} from "./sidebar-preferences";

describe("parseSidebarPreferences", () => {
  it("reads every field", () => {
    const preferences = {
      folderOrder: ["acme/widgets", "acme/gears"],
      collapsedFolders: ["acme/gears"],
      folderSort: "manual",
      sessionSort: "name",
      showWorking: false,
      showArchived: true,
      pins: ["sess_1"],
    };
    expect(parseSidebarPreferences(preferences)).toEqual(preferences);
  });

  it("gives anything missing or unreadable its default, so older and newer copies both read", () => {
    expect(parseSidebarPreferences(null)).toBe(DEFAULT_SIDEBAR_PREFERENCES);
    expect(parseSidebarPreferences({})).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
    expect(
      parseSidebarPreferences({
        folderOrder: "acme/widgets",
        folderSort: "alphabetical",
        sessionSort: 3,
        showWorking: "yes",
        showArchived: null,
        extra: true,
      }),
    ).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
  });

  it("keeps a list's strings once each, within the Worker's bounds", () => {
    const long = "x".repeat(SIDEBAR_LIMITS.folderChars + 1);
    expect(
      parseSidebarPreferences({ folderOrder: ["a", "a", "", long, 7, "b"] }).folderOrder,
    ).toEqual(["a", "b"]);
    const pins = Array.from({ length: SIDEBAR_LIMITS.pins + 5 }, (_, index) => `sess_${index}`);
    expect(parseSidebarPreferences({ pins }).pins).toHaveLength(SIDEBAR_LIMITS.pins);
  });
});

describe("parseSidebarPreferencesResponse", () => {
  it("reads the preferences from a 200 answer", () => {
    expect(parseSidebarPreferencesResponse(200, { preferences: { showWorking: false } })).toEqual({
      kind: "read",
      preferences: { ...DEFAULT_SIDEBAR_PREFERENCES, showWorking: false },
    });
  });

  it("is unavailable on any other answer, so the device's own copy stands", () => {
    expect(parseSidebarPreferencesResponse(404, { preferences: {} })).toEqual({
      kind: "unavailable",
    });
    expect(parseSidebarPreferencesResponse(200, null)).toEqual({ kind: "unavailable" });
    expect(parseSidebarPreferencesResponse(200, { preferences: "all" })).toEqual({
      kind: "unavailable",
    });
  });
});
