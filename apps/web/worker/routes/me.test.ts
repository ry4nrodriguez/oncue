import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { PROVIDER_IDS } from "../broker/providers/adapter";
import {
  deriveInstallationRowId,
  insertOrUpdateInstallation,
  setInstallationStatusByRowId,
} from "../github/store";
import { createClerkDouble } from "../test/clerk-double";
import { githubLoginOf, handleMe, modelCatalog, retiredModelCatalog, withRuntimes } from "./me";

const url = "https://oncue.example/api/me";

function envWith(overrides: {
  CLERK_JWT_KEY?: string;
  ONCUE_USER_ALLOWLIST?: string;
  ONCUE_ENV?: string;
}): Env {
  return { ...env, ...overrides } as unknown as Env;
}

describe("handleMe", () => {
  it("returns 401 for an unauthenticated request", async () => {
    const response = await handleMe(new Request(url), env, createAllowlistCache());
    expect(response.status).toBe(401);
  });

  it("returns 403 with no clerkSubject in the hosted environment", async () => {
    const double = await createClerkDouble();
    const request = await double.requestAs("user_blocked_hosted", url);

    const response = await handleMe(
      request,
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: "someone_else",
        ONCUE_ENV: "hosted" as unknown as Env["ONCUE_ENV"],
      }),
      createAllowlistCache(),
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "not_allowlisted" });
  });

  it("returns 403 with the caller's own Clerk subject locally", async () => {
    const double = await createClerkDouble();
    const request = await double.requestAs("user_blocked_local", url);

    const response = await handleMe(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "someone_else" }),
      createAllowlistCache(),
    );

    expect(response.status).toBe(403);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "not_allowlisted", clerkSubject: "user_blocked_local" });
  });

  it("registers on first use and returns the internal user and workspace ids", async () => {
    const subject = "user_me_allowed";
    const double = await createClerkDouble();
    const request = await double.requestAs(subject, url);

    const response = await handleMe(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      createAllowlistCache(),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      userId: string;
      workspaceId: string;
      setup: unknown;
    };
    expect(body.userId).toMatch(/^usr_/);
    expect(body.workspaceId).toMatch(/^wsp_/);
    // A brand-new workspace has no GitHub installation, so setup asks for that
    // first (record 13).
    expect(body.setup).toEqual({ kind: "connect_github", installUrl: null });
    // Nor anyone whose GitHub picture a client could show.
    expect((body as { github?: unknown }).github).toBeNull();
  });

  it("hands the image warm to the caller to run after the response", async () => {
    const subject = "user_me_warm";
    const double = await createClerkDouble();
    const request = await double.requestAs(subject, url);
    const deferred: Promise<unknown>[] = [];

    const response = await handleMe(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      createAllowlistCache(),
      (work) => deferred.push(work),
    );

    expect(response.status).toBe(200);
    expect(deferred).toHaveLength(1);
    // No controller is configured here, so there is nothing to warm.
    await expect(Promise.all(deferred)).resolves.toEqual([undefined]);
  });
});

describe("withRuntimes", () => {
  it("adds the allowed harnesses to a ready workspace, and leaves any other state alone", () => {
    const ready = { kind: "ready", repositories: [], modelConnections: [] };
    expect(withRuntimes(ready, undefined)).toEqual({
      ...ready,
      catalog: modelCatalog(),
      retiredModels: retiredModelCatalog(),
      runtimes: [
        {
          id: "opencode",
          name: "OpenCode",
          providers: ["anthropic", "openai", "google", "xai", "meta"],
          images: true,
          holdsToolCalls: true,
        },
      ],
    });
    expect(withRuntimes(ready, "not-carried")).toEqual({
      ...ready,
      runtimes: [],
      catalog: modelCatalog(),
      retiredModels: retiredModelCatalog(),
    });
    // Every provider's models ride along, whichever keys the workspace has.
    expect(Object.keys(modelCatalog()).sort()).toEqual([...PROVIDER_IDS].sort());
    expect(modelCatalog().google.map((spec) => spec.modelId)).toContain("gemini-4-hydrogen");
    expect(modelCatalog().openai.map((spec) => spec.modelId)).toContain("gpt-6-sol");
    const connect = { kind: "connect_github", installUrl: null };
    expect(withRuntimes(connect, undefined)).toBe(connect);
  });
});

describe("githubLoginOf", () => {
  const NOW = "2026-12-01T00:00:00.000Z";
  async function workspace(id: string): Promise<void> {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user (id, status, created_at, updated_at)
         VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING`,
      ).bind(`usr_${id}`, NOW, NOW),
      env.DB.prepare(
        `INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at)
         VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING`,
      ).bind(id, `usr_${id}`, NOW, NOW),
    ]);
  }
  async function install(workspaceId: string, githubInstallationId: number, login: string) {
    const installationRowId = await deriveInstallationRowId(workspaceId, githubInstallationId);
    await insertOrUpdateInstallation(env.DB, {
      installationRowId,
      workspaceId,
      githubInstallationId,
      githubUserId: githubInstallationId,
      githubUserLogin: login,
      accountLogin: `${login}-org`,
      accountType: "Organization",
      sealedUserToken: "oncue1.1.usernonce.usercipher",
      sealedRefreshToken: "oncue1.1.refreshnonce.refreshcipher",
      userTokenExpiresAt: "2026-12-05T08:00:00.000Z",
      refreshTokenExpiresAt: "2027-06-05T00:00:00.000Z",
      now: NOW,
    });
    return installationRowId;
  }

  it("names the GitHub user who connected a working installation, not the account it is on", async () => {
    await workspace("wsp_me_login");
    await install("wsp_me_login", 9101, "mona");
    expect(await githubLoginOf(env.DB, "wsp_me_login")).toEqual({ login: "mona" });
  });

  it("names nobody when no installation works", async () => {
    await workspace("wsp_me_suspended");
    const row = await install("wsp_me_suspended", 9102, "hubot");
    await setInstallationStatusByRowId(env.DB, row, "suspended", NOW);
    expect(await githubLoginOf(env.DB, "wsp_me_suspended")).toBeNull();
    await workspace("wsp_me_none");
    expect(await githubLoginOf(env.DB, "wsp_me_none")).toBeNull();
  });

  it("names nobody for an installation stored before the login was kept", async () => {
    await workspace("wsp_me_old_row");
    const row = await install("wsp_me_old_row", 9103, "octo");
    await env.DB.prepare(
      "UPDATE github_installation SET github_user_login = NULL WHERE installation_row_id = ?",
    )
      .bind(row)
      .run();
    expect(await githubLoginOf(env.DB, "wsp_me_old_row")).toBeNull();
  });
});

describe("the catalogs a client is sent", () => {
  it("offers no retired model, and sends the retired ones apart for old usage", () => {
    const offered = Object.values(modelCatalog()).flat();
    const retired = Object.values(retiredModelCatalog()).flat();
    expect(offered.every((spec) => spec.status !== "history_only")).toBe(true);
    expect(retired.map((spec) => spec.modelId)).toEqual(["claude-sonnet-4-5-20250929"]);
    expect(retired.every((spec) => spec.status === "history_only")).toBe(true);
  });
});
