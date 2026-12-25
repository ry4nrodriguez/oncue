// Record 07: cleanup after a merged or closed pull request, end to end through
// the GitHub double with a real App JWT and a token minted and revoked
// through it.

import { beforeAll, describe, expect, it } from "vitest";
import { createGitHubDouble, type GitHubDouble } from "../test/github-double";
import type { GitHubAppDeps } from "./app";
import { type BranchCleanupInput, deleteSessionBranch } from "./branch-cleanup";

const INSTALLATION_ID = 9001;
const REPO = { id: 501, fullName: "acme/widgets", defaultBranch: "main" };
const PUSHED = "a".repeat(40);
const HIDDEN = "refs/oncue/checkpoints/sess_1";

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

/** The session's branch at what it pushed, its hidden ref, and its pull request, open. */
function seeded(): GitHubDouble {
  const double = createGitHubDouble({
    installations: [
      {
        installationId: INSTALLATION_ID,
        account: { login: "acme", type: "Organization" },
        appSlug: "oncue",
        visibleToUserIds: [],
      },
    ],
    repositoriesByInstallation: { [INSTALLATION_ID]: [REPO] },
    refsByRepository: { [REPO.fullName]: { main: "b".repeat(40), "oncue/task": PUSHED } },
    pullRequests: [
      {
        number: 7,
        fullName: REPO.fullName,
        title: "Add a health file",
        head: "oncue/task",
        base: "main",
        headSha: PUSHED,
        draft: true,
        state: "open",
        body: "",
      },
    ],
  });
  double.setHiddenRef(REPO.fullName, HIDDEN, "c".repeat(40));
  return double;
}

function deps(double: GitHubDouble, fetchImpl: typeof fetch = double.fetchImpl): GitHubAppDeps {
  return {
    fetchImpl,
    apiOrigin: "https://api.github.test",
    appId: "12345",
    privateKeyPem,
    now: () => Date.parse("2026-09-20T00:00:00.000Z"),
  };
}

function input(overrides: Partial<BranchCleanupInput> = {}): BranchCleanupInput {
  return {
    installationId: INSTALLATION_ID,
    repositoryId: REPO.id,
    fullName: REPO.fullName,
    branch: "oncue/task",
    pullNumber: 7,
    lastPushedSha: PUSHED,
    checkpointRef: HIDDEN,
    ...overrides,
  };
}

/** Answers the first request matching `method` and `path` with `answer`, and passes the rest through. */
function intercept(
  double: GitHubDouble,
  method: string,
  path: RegExp,
  answer: () => Promise<Response>,
): typeof fetch {
  let used = false;
  return async (request, init) => {
    const url = new URL(typeof request === "string" ? request : request.toString());
    if (!used && (init?.method ?? "GET") === method && path.test(url.pathname)) {
      used = true;
      return answer();
    }
    return double.fetchImpl(request, init);
  };
}

