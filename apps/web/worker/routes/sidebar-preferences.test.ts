import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import { DEFAULT_SIDEBAR_PREFERENCES, SIDEBAR_LIMITS } from "../sidebar/preferences";
import { createClerkDouble } from "../test/clerk-double";
import {
  handleSidebarPreferences,
  MAX_SIDEBAR_PREFERENCES_BODY_BYTES,
  matchSidebarPreferencesRoute,
} from "./sidebar-preferences";

const ORIGIN = "https://oncue.example.com";
const PATH = "/api/sidebar-preferences";
const NOW = "2026-11-22T00:00:00.000Z";
const LATER = "2026-11-22T00:05:00.000Z";

const FULL = {
  folderOrder: ["octo/zeta", "octo/alpha"],
  collapsedFolders: ["octo/alpha"],
  folderSort: "manual",
  sessionSort: "newest",
  showWorking: false,
  showArchived: true,
  pins: ["sess_2", "sess_1"],
};

async function setup(subject: string) {
  const double = await createClerkDouble();
  const routeEnv = {
    ...env,
    CLERK_JWT_KEY: double.jwtKey,
    ONCUE_USER_ALLOWLIST: subject,
    ONCUE_ENV: "hosted",
  } as unknown as Env;
  const cache = createAllowlistCache();
  const clock = { now: NOW };
  async function call(method: string, body?: unknown, headers: Record<string, string> = {}) {
    const authed = await double.requestAs(subject, `${ORIGIN}${PATH}`);
    const route = matchSidebarPreferencesRoute(PATH, method);
    if (route === null) {
      throw new Error(`no route for ${method} ${PATH}`);
    }
    return handleSidebarPreferences(
      route,
      new Request(`${ORIGIN}${PATH}`, {
        method,
        headers: {
          cookie: authed.headers.get("cookie") ?? "",
          "content-type": "application/json",
          ...headers,
        },
        body: body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body),
      }),
      routeEnv,
      cache,
      () => clock.now,
    );
  }
  const read = async () => (await call("GET")).json();
  const put = (preferences: unknown) => call("PUT", { preferences });
  return {
    workspaceId: await deriveWorkspaceId(subject),
    call,
    read,
    put,
    clock,
    routeEnv,
    cache,
    double,
  };
}

function storedRow(workspaceId: string) {
  return env.DB.prepare(
    "SELECT preferences, updated_at FROM sidebar_preferences WHERE workspace_id = ?",
  )
    .bind(workspaceId)
    .first<{ preferences: string; updated_at: string }>();
}

/** `count` distinct strings of exactly `chars` characters. */
function distinct(count: number, chars: number): string[] {
  return Array.from({ length: count }, (_, index) => String(index).padStart(chars, "x"));
}

describe("matchSidebarPreferencesRoute", () => {
  it("names the read and the replace and nothing else", () => {
    expect(matchSidebarPreferencesRoute(PATH, "GET")).toEqual({ kind: "read" });
    expect(matchSidebarPreferencesRoute(PATH, "PUT")).toEqual({ kind: "replace" });
    for (const [path, method] of [
      [PATH, "POST"],
      [PATH, "DELETE"],
      [PATH, "PATCH"],
      [PATH, "HEAD"],
      [`${PATH}/`, "GET"],
      [`${PATH}/pins`, "PUT"],
      ["/api/sidebar-preference", "GET"],
      ["/api/elsewhere", "GET"],
    ] as const) {
      expect(matchSidebarPreferencesRoute(path, method)).toBeNull();
    }
  });
});

