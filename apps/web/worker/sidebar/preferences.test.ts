import { describe, expect, it } from "vitest";
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  normaliseSidebarPreferences,
  readStoredSidebarPreferences,
  SIDEBAR_LIMITS,
  type SidebarPreferences,
} from "./preferences";

const FULL: SidebarPreferences = {
  folderOrder: ["octo/zeta", "octo/alpha"],
  collapsedFolders: ["octo/alpha"],
  folderSort: "manual",
  sessionSort: "newest",
  showWorking: false,
  showArchived: true,
  pins: ["sess_2", "sess_1"],
};

/** `count` distinct strings of exactly `chars` characters. */
function distinct(count: number, chars: number): string[] {
  return Array.from({ length: count }, (_, index) => String(index).padStart(chars, "x"));
}

function refusal(input: unknown): string | null {
  const result = normaliseSidebarPreferences(input);
  return result.ok ? null : result.reason;
}

describe("DEFAULT_SIDEBAR_PREFERENCES", () => {
  it("is the documented defaults", () => {
    expect(DEFAULT_SIDEBAR_PREFERENCES).toEqual({
      folderOrder: [],
      collapsedFolders: [],
      folderSort: "last_active",
      sessionSort: "last_active",
      showWorking: true,
      showArchived: false,
      pins: [],
    });
  });
});

describe("normaliseSidebarPreferences", () => {
  it("refuses anything that is not an object", () => {
    for (const input of [undefined, null, "x", 3, true, [], [FULL]]) {
      expect(normaliseSidebarPreferences(input)).toEqual({ ok: false, reason: "preferences" });
    }
  });

  it("gives every missing field its default", () => {
    expect(normaliseSidebarPreferences({})).toEqual({
      ok: true,
      preferences: DEFAULT_SIDEBAR_PREFERENCES,
    });
    expect(normaliseSidebarPreferences({ showArchived: true, pins: ["sess_1"] })).toEqual({
      ok: true,
      preferences: { ...DEFAULT_SIDEBAR_PREFERENCES, showArchived: true, pins: ["sess_1"] },
    });
  });

  it("keeps a complete object as it is", () => {
    expect(normaliseSidebarPreferences(FULL)).toEqual({ ok: true, preferences: FULL });
  });

  it("accepts every sort value", () => {
    for (const folderSort of ["manual", "last_active", "name"]) {
      expect(normaliseSidebarPreferences({ folderSort })).toMatchObject({
        ok: true,
        preferences: { folderSort },
      });
    }
    for (const sessionSort of ["last_active", "newest", "name"]) {
      expect(normaliseSidebarPreferences({ sessionSort })).toMatchObject({
        ok: true,
        preferences: { sessionSort },
      });
    }
  });

  it("drops unknown keys", () => {
    // Parsed, as a request body is: `__proto__` arrives as a key of its own.
    const sent: unknown = Object.assign(
      JSON.parse('{"theme":"dark","workspaceId":"ws_other","__proto__":{"showWorking":"yes"}}'),
      FULL,
    );
    const result = normaliseSidebarPreferences(sent);
    expect(result).toEqual({ ok: true, preferences: FULL });
    expect(result.ok && Object.keys(result.preferences).sort()).toEqual(Object.keys(FULL).sort());
  });

  it("reads no inherited key", () => {
    expect(normaliseSidebarPreferences(Object.create({ showWorking: "yes", pins: 7 }))).toEqual({
      ok: true,
      preferences: DEFAULT_SIDEBAR_PREFERENCES,
    });
  });

  it("removes duplicates, keeping the first of each", () => {
    expect(
      normaliseSidebarPreferences({
        folderOrder: ["b/b", "a/a", "b/b", "c/c", "a/a"],
        collapsedFolders: ["a/a", "a/a"],
        pins: ["sess_2", "sess_1", "sess_2"],
      }),
    ).toMatchObject({
      ok: true,
      preferences: {
        folderOrder: ["b/b", "a/a", "c/c"],
        collapsedFolders: ["a/a"],
        pins: ["sess_2", "sess_1"],
      },
    });
  });

  it("treats strings that differ only by case or spacing as different", () => {
    expect(normaliseSidebarPreferences({ folderOrder: ["a/a", "A/a", " a/a"] })).toMatchObject({
      ok: true,
      preferences: { folderOrder: ["a/a", "A/a", " a/a"] },
    });
  });

  it("accepts each list at its bound", () => {
    const folders = distinct(SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars);
    const pins = distinct(SIDEBAR_LIMITS.pins, SIDEBAR_LIMITS.pinChars);
    expect(
      normaliseSidebarPreferences({ folderOrder: folders, collapsedFolders: folders, pins }),
    ).toEqual({
      ok: true,
      preferences: {
        ...DEFAULT_SIDEBAR_PREFERENCES,
        folderOrder: folders,
        collapsedFolders: folders,
        pins,
      },
    });
  });

  it("refuses a list that is not one, is over its bound, or holds a bad entry", () => {
    const lists = [
      ["folderOrder", "folder_order", SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars],
      ["collapsedFolders", "collapsed_folders", SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars],
      ["pins", "pins", SIDEBAR_LIMITS.pins, SIDEBAR_LIMITS.pinChars],
    ] as const;
    for (const [field, reason, maxEntries, maxChars] of lists) {
      const bad: unknown[] = [
        null,
        "a/a",
        7,
        true,
        { 0: "a/a", length: 1 },
        distinct(maxEntries + 1, 8),
        // Over the bound even when every entry is the same: the bound is on what was sent.
        Array.from({ length: maxEntries + 1 }, () => "a/a"),
        ["a/a", 7],
        ["a/a", null],
        ["a/a", ["b/b"]],
        ["a/a", ""],
        ["a/a", "x".repeat(maxChars + 1)],
      ];
      for (const value of bad) {
        expect(
          refusal({ [field]: value }),
          `${field}: ${JSON.stringify(value)?.slice(0, 40)}`,
        ).toBe(reason);
      }
    }
  });

  it("refuses a sort that is not one of its values", () => {
    for (const value of ["sideways", "", "Manual", "newest", 1, null, true, ["manual"]]) {
      expect(refusal({ folderSort: value })).toBe("folder_sort");
    }
    for (const value of ["sideways", "", "Newest", "manual", 1, null, false, ["newest"]]) {
      expect(refusal({ sessionSort: value })).toBe("session_sort");
    }
  });

  it("refuses a flag that is not a boolean", () => {
    for (const value of ["true", 1, 0, null, [], {}]) {
      expect(refusal({ showWorking: value })).toBe("show_working");
      expect(refusal({ showArchived: value })).toBe("show_archived");
    }
  });

  it("names the first refused field when several are wrong", () => {
    expect(refusal({ pins: "x", showWorking: 1, folderSort: "sideways" })).toBe("folder_sort");
    expect(refusal({ pins: "x", showWorking: 1 })).toBe("show_working");
  });
});

