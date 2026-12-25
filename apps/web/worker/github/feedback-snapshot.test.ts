// One read of GitHub for a reconcile and for Fix CI's excerpt, against a fake
// GitHub that grants a chosen set of permissions. Every token asked for must
// be read-only, narrowed to the one repository, and revoked.

import { describe, expect, it } from "vitest";
import { githubTestPrivateKeyPem } from "../test/github-double";
import type { GitHubAppDeps } from "./app";
import type { CheckRunRecord, FeedbackAuthor } from "./feedback-read";
import {
  type FeedbackTarget,
  MAX_PERMISSION_READS,
  readFailureExcerpts,
  readFeedbackSnapshot,
} from "./feedback-snapshot";

const API = "https://api.github.com";
const PREFIX = `${API}/repos/acme/widgets`;
const SHA = "c".repeat(40);
const BRANCH = "oncue/fix-1a2b";

interface FakeGitHub {
  readonly deps: GitHubAppDeps;
  readonly minted: Record<string, string>[];
  readonly revoked: number;
  readonly paths: string[];
  readonly signals: number;
}

type Route = (url: string) => Response | null;

/**
 * GitHub granting `granted` to the installation: a narrowing naming anything
 * else is refused with 422, as GitHub refuses a permission it never granted.
 */
async function fakeGitHub(
  granted: readonly string[],
  routes: Readonly<Record<string, Response | Route | null>>,
  mintStatus?: number,
): Promise<FakeGitHub> {
  const minted: Record<string, string>[] = [];
  const paths: string[] = [];
  const state = { revoked: 0, signals: 0 };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.signal !== undefined) {
      state.signals += 1;
    }
    if (url === `${API}/app/installations/7/access_tokens`) {
      const body = JSON.parse(String(init?.body)) as {
        repository_ids: number[];
        permissions: Record<string, string>;
      };
      expect(body.repository_ids).toEqual([501]);
      minted.push(body.permissions);
      if (mintStatus !== undefined) {
        return new Response("{}", { status: mintStatus });
      }
      const refused = Object.keys(body.permissions).some((name) => !granted.includes(name));
      return refused
        ? new Response(
            '{"message":"The permissions requested are not granted to this installation."}',
            {
              status: 422,
            },
          )
        : new Response('{"token":"ghs_read"}', { status: 201 });
    }
    if (url === `${API}/installation/token` && init?.method === "DELETE") {
      state.revoked += 1;
      return new Response(null, { status: 204 });
    }
    paths.push(url);
    if (!(url in routes)) {
      throw new Error(`unexpected request ${url}`);
    }
    const route = routes[url];
    if (route === null || route === undefined) {
      throw new TypeError("network down");
    }
    const answer = typeof route === "function" ? route(url) : route.clone();
    if (answer === null) {
      throw new TypeError("network down");
    }
    return answer;
  }) as typeof fetch;
  return {
    deps: {
      fetchImpl,
      apiOrigin: API,
      appId: "1",
      privateKeyPem: await githubTestPrivateKeyPem(),
      now: () => Date.parse("2026-11-21T12:00:00Z"),
    },
    minted,
    get revoked() {
      return state.revoked;
    },
    paths,
    get signals() {
      return state.signals;
    },
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}

const TARGET: FeedbackTarget = {
  installationId: 7,
  repositoryId: 501,
  fullName: "acme/widgets",
  branch: BRANCH,
  pullRequestNumber: 12,
  commentCursor: null,
};

const ALL = ["checks", "contents", "pull_requests", "issues", "metadata", "actions"];

const HEAD_URL = `${PREFIX}/git/ref/heads/oncue/fix-1a2b`;
const RUNS_URL = `${PREFIX}/commits/${SHA}/check-runs?filter=latest&per_page=100`;
const SUITES_URL = `${PREFIX}/commits/${SHA}/check-suites?per_page=100`;
const REVIEWS_URL = `${PREFIX}/pulls/12/reviews?per_page=100`;
const LINE_URL = `${PREFIX}/pulls/12/comments?sort=updated&direction=asc&per_page=100`;
const ISSUE_URL = `${PREFIX}/issues/12/comments?per_page=100`;
const PULL_URL = `${PREFIX}/pulls/12`;
const ISSUE_ITSELF_URL = `${PREFIX}/issues/12`;

