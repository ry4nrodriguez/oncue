// Record 07: the control plane's push from a hidden-ref checkpoint, end to end
// through the GitHub double's Git Data API with a real App JWT and a token
// minted and revoked through it.

import { beforeAll, describe, expect, it } from "vitest";
import { createGitHubDouble, type GitHubDouble } from "../test/github-double";
import type { GitHubAppDeps } from "./app";
import { type CheckpointPushInput, pushFromCheckpoint } from "./checkpoint-push";

const INSTALLATION_ID = 9001;
const REPO = { id: 501, fullName: "acme/widgets", defaultBranch: "main" };
const BASE = "b".repeat(40);
const CHAIN = "a".repeat(40);
const CHECKPOINT = "c".repeat(40);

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

/** The base on the branch, the chain on it, and the checkpoint on the chain, as a hidden-ref push leaves them. */
function seeded(branch: string | null = "oncue/task"): GitHubDouble {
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
    refsByRepository: {
      [REPO.fullName]: { main: BASE, ...(branch === null ? {} : { [branch]: BASE }) },
    },
  });
  double.setCommit(REPO.fullName, BASE, "tree-base", []);
  double.setCommit(REPO.fullName, CHAIN, "tree-chain", [BASE]);
  double.setCommit(REPO.fullName, CHECKPOINT, "tree-work", [CHAIN]);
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

function input(overrides: Partial<CheckpointPushInput> = {}): CheckpointPushInput {
  return {
    installationId: INSTALLATION_ID,
    repositoryId: REPO.id,
    fullName: REPO.fullName,
    branch: "oncue/task",
    checkpointSha: CHECKPOINT,
    chainSha: CHAIN,
    message: "Add a health file",
    author: { name: "octocat", email: "1+octocat@users.noreply.github.com" },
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

describe("pushFromCheckpoint", () => {
  it("commits the checkpoint's tree on the chain tip and moves the branch forward, with the token revoked", async () => {
    const double = seeded();
    const outcome = await pushFromCheckpoint(deps(double), input());
    expect(outcome.kind).toBe("pushed");
    const head = outcome.kind === "pushed" ? outcome.headSha : "";
    expect(double.commitObject(REPO.fullName, head)).toEqual({
      tree: "tree-work",
      parents: [CHAIN],
    });
    expect(double.branchNames(REPO.fullName)).toContain("oncue/task");
    expect(double.calls.some((call) => call.tokenRevoked === true)).toBe(true);
    expect(double.calls.find((call) => call.tokenNarrowing !== undefined)?.tokenNarrowing).toEqual({
      repositoryIds: [REPO.id],
      permissions: { contents: "write" },
    });
  });

  it("creates the branch when GitHub has none, and pushes the chain itself when nothing uncommitted was saved", async () => {
    const double = seeded(null);
    double.setCommit(REPO.fullName, CHECKPOINT, "tree-chain", [CHAIN]);
    expect(await pushFromCheckpoint(deps(double), input({ author: null }))).toEqual({
      kind: "pushed",
      headSha: CHAIN,
    });
    expect(
      double.calls.some((call) => call.method === "POST" && call.path.endsWith("/git/commits")),
    ).toBe(false);
  });

  it("refuses to move a branch someone moved past the chain: GitHub answers not a fast forward", async () => {
    const double = seeded();
    double.setCommit(REPO.fullName, "e".repeat(40), "tree-person", [BASE]);
    double.setRef(REPO.fullName, "oncue/task", "e".repeat(40));
    expect(await pushFromCheckpoint(deps(double), input())).toEqual({
      kind: "failed",
      step: "move_branch",
      status: 422,
    });
  });

  it("names the step that failed when GitHub cannot read either commit, or will not make the new one", async () => {
    const missingCheckpoint = seeded();
    expect(
      await pushFromCheckpoint(deps(missingCheckpoint), input({ checkpointSha: "f".repeat(40) })),
    ).toEqual({ kind: "failed", step: "read_checkpoint", status: 404 });
    const missingChain = seeded();
    expect(
      await pushFromCheckpoint(deps(missingChain), input({ chainSha: "f".repeat(40) })),
    ).toEqual({ kind: "failed", step: "read_checkpoint", status: 404 });
    const refused = seeded();
    const failing = intercept(refused, "POST", /\/git\/commits$/, async () =>
      Response.json({ message: "Server Error" }, { status: 500 }),
    );
    expect(await pushFromCheckpoint(deps(refused, failing), input())).toEqual({
      kind: "failed",
      step: "commit",
      status: 500,
    });
  });

  it("reads an unreachable GitHub or an answer that is not a commit as a failure, never a push", async () => {
    const offline = seeded();
    const unreachable = intercept(offline, "GET", /\/git\/commits\//, () =>
      Promise.reject(new TypeError("fetch failed")),
    );
    expect(await pushFromCheckpoint(deps(offline, unreachable), input())).toEqual({
      kind: "failed",
      step: "read_checkpoint",
      status: null,
    });
    const odd = seeded();
    const notCommit = intercept(odd, "GET", /\/git\/commits\//, async () =>
      Response.json(["not", "a", "commit"], { status: 200 }),
    );
    expect(await pushFromCheckpoint(deps(odd, notCommit), input())).toMatchObject({
      kind: "failed",
      step: "read_checkpoint",
    });
    const garbled = seeded();
    const notJson = intercept(garbled, "GET", /\/git\/commits\//, async () => new Response("oops"));
    expect(await pushFromCheckpoint(deps(garbled, notJson), input())).toMatchObject({
      kind: "failed",
      step: "read_checkpoint",
    });
    const noTree = seeded();
    const treeless = intercept(noTree, "GET", /\/git\/commits\//, async () =>
      Response.json({ sha: CHECKPOINT, tree: "flat" }, { status: 200 }),
    );
    expect(await pushFromCheckpoint(deps(noTree, treeless), input())).toMatchObject({
      kind: "failed",
      step: "read_checkpoint",
    });
  });

  it("fails at the token when one cannot be minted", async () => {
    const double = seeded();
    double.setMode("token_mint_fails");
    expect(await pushFromCheckpoint(deps(double), input())).toMatchObject({
      kind: "failed",
      step: "token",
    });
    const broken = seeded();
    expect(
      await pushFromCheckpoint({ ...deps(broken), privateKeyPem: "not a key" }, input()),
    ).toEqual({ kind: "failed", step: "token", status: null });
  });
});