describe("deleteSessionBranch", () => {
  it("deletes the branch and the hidden ref once GitHub says the pull request is merged, with the token revoked", async () => {
    const double = seeded();
    double.finishPullRequest(REPO.fullName, 7, true);
    expect(await deleteSessionBranch(deps(double), input())).toEqual({
      kind: "deleted",
      branchDeleted: true,
      checkpointRefDeleted: true,
    });
    expect(double.branchNames(REPO.fullName)).not.toContain("oncue/task");
    expect(double.hiddenRefNames(REPO.fullName)).toEqual([]);
    expect(double.calls.some((call) => call.tokenRevoked === true)).toBe(true);
    expect(double.calls.find((call) => call.tokenNarrowing !== undefined)?.tokenNarrowing).toEqual({
      repositoryIds: [REPO.id],
      permissions: { contents: "write", pull_requests: "read" },
    });
  });

  it("deletes for a closed, unmerged pull request too, and says when GitHub had neither ref left", async () => {
    const double = seeded();
    double.finishPullRequest(REPO.fullName, 7, false);
    double.deleteRef(REPO.fullName, "oncue/task");
    const empty = seeded();
    empty.finishPullRequest(REPO.fullName, 7, false);
    expect(await deleteSessionBranch(deps(double), input())).toEqual({
      kind: "deleted",
      branchDeleted: false,
      checkpointRefDeleted: true,
    });
    expect(
      await deleteSessionBranch(
        deps(empty),
        input({ checkpointRef: "refs/oncue/checkpoints/none" }),
      ),
    ).toEqual({ kind: "deleted", branchDeleted: true, checkpointRefDeleted: false });
  });

  it("refuses an open pull request, the default branch, and a branch someone pushed to since", async () => {
    const open = seeded();
    expect(await deleteSessionBranch(deps(open), input())).toEqual({
      kind: "refused",
      reason: "pull_request_open",
    });
    expect(open.branchNames(REPO.fullName)).toContain("oncue/task");
    const merged = seeded();
    merged.finishPullRequest(REPO.fullName, 7, true);
    expect(await deleteSessionBranch(deps(merged), input({ branch: "main" }))).toEqual({
      kind: "refused",
      reason: "default_branch",
    });
    expect(
      await deleteSessionBranch(deps(merged), input({ lastPushedSha: "e".repeat(40) })),
    ).toEqual({ kind: "refused", reason: "branch_moved" });
    expect(merged.branchNames(REPO.fullName)).toContain("oncue/task");
  });

  it("names the step GitHub failed at, and deletes nothing it could not read", async () => {
    const missing = seeded();
    expect(await deleteSessionBranch(deps(missing), input({ pullNumber: 99 }))).toEqual({
      kind: "failed",
      step: "read",
      status: 404,
    });
    const noRepository = seeded();
    noRepository.finishPullRequest(REPO.fullName, 7, true);
    const repositoryDown = intercept(noRepository, "GET", /\/repos\/acme\/widgets$/, async () =>
      Response.json({ message: "Server Error" }, { status: 502 }),
    );
    expect(await deleteSessionBranch(deps(noRepository, repositoryDown), input())).toEqual({
      kind: "failed",
      step: "read",
      status: 502,
    });
    const refDown = seeded();
    refDown.finishPullRequest(REPO.fullName, 7, true);
    const refFails = intercept(refDown, "GET", /\/git\/ref\/heads\//, () =>
      Promise.reject(new TypeError("fetch failed")),
    );
    expect(await deleteSessionBranch(deps(refDown, refFails), input())).toEqual({
      kind: "failed",
      step: "read",
      status: null,
    });
    const refused = seeded();
    refused.finishPullRequest(REPO.fullName, 7, true);
    const protectedBranch = intercept(refused, "DELETE", /\/git\/refs\/heads\//, async () =>
      Response.json({ message: "Cannot delete this protected branch" }, { status: 422 }),
    );
    expect(await deleteSessionBranch(deps(refused, protectedBranch), input())).toEqual({
      kind: "failed",
      step: "delete",
      status: 422,
    });
    const oddRepository = seeded();
    oddRepository.finishPullRequest(REPO.fullName, 7, true);
    const repositoryNotJson = intercept(
      oddRepository,
      "GET",
      /\/repos\/acme\/widgets$/,
      async () => new Response("oops"),
    );
    expect(
      await deleteSessionBranch(deps(oddRepository, repositoryNotJson), input()),
    ).toMatchObject({
      kind: "deleted",
    });
    const oddRef = seeded();
    oddRef.finishPullRequest(REPO.fullName, 7, true);
    const refNotJson = intercept(
      oddRef,
      "GET",
      /\/git\/ref\/heads\//,
      async () => new Response("oops"),
    );
    expect(await deleteSessionBranch(deps(oddRef, refNotJson), input())).toEqual({
      kind: "refused",
      reason: "branch_moved",
    });
    const garbled = seeded();
    garbled.finishPullRequest(REPO.fullName, 7, true);
    const notJson = intercept(garbled, "GET", /\/pulls\//, async () => new Response("oops"));
    expect(await deleteSessionBranch(deps(garbled, notJson), input())).toEqual({
      kind: "refused",
      reason: "pull_request_open",
    });
  });

  it("fails at the token when one cannot be minted", async () => {
    const double = seeded();
    double.setMode("token_mint_fails");
    expect(await deleteSessionBranch(deps(double), input())).toMatchObject({
      kind: "failed",
      step: "token",
    });
    expect(
      await deleteSessionBranch({ ...deps(seeded()), privateKeyPem: "not a key" }, input()),
    ).toEqual({ kind: "failed", step: "token", status: null });
  });
});