describe("readStoredSidebarPreferences", () => {
  it("reads what the normaliser wrote", () => {
    expect(readStoredSidebarPreferences(JSON.stringify(FULL))).toEqual(FULL);
  });

  it("reads a value that is not a string, not JSON, or not an object as the defaults", () => {
    for (const stored of [
      undefined,
      null,
      42,
      new Uint8Array([1, 2]),
      "",
      "not json",
      "{",
      "null",
      "[]",
      '"manual"',
      "7",
    ]) {
      expect(readStoredSidebarPreferences(stored)).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
    }
  });

  it("reads an older shape, with the default for each missing field", () => {
    expect(readStoredSidebarPreferences('{"pins":["sess_1"]}')).toEqual({
      ...DEFAULT_SIDEBAR_PREFERENCES,
      pins: ["sess_1"],
    });
  });

  it("keeps the valid fields of a row and defaults the invalid ones, never failing", () => {
    expect(
      readStoredSidebarPreferences(
        JSON.stringify({
          folderOrder: ["a/a", 7],
          collapsedFolders: ["a/a", "a/a"],
          folderSort: "sideways",
          sessionSort: "name",
          showWorking: "no",
          showArchived: true,
          pins: distinct(SIDEBAR_LIMITS.pins + 1, 8),
          somethingNewer: { nested: true },
        }),
      ),
    ).toEqual({
      folderOrder: [],
      collapsedFolders: ["a/a"],
      folderSort: "last_active",
      sessionSort: "name",
      showWorking: true,
      showArchived: true,
      pins: [],
    });
  });
});