function comment(id: number, login: string, userId: number): Record<string, unknown> {
  return {
    id,
    user: { login, id: userId, type: "User" },
    body: `comment ${id}`,
    author_association: "COLLABORATOR",
    created_at: "2026-11-21T10:00:00Z",
  };
}

function happyRoutes(): Record<string, Response | Route | null> {
  return {
    [HEAD_URL]: json({ object: { sha: SHA } }),
    [RUNS_URL]: json({
      check_runs: [
        {
          id: 11,
          name: "test",
          status: "completed",
          conclusion: "failure",
          completed_at: "2026-11-21T10:00:00Z",
          app: { id: 15368, slug: "github-actions" },
        },
      ],
    }),
    [SUITES_URL]: json({
      check_suites: [{ id: 77, status: "completed", latest_check_runs_count: 1 }],
    }),
    [REVIEWS_URL]: json([]),
    [LINE_URL]: json([comment(21, "octocat", 42)]),
    [ISSUE_URL]: json([comment(31, "octocat", 42), comment(32, "hubot", 43)]),
    [`${PREFIX}/collaborators/octocat/permission`]: json({ permission: "write" }),
    [`${PREFIX}/collaborators/hubot/permission`]: json({}, 404),
    [PULL_URL]: json({ number: 12, state: "open", draft: true }),
  };
}

const ask = (_author: FeedbackAuthor) => true;
const OPEN_DRAFT = { to: "draft", actor: null, mergedSha: null, changedAt: null };
const CLOSED_AT = "2026-11-22T01:39:04Z";