describe("handleSidebarPreferences", () => {
  it("answers 401 without a session and 403 off the allowlist, and writes nothing", async () => {
    const { routeEnv, cache, double } = await setup("user_sbp_auth");
    for (const route of [{ kind: "read" }, { kind: "replace" }] as const) {
      const method = route.kind === "read" ? "GET" : "PUT";
      const body = route.kind === "read" ? null : JSON.stringify({ preferences: FULL });
      const anonymous = await handleSidebarPreferences(
        route,
        new Request(`${ORIGIN}${PATH}`, { method, body }),
        routeEnv,
        cache,
      );
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toEqual({ error: "unauthenticated" });

      const stranger = await double.requestAs("user_sbp_stranger", `${ORIGIN}${PATH}`);
      const refused = await handleSidebarPreferences(
        route,
        new Request(`${ORIGIN}${PATH}`, {
          method,
          body,
          headers: { cookie: stranger.headers.get("cookie") ?? "" },
        }),
        routeEnv,
        cache,
      );
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "not_allowlisted" });
    }
    for (const subject of ["user_sbp_auth", "user_sbp_stranger"]) {
      expect(await storedRow(await deriveWorkspaceId(subject))).toBeNull();
    }
  });

  it("reads the defaults for a workspace that never saved any, without writing a row", async () => {
    const { call, workspaceId } = await setup("user_sbp_new");
    const answer = await call("GET");
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });
    expect(await storedRow(workspaceId)).toBeNull();
  });

  it("saves the whole object and reads it back", async () => {
    const { put, read, workspaceId } = await setup("user_sbp_round");
    const saved = await put(FULL);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ preferences: FULL });
    expect(await read()).toEqual({ preferences: FULL });
    const row = await storedRow(workspaceId);
    expect(JSON.parse(row?.preferences ?? "null")).toEqual(FULL);
    expect(row?.updated_at).toBe(NOW);
  });

  it("stamps a save with the time it was made when no clock is passed", async () => {
    const { routeEnv, cache, double, workspaceId } = await setup("user_sbp_clock");
    const authed = await double.requestAs("user_sbp_clock", `${ORIGIN}${PATH}`);
    const before = Date.now();
    const saved = await handleSidebarPreferences(
      { kind: "replace" },
      new Request(`${ORIGIN}${PATH}`, {
        method: "PUT",
        headers: { cookie: authed.headers.get("cookie") ?? "" },
        body: JSON.stringify({ preferences: FULL }),
      }),
      routeEnv,
      cache,
    );
    expect(saved.status).toBe(200);
    const stamped = Date.parse((await storedRow(workspaceId))?.updated_at ?? "");
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });

  it("replaces rather than merges: a field left out of the next save is back at its default", async () => {
    const { put, read, clock, workspaceId } = await setup("user_sbp_replace");
    await put(FULL);
    clock.now = LATER;
    const saved = await put({ pins: ["sess_9"] });
    const expected = { preferences: { ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["sess_9"] } };
    expect(await saved.json()).toEqual(expected);
    expect(await read()).toEqual(expected);
    expect((await storedRow(workspaceId))?.updated_at).toBe(LATER);
  });

  it("gives every missing field its default", async () => {
    const { put, read } = await setup("user_sbp_empty");
    expect(await (await put({})).json()).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });
    expect(await read()).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });
  });

  it("drops unknown keys from the answer and from the stored row", async () => {
    const { call, read, workspaceId } = await setup("user_sbp_unknown");
    const saved = await call("PUT", {
      preferences: { ...FULL, theme: "dark", workspaceId: "ws_other" },
      workspaceId: "ws_other",
    });
    expect(await saved.json()).toEqual({ preferences: FULL });
    expect(await read()).toEqual({ preferences: FULL });
    const stored = (await storedRow(workspaceId))?.preferences ?? "";
    expect(stored).not.toContain("theme");
    expect(stored).not.toContain("ws_other");
  });

  it("removes duplicates, keeping the first of each", async () => {
    const { put, read } = await setup("user_sbp_dupes");
    const saved = await put({
      folderOrder: ["b/b", "a/a", "b/b", "c/c"],
      collapsedFolders: ["a/a", "a/a"],
      pins: ["sess_2", "sess_1", "sess_2"],
    });
    const expected = {
      preferences: {
        ...DEFAULT_SIDEBAR_PREFERENCES,
        folderOrder: ["b/b", "a/a", "c/c"],
        collapsedFolders: ["a/a"],
        pins: ["sess_2", "sess_1"],
      },
    };
    expect(await saved.json()).toEqual(expected);
    expect(await read()).toEqual(expected);
  });

  it("refuses a body that is not JSON, not an object, or has no preferences object", async () => {
    const { call, read, workspaceId } = await setup("user_sbp_body");
    const cases: Array<[unknown, string]> = [
      ["not json", "body"],
      ["", "body"],
      ["null", "body"],
      ["[]", "body"],
      ['"preferences"', "body"],
      ["7", "body"],
      [{}, "preferences"],
      [{ other: FULL }, "preferences"],
      [{ preferences: null }, "preferences"],
      [{ preferences: "x" }, "preferences"],
      [{ preferences: [FULL] }, "preferences"],
    ];
    for (const [body, reason] of cases) {
      const answer = await call("PUT", body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(await answer.json()).toEqual({ error: "invalid_request", reason });
    }
    expect(await read()).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });
    expect(await storedRow(workspaceId)).toBeNull();
  });

  it("refuses each field of the wrong type or over its bound, and keeps what was saved", async () => {
    const { put, read } = await setup("user_sbp_bad");
    await put(FULL);
    const { folders, folderChars, pins, pinChars } = SIDEBAR_LIMITS;
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ folderOrder: "a/a" }, "folder_order"],
      [{ folderOrder: null }, "folder_order"],
      [{ folderOrder: ["a/a", 7] }, "folder_order"],
      [{ folderOrder: [""] }, "folder_order"],
      [{ folderOrder: ["x".repeat(folderChars + 1)] }, "folder_order"],
      [{ folderOrder: distinct(folders + 1, 8) }, "folder_order"],
      [{ collapsedFolders: { 0: "a/a" } }, "collapsed_folders"],
      [{ collapsedFolders: [null] }, "collapsed_folders"],
      [{ collapsedFolders: [""] }, "collapsed_folders"],
      [{ collapsedFolders: ["x".repeat(folderChars + 1)] }, "collapsed_folders"],
      [{ collapsedFolders: distinct(folders + 1, 8) }, "collapsed_folders"],
      [{ folderSort: "newest" }, "folder_sort"],
      [{ folderSort: 1 }, "folder_sort"],
      [{ sessionSort: "manual" }, "session_sort"],
      [{ sessionSort: null }, "session_sort"],
      [{ showWorking: "true" }, "show_working"],
      [{ showWorking: 1 }, "show_working"],
      [{ showArchived: "false" }, "show_archived"],
      [{ showArchived: null }, "show_archived"],
      [{ pins: "sess_1" }, "pins"],
      [{ pins: [["sess_1"]] }, "pins"],
      [{ pins: [""] }, "pins"],
      [{ pins: ["x".repeat(pinChars + 1)] }, "pins"],
      [{ pins: distinct(pins + 1, 8) }, "pins"],
    ];
    for (const [preferences, reason] of cases) {
      // The rest of the object is valid, so only the one field can be the cause.
      const answer = await put({ ...FULL, ...preferences });
      expect(answer.status, JSON.stringify(preferences).slice(0, 60)).toBe(400);
      expect(await answer.json()).toEqual({ error: "invalid_request", reason });
    }
    expect(await read()).toEqual({ preferences: FULL });
  });

  it("accepts every list at its bound, which fits under the body cap", async () => {
    const { put, read } = await setup("user_sbp_bound");
    const folders = distinct(SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars);
    const largest = {
      ...FULL,
      folderOrder: folders,
      collapsedFolders: folders,
      pins: distinct(SIDEBAR_LIMITS.pins, SIDEBAR_LIMITS.pinChars),
    };
    expect(JSON.stringify({ preferences: largest }).length).toBeLessThan(
      MAX_SIDEBAR_PREFERENCES_BODY_BYTES,
    );
    const saved = await put(largest);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ preferences: largest });
    expect(await read()).toEqual({ preferences: largest });
  });

  it("refuses a body over the cap, whether or not it declares its length", async () => {
    const { call, read } = await setup("user_sbp_large");
    const declared = await call(
      "PUT",
      { preferences: FULL },
      { "content-length": String(MAX_SIDEBAR_PREFERENCES_BODY_BYTES + 1) },
    );
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: "too_large" });

    const undeclared = await call(
      "PUT",
      JSON.stringify({
        preferences: FULL,
        padding: "x".repeat(MAX_SIDEBAR_PREFERENCES_BODY_BYTES),
      }),
    );
    expect(undeclared.status).toBe(413);
    expect(await undeclared.json()).toEqual({ error: "too_large" });
    expect(await read()).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });
  });

  it("keeps each workspace's preferences to itself", async () => {
    const first = await setup("user_sbp_first");
    const second = await setup("user_sbp_second");
    await first.put(FULL);
    expect(await second.read()).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });

    const theirs = { ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["sess_second"], folderSort: "name" };
    expect(await (await second.put(theirs)).json()).toEqual({ preferences: theirs });
    expect(await first.read()).toEqual({ preferences: FULL });
    expect(await second.read()).toEqual({ preferences: theirs });
    expect(JSON.parse((await storedRow(first.workspaceId))?.preferences ?? "null")).toEqual(FULL);
    expect(JSON.parse((await storedRow(second.workspaceId))?.preferences ?? "null")).toEqual(
      theirs,
    );
  });

  it("reads a stored row it cannot parse as the defaults, and saves over it", async () => {
    const { read, put, workspaceId } = await setup("user_sbp_corrupt");
    // The first read registers the workspace, which the row's foreign key needs.
    await read();
    const store = (preferences: string) =>
      env.DB.prepare(
        `INSERT INTO sidebar_preferences (workspace_id, preferences, updated_at) VALUES (?,?,?)
         ON CONFLICT (workspace_id) DO UPDATE SET preferences = excluded.preferences`,
      )
        .bind(workspaceId, preferences, NOW)
        .run();
    for (const corrupt of ["", "not json", "{", "null", "[]", "7"]) {
      await store(corrupt);
      const answer = await read();
      expect(answer, corrupt).toEqual({ preferences: DEFAULT_SIDEBAR_PREFERENCES });
    }

    await store(
      JSON.stringify({ folderSort: "sideways", pins: ["sess_1"], showWorking: 0, legacy: true }),
    );
    expect(await read()).toEqual({
      preferences: { ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["sess_1"] },
    });

    expect((await put(FULL)).status).toBe(200);
    expect(await read()).toEqual({ preferences: FULL });
  });
});
