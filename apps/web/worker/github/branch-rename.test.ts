// Record 07: renaming a session's pushed branch on GitHub, with the token
// minted and revoked through the GitHub double and the rename call itself
// answered by a fake, since the double does not model the endpoint and no test
// calls GitHub.

import { beforeAll, describe, expect, it } from "vitest";
import { createGitHubDouble, type GitHubDouble } from "../test/github-double";
import type { GitHubAppDeps } from "./app";
import { type BranchRenameInput, renameSessionBranch } from "./branch-rename";

const INSTALLATION_ID = 9001;
const REPO = { id: 501, fullName: "acme/widgets", defaultBranch: "main" };

let privateKeyPem = "";

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  let binary = "";
  for (const byte of der) {
    binary += String.fromCharCode(byte);
  }
  const lines = btoa(binary).match(/.{1,64}/g) ?? [];
  privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
});

function seeded(): GitHubDouble {
  return createGitHubDouble({
    installations: [
      {
        installationId: INSTALLATION_ID,
        account: { login: "acme", type: "Organization" },
        appSlug: "oncue",
        visibleToUserIds: [],
      },
    ],
    repositoriesByInstallation: { [INSTALLATION_ID]: [REPO] },
  });
}

interface RenameCall {
  readonly path: string;
  readonly body: unknown;
  readonly authorization: string | null;
}

/** The double for the token's mint and revocation; `answer` for the rename call alone. */
function withRename(
  double: GitHubDouble,
  answer: () => Promise<Response>,
): { readonly fetchImpl: typeof fetch; readonly renames: RenameCall[] } {
  const renames: RenameCall[] = [];
  const fetchImpl: typeof fetch = async (request, init) => {
    const url = new URL(typeof request === "string" ? request : request.toString());
    if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith("/rename")) {
      renames.push({
        path: url.pathname,
        body: JSON.parse(String(init?.body)),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return answer();
    }
    return double.fetchImpl(request, init);
  };
  return { fetchImpl, renames };
}

function deps(fetchImpl: typeof fetch): GitHubAppDeps {
  return {
    fetchImpl,
    apiOrigin: "https://api.github.test",
    appId: "12345",
    privateKeyPem,
    now: () => Date.parse("2026-11-25T00:00:00.000Z"),
  };
}

const INPUT: BranchRenameInput = {
  installationId: INSTALLATION_ID,
  repositoryId: REPO.id,
  fullName: REPO.fullName,
  from: "oncue/fix-it-1a2b",
  to: "oncue/login-redirect-1a2b",
};

describe("renameSessionBranch", () => {
  it("renames under a contents: write token narrowed to the repository, and revokes it", async () => {
    const double = seeded();
    const { fetchImpl, renames } = withRename(double, async () =>
      Response.json({ name: INPUT.to }, { status: 201 }),
    );
    expect(await renameSessionBranch(deps(fetchImpl), INPUT)).toEqual({ kind: "renamed" });
    // Each segment of the old name is escaped in the path, and the new name is the body.
    expect(renames).toEqual([
      {
        path: "/repos/acme/widgets/branches/oncue/fix-it-1a2b/rename",
        body: { new_name: "oncue/login-redirect-1a2b" },
        authorization: expect.stringMatching(/^Bearer /),
      },
    ]);
    expect(double.calls.find((call) => call.tokenNarrowing !== undefined)?.tokenNarrowing).toEqual({
      repositoryIds: [REPO.id],
      permissions: { contents: "write" },
    });
    expect(double.calls.some((call) => call.tokenRevoked === true)).toBe(true);
  });

  it.each([403, 404, 422] as const)(
    "reads a %s as GitHub's plain refusal, and still revokes",
    async (status) => {
      const double = seeded();
      const { fetchImpl } = withRename(double, async () =>
        Response.json({ message: "no" }, { status }),
      );
      expect(await renameSessionBranch(deps(fetchImpl), INPUT)).toEqual({
        kind: "refused",
        status,
      });
      expect(double.calls.some((call) => call.tokenRevoked === true)).toBe(true);
    },
  );

  it("names the step for an answer GitHub does not document and for no answer at all", async () => {
    const down = seeded();
    const serverError = withRename(down, async () =>
      Response.json({ message: "Server Error" }, { status: 502 }),
    );
    expect(await renameSessionBranch(deps(serverError.fetchImpl), INPUT)).toEqual({
      kind: "failed",
      step: "rename",
      status: 502,
    });
    const unreachable = seeded();
    const transport = withRename(unreachable, () => Promise.reject(new TypeError("fetch failed")));
    expect(await renameSessionBranch(deps(transport.fetchImpl), INPUT)).toEqual({
      kind: "failed",
      step: "rename",
      status: null,
    });
    expect(unreachable.calls.some((call) => call.tokenRevoked === true)).toBe(true);
  });

  it("renames nothing when no token can be minted", async () => {
    const double = seeded();
    const { fetchImpl, renames } = withRename(double, async () =>
      Response.json({}, { status: 201 }),
    );
    const outcome = await renameSessionBranch(deps(fetchImpl), {
      ...INPUT,
      installationId: 404404,
    });
    expect(outcome).toMatchObject({ kind: "failed", step: "token" });
    expect(renames).toEqual([]);
  });

  it("asks GitHub nothing when the App's private key cannot sign, and names no status", async () => {
    const double = seeded();
    const { fetchImpl, renames } = withRename(double, async () =>
      Response.json({}, { status: 201 }),
    );
    const outcome = await renameSessionBranch(
      { ...deps(fetchImpl), privateKeyPem: "not a private key" },
      INPUT,
    );
    // Refused before any request, so there is no GitHub status to report.
    expect(outcome).toEqual({ kind: "failed", step: "token", status: null });
    expect(renames).toEqual([]);
    expect(double.calls).toEqual([]);
  });
});