describe("readFeedbackSnapshot", () => {
  it("reads the head, its CI, and the pull request's comments under one read-only token", async () => {
    const github = await fakeGitHub(ALL, happyRoutes());
    const outcome = await readFeedbackSnapshot(github.deps, TARGET, ask);
    expect(outcome.kind).toBe("read");
    if (outcome.kind !== "read") {
      return;
    }
    expect(outcome.headSha).toBe(SHA);
    expect(outcome.gaps).toEqual([]);
    expect(outcome.pullRequest).toEqual(OPEN_DRAFT);
    expect(outcome.ci?.runs.map((run) => run.id)).toEqual(["11"]);
    expect(outcome.ci?.truncated).toBe(false);
    expect(outcome.reviews?.records.map((record) => record.key)).toEqual([
      "review_comment:21",
      "issue_comment:31",
      "issue_comment:32",
    ]);
    expect([...(outcome.reviews?.permissions ?? new Map())]).toEqual([
      ["42", "write"],
      ["43", "none"],
    ]);
    expect(github.minted).toEqual([
      { checks: "read", contents: "read", pull_requests: "read", issues: "read", metadata: "read" },
    ]);
    expect(Object.values(github.minted[0] ?? {}).every((level) => level === "read")).toBe(true);
    expect(github.revoked).toBe(1);
    expect(github.signals).toBeGreaterThan(0);
  });

  it("asks only about the authors the session wants, and at most ten", async () => {
    const routes = happyRoutes();
    const many = Array.from({ length: MAX_PERMISSION_READS + 2 }, (_, index) => {
      routes[`${PREFIX}/collaborators/u${index}/permission`] =
        index === 0 ? null : json({ permission: "read" });
      return comment(100 + index, `u${index}`, 1000 + index);
    });
    routes[ISSUE_URL] = json(many);
    const github = await fakeGitHub(ALL, routes);
    const outcome = await readFeedbackSnapshot(
      github.deps,
      TARGET,
      (author) => author.login !== "octocat",
    );
    if (outcome.kind !== "read") {
      throw new Error("expected a read");
    }
    const permissions = outcome.reviews?.permissions ?? new Map();
    expect(permissions.size).toBe(MAX_PERMISSION_READS);
    expect(permissions.get("1000")).toBe("failed");
    expect(permissions.has("42")).toBe(false);
  });

  it("reads comments since the cursor and says when a list was cut", async () => {
    const since = "2026-11-21T09:00:00Z";
    const routes = happyRoutes();
    routes[`${LINE_URL}&since=${encodeURIComponent(since)}`] = json([]);
    routes[`${ISSUE_URL}&since=${encodeURIComponent(since)}`] = new Response(JSON.stringify([]), {
      headers: { link: '<x>; rel="next"' },
    });
    routes[SUITES_URL] = new Response(JSON.stringify({ check_suites: [] }), {
      headers: { link: '<x>; rel="next"' },
    });
    const github = await fakeGitHub(ALL, routes);
    const outcome = await readFeedbackSnapshot(
      github.deps,
      { ...TARGET, commentCursor: since },
      ask,
    );
    if (outcome.kind !== "read") {
      throw new Error("expected a read");
    }
    expect(outcome.reviews?.truncated).toBe(true);
    expect(outcome.ci?.truncated).toBe(true);
  });

  it("asks about no author unless told to", async () => {
    const github = await fakeGitHub(ALL, happyRoutes());
    const outcome = await readFeedbackSnapshot(github.deps, TARGET);
    expect(outcome.kind === "read" && outcome.reviews?.permissions.size).toBe(0);
  });

  it("reads no comments without a pull request", async () => {
    const github = await fakeGitHub(ALL, happyRoutes());
    const outcome = await readFeedbackSnapshot(
      github.deps,
      { ...TARGET, pullRequestNumber: null },
      ask,
    );
    expect(outcome).toMatchObject({ kind: "read", reviews: null, gaps: [] });
    expect(github.paths.some((path) => path.includes("/pulls/"))).toBe(false);
  });

  it("asks again without Issues when it was not granted, and reads no conversation comments", async () => {
    const github = await fakeGitHub(
      ["checks", "contents", "pull_requests", "metadata"],
      happyRoutes(),
    );
    const outcome = await readFeedbackSnapshot(github.deps, TARGET, ask);
    expect(outcome).toMatchObject({ kind: "read", gaps: ["issues_permission_missing"] });
    expect(github.paths).not.toContain(ISSUE_URL);
    expect(github.minted).toHaveLength(2);
    expect(github.revoked).toBe(1);
  });

  it("asks again without Checks when it was not granted, and reads no CI", async () => {
    const github = await fakeGitHub(["contents", "pull_requests", "metadata"], happyRoutes());
    const outcome = await readFeedbackSnapshot(github.deps, TARGET, ask);
    expect(outcome).toMatchObject({
      kind: "read",
      ci: null,
      gaps: ["checks_permission_missing", "issues_permission_missing"],
    });
    expect(github.paths).not.toContain(RUNS_URL);
    expect(github.minted).toHaveLength(3);
  });

  it("reads nothing when no narrowing is granted, or GitHub refuses the token otherwise", async () => {
    const none = await fakeGitHub([], happyRoutes());
    expect(await readFeedbackSnapshot(none.deps, TARGET, ask)).toEqual({
      kind: "not_read",
      reason: "token_refused",
    });
    expect(none.revoked).toBe(0);
    const down = await fakeGitHub(ALL, happyRoutes(), 500);
    expect(await readFeedbackSnapshot(down.deps, TARGET, ask)).toEqual({
      kind: "not_read",
      reason: "github_failed",
    });
    expect(down.minted).toHaveLength(1);
  });

  it("refuses a repository name it cannot put in a path, before any request", async () => {
    const github = await fakeGitHub(ALL, happyRoutes());
    expect(await readFeedbackSnapshot(github.deps, { ...TARGET, fullName: "../x" }, ask)).toEqual({
      kind: "not_read",
      reason: "repository_name",
    });
    expect(github.minted).toHaveLength(0);
  });

  it("says when the branch is gone or its head cannot be read, and still revokes", async () => {
    const missing = await fakeGitHub(ALL, { ...happyRoutes(), [HEAD_URL]: json({}, 404) });
    expect(await readFeedbackSnapshot(missing.deps, TARGET, ask)).toEqual({
      kind: "not_read",
      reason: "branch_missing",
      pullRequest: OPEN_DRAFT,
    });
    expect(missing.revoked).toBe(1);
    const failing = await fakeGitHub(ALL, { ...happyRoutes(), [HEAD_URL]: json({}, 502) });
    expect(await readFeedbackSnapshot(failing.deps, TARGET, ask)).toEqual({
      kind: "not_read",
      reason: "github_failed",
      pullRequest: OPEN_DRAFT,
    });
  });

  it("reads a pull request closed with no delivery, naming who closed it from the issue, even with its branch gone", async () => {
    const github = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [HEAD_URL]: json({}, 404),
      [PULL_URL]: json({ number: 12, state: "closed", merged: false, closed_at: CLOSED_AT }),
      [ISSUE_ITSELF_URL]: json({ number: 12, state: "closed", closed_by: { login: "octo" } }),
    });
    expect(await readFeedbackSnapshot(github.deps, TARGET, ask)).toEqual({
      kind: "not_read",
      reason: "branch_missing",
      pullRequest: { to: "closed", actor: "octo", mergedSha: null, changedAt: CLOSED_AT },
    });
    expect(github.revoked).toBe(1);
  });

  it("reads a merge with who merged it and the merge commit, from the pull request alone", async () => {
    const github = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [PULL_URL]: json({
        number: 12,
        state: "closed",
        merged: true,
        merged_by: { login: "lead" },
        merge_commit_sha: SHA,
        merged_at: CLOSED_AT,
      }),
    });
    const outcome = await readFeedbackSnapshot(github.deps, TARGET, ask);
    expect(outcome).toMatchObject({
      kind: "read",
      pullRequest: { to: "merged", actor: "lead", mergedSha: SHA, changedAt: CLOSED_AT },
    });
    expect(github.paths).not.toContain(ISSUE_ITSELF_URL);
  });

  it("names no one for a close it may not or could not read the issue of, and never guesses a state", async () => {
    const closed = json({ number: 12, state: "closed", merged: false, closed_at: CLOSED_AT });
    const noIssues = await fakeGitHub(
      ALL.filter((name) => name !== "issues"),
      { ...happyRoutes(), [PULL_URL]: closed },
    );
    expect(await readFeedbackSnapshot(noIssues.deps, TARGET, ask)).toMatchObject({
      pullRequest: { to: "closed", actor: null },
    });
    expect(noIssues.paths).not.toContain(ISSUE_ITSELF_URL);
    const issueDown = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [PULL_URL]: closed,
      [ISSUE_ITSELF_URL]: json({}, 502),
    });
    expect(await readFeedbackSnapshot(issueDown.deps, TARGET, ask)).toMatchObject({
      pullRequest: { to: "closed", actor: null },
    });
    const odd = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [PULL_URL]: json({ number: 12, state: "locked" }),
    });
    expect(await readFeedbackSnapshot(odd.deps, TARGET, ask)).toMatchObject({ pullRequest: null });
    const down = await fakeGitHub(ALL, { ...happyRoutes(), [PULL_URL]: json({}, 500) });
    expect(await readFeedbackSnapshot(down.deps, TARGET, ask)).toMatchObject({ pullRequest: null });
    const notJson = await fakeGitHub(ALL, { ...happyRoutes(), [PULL_URL]: json([]) });
    expect(await readFeedbackSnapshot(notJson.deps, TARGET, ask)).toMatchObject({
      pullRequest: null,
    });
    const strangeIssue = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [PULL_URL]: closed,
      [ISSUE_ITSELF_URL]: json([]),
    });
    expect(await readFeedbackSnapshot(strangeIssue.deps, TARGET, ask)).toMatchObject({
      pullRequest: { to: "closed", actor: null },
    });
    const noSha = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [PULL_URL]: json({ number: 12, state: "closed", merged: true, merge_commit_sha: "nope" }),
    });
    expect(await readFeedbackSnapshot(noSha.deps, TARGET, ask)).toMatchObject({
      pullRequest: { to: "merged", actor: null, mergedSha: null, changedAt: null },
    });
    const open = await fakeGitHub(ALL, {
      ...happyRoutes(),
      [PULL_URL]: json({ number: 12, state: "open", draft: false }),
    });
    expect(await readFeedbackSnapshot(open.deps, TARGET, ask)).toMatchObject({
      pullRequest: { to: "open" },
    });
  });

  it("reads no pull request state for a session without one", async () => {
    const github = await fakeGitHub(ALL, happyRoutes());
    expect(
      await readFeedbackSnapshot(github.deps, { ...TARGET, pullRequestNumber: null }, ask),
    ).toMatchObject({ kind: "read", pullRequest: null });
    expect(github.paths).not.toContain(PULL_URL);
  });

  it("names the half it could not read and keeps the other", async () => {
    const noRuns = await fakeGitHub(ALL, { ...happyRoutes(), [RUNS_URL]: json({}, 500) });
    expect(await readFeedbackSnapshot(noRuns.deps, TARGET, ask)).toMatchObject({
      kind: "read",
      ci: null,
      gaps: ["checks_unreadable"],
    });
    const noSuites = await fakeGitHub(ALL, { ...happyRoutes(), [SUITES_URL]: null });
    expect(await readFeedbackSnapshot(noSuites.deps, TARGET, ask)).toMatchObject({
      ci: null,
      gaps: ["checks_unreadable"],
    });
    for (const broken of [REVIEWS_URL, LINE_URL, ISSUE_URL]) {
      const github = await fakeGitHub(ALL, { ...happyRoutes(), [broken]: json({}, 500) });
      const outcome = await readFeedbackSnapshot(github.deps, TARGET, ask);
      expect(outcome).toMatchObject({ kind: "read", reviews: null, gaps: ["reviews_unreadable"] });
      expect(outcome.kind === "read" && outcome.ci !== null).toBe(true);
    }
  });
});

function failedRun(overrides: Partial<CheckRunRecord> = {}): CheckRunRecord {
  return {
    id: "11",
    name: "test",
    app: "github-actions",
    appId: "15368",
    status: "completed",
    conclusion: "failure",
    detailsUrl: null,
    completedAt: "2026-11-21T10:00:00Z",
    suiteId: "77",
    actionsJob: true,
    ...overrides,
  };
}

describe("readFailureExcerpts", () => {
  const annotationsUrl = (id: string) => `${PREFIX}/check-runs/${id}/annotations?per_page=50`;
  const logUrl = `${PREFIX}/actions/jobs/11/logs`;
  const blob = "https://results.example.net/log/11";

  it("reads annotations and the job log's tail with the Actions permission", async () => {
    const github = await fakeGitHub(["checks", "actions", "metadata"], {
      [annotationsUrl("11")]: json([{ message: "boom", annotation_level: "failure" }]),
      [logUrl]: new Response(null, { status: 302, headers: { location: blob } }),
      [blob]: new Response("FAILED"),
      [annotationsUrl("12")]: json({}, 500),
    });
    const excerpts = await readFailureExcerpts(github.deps, TARGET, [
      failedRun(),
      failedRun({ id: "12", actionsJob: false }),
    ]);
    expect(excerpts).toEqual([
      {
        checkRunId: "11",
        annotations: [{ path: null, line: null, level: "failure", message: "boom" }],
        logTail: "FAILED",
      },
      { checkRunId: "12", annotations: [], logTail: null },
    ]);
    expect(github.minted[0]).toEqual({ checks: "read", actions: "read", metadata: "read" });
    expect(github.revoked).toBe(1);
  });

  it("uses the annotations alone without the Actions permission", async () => {
    const github = await fakeGitHub(["checks", "metadata"], {
      [annotationsUrl("11")]: json([{ message: "Process completed with exit code 1." }]),
    });
    const excerpts = await readFailureExcerpts(github.deps, TARGET, [failedRun()]);
    expect(excerpts).toEqual([
      {
        checkRunId: "11",
        annotations: [
          {
            path: null,
            line: null,
            level: "unknown",
            message: "Process completed with exit code 1.",
          },
        ],
        logTail: null,
      },
    ]);
    expect(github.paths).not.toContain(logUrl);
    expect(github.minted).toHaveLength(2);
  });

  it("keeps a check whose log could not be read", async () => {
    const github = await fakeGitHub(["checks", "actions", "metadata"], {
      [annotationsUrl("11")]: json([]),
      [logUrl]: json({}, 410),
    });
    expect(await readFailureExcerpts(github.deps, TARGET, [failedRun()])).toEqual([
      { checkRunId: "11", annotations: [], logTail: null },
    ]);
  });

  it("reads nothing without the Checks permission, or for a name it cannot use", async () => {
    const github = await fakeGitHub(["metadata"], {});
    expect(await readFailureExcerpts(github.deps, TARGET, [failedRun()])).toBeNull();
    expect(
      await readFailureExcerpts(github.deps, { ...TARGET, fullName: "nope" }, [failedRun()]),
    ).toBeNull();
  });
});
