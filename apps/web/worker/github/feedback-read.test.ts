// The readers against GitHub's documented shapes, served by a fetch that
// answers exact paths, and against every way an answer can be wrong. A value
// outside the documented set must read as unknown, never as passed or as
// write access.

import { describe, expect, it } from "vitest";
import {
  ANNOTATION_PAGE_SIZE,
  type CheckRunRecord,
  githubPageUrl,
  JOB_LOG_MAX_BYTES,
  listAnnotations,
  listCheckRuns,
  listCheckSuites,
  listIssueComments,
  listReviewComments,
  listReviews,
  readAuthorPermission,
  readBranchHead,
  readJobLogTail,
  repositoryPath,
  tailOf,
} from "./feedback-read";

const API = "https://api.github.com";
const TOKEN = "ghs_test";
const REPO = { owner: "acme", name: "widgets" };
const PREFIX = `${API}/repos/acme/widgets`;
const SHA = "a".repeat(40);

type Answer = Response | null | (() => Response);

/** A fetch that answers exact URLs; an unknown URL fails the test loudly. `null` is a transport failure. */
function fakeFetch(routes: Readonly<Record<string, Answer>>): {
  readonly fetchImpl: typeof fetch;
  readonly seen: { url: string; init: RequestInit | undefined }[];
} {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    if (!(url in routes)) {
      throw new Error(`unexpected request ${url}`);
    }
    const answer = routes[url];
    if (answer === null || answer === undefined) {
      throw new TypeError("network down");
    }
    return typeof answer === "function" ? answer() : answer.clone();
  }) as typeof fetch;
  return { fetchImpl, seen };
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function deps(routes: Readonly<Record<string, Answer>>) {
  const fake = fakeFetch(routes);
  return { deps: { fetchImpl: fake.fetchImpl, apiOrigin: API }, seen: fake.seen };
}

const RUNS_URL = `${PREFIX}/commits/${SHA}/check-runs?filter=latest&per_page=100`;
const SUITES_URL = `${PREFIX}/commits/${SHA}/check-suites?per_page=100`;

function checkRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 11,
    name: "test",
    status: "completed",
    conclusion: "failure",
    details_url: "https://github.com/acme/widgets/actions/runs/1/job/11",
    completed_at: "2026-11-21T10:00:00Z",
    app: { id: 15368, slug: "github-actions", name: "GitHub Actions" },
    check_suite: { id: 77 },
    ...overrides,
  };
}

describe("repositoryPath", () => {
  it("splits a plain full name and refuses anything else", () => {
    expect(repositoryPath("acme/widgets.js")).toEqual({ owner: "acme", name: "widgets.js" });
    expect(repositoryPath("acme")).toBeNull();
    expect(repositoryPath("acme/widgets/x")).toBeNull();
    expect(repositoryPath("acme/wid gets")).toBeNull();
    expect(repositoryPath("../widgets")).toBeNull();
    expect(repositoryPath("acme/.")).toBeNull();
  });
});

describe("githubPageUrl", () => {
  it("keeps https links on github.com and its subdomains only", () => {
    expect(githubPageUrl("https://github.com/acme/widgets/runs/1")).toBe(
      "https://github.com/acme/widgets/runs/1",
    );
    expect(githubPageUrl("https://gist.GitHub.com/x")).toBe("https://gist.github.com/x");
    expect(githubPageUrl(null)).toBeNull();
    expect(githubPageUrl("not a url")).toBeNull();
    expect(githubPageUrl("http://github.com/x")).toBeNull();
    expect(githubPageUrl("https://github.com.evil.example/x")).toBeNull();
    expect(githubPageUrl("https://evilgithub.com/x")).toBeNull();
    expect(githubPageUrl("https://user:pw@github.com/x")).toBeNull();
    expect(githubPageUrl("https://user@github.com/x")).toBeNull();
    expect(githubPageUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("readBranchHead", () => {
  const url = `${PREFIX}/git/ref/heads/oncue/fix-it-1a2b`;

  it("reads the commit a branch points at, escaping each segment", async () => {
    const { deps: d, seen } = deps({ [url]: json({ object: { sha: SHA, type: "commit" } }) });
    expect(await readBranchHead(d, TOKEN, REPO, "oncue/fix-it-1a2b")).toEqual({
      kind: "ok",
      value: SHA,
    });
    expect(new Headers(seen[0]?.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.init?.method).toBe("GET");
  });

  it("answers not found, a refusal, a transport failure, and a malformed body", async () => {
    expect(
      await readBranchHead(deps({ [url]: json({}, 404) }).deps, TOKEN, REPO, "oncue/fix-it-1a2b"),
    ).toEqual({
      kind: "not_found",
    });
    expect(
      await readBranchHead(deps({ [url]: json({}, 403) }).deps, TOKEN, REPO, "oncue/fix-it-1a2b"),
    ).toEqual({
      kind: "failed",
      category: "rejected",
      status: 403,
    });
    expect(
      await readBranchHead(deps({ [url]: null }).deps, TOKEN, REPO, "oncue/fix-it-1a2b"),
    ).toEqual({
      kind: "failed",
      category: "unreachable",
      status: null,
    });
    for (const body of [
      "not json",
      JSON.stringify([]),
      JSON.stringify({ object: "x" }),
      JSON.stringify({ object: {} }),
      JSON.stringify({ object: { sha: "short" } }),
    ]) {
      expect(
        await readBranchHead(
          deps({ [url]: new Response(body, { status: 200 }) }).deps,
          TOKEN,
          REPO,
          "oncue/fix-it-1a2b",
        ),
      ).toEqual({ kind: "failed", category: "malformed_response", status: 200 });
    }
  });
});

describe("listCheckRuns", () => {
  it("reads each run, keeping only what OnCue uses", async () => {
    const { deps: d } = deps({
      [RUNS_URL]: json({
        total_count: 2,
        check_runs: [
          checkRun(),
          checkRun({
            id: 12,
            name: "lint",
            status: "in_progress",
            conclusion: null,
            details_url: "https://ci.example.com/build/1",
            html_url: "https://github.com/acme/widgets/runs/12",
            completed_at: null,
            app: { id: 9, name: "Other CI" },
            check_suite: null,
          }),
        ],
      }),
    });
    const answer = await listCheckRuns(d, TOKEN, REPO, SHA);
    expect(answer).toEqual({
      kind: "ok",
      value: {
        truncated: false,
        runs: [
          {
            id: "11",
            name: "test",
            app: "github-actions",
            appId: "15368",
            status: "completed",
            conclusion: "failure",
            detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/11",
            completedAt: "2026-11-21T10:00:00Z",
            suiteId: "77",
            actionsJob: true,
          },
          {
            id: "12",
            name: "lint",
            app: "Other CI",
            appId: "9",
            status: "in_progress",
            conclusion: null,
            detailsUrl: null,
            completedAt: null,
            suiteId: null,
            actionsJob: false,
          },
        ] satisfies CheckRunRecord[],
      },
    });
  });

  it("reads a status or conclusion GitHub does not document as unknown, never as passed", async () => {
    const { deps: d } = deps({
      [RUNS_URL]: json({
        check_runs: [
          checkRun({ status: "exploded", conclusion: "success" }),
          checkRun({ id: 2, status: "completed", conclusion: "mostly_fine" }),
          checkRun({ id: 3, status: "completed", conclusion: null }),
          checkRun({ id: 4, app: null, details_url: undefined, html_url: undefined }),
          checkRun({ id: 5, app: { slug: 7, name: 8, id: "x" } }),
        ],
      }),
    });
    const answer = await listCheckRuns(d, TOKEN, REPO, SHA);
    if (answer.kind !== "ok") {
      throw new Error("expected runs");
    }
    const [unknownStatus, unknownConclusion, missingConclusion, noApp, oddApp] = answer.value.runs;
    expect(unknownStatus?.status).toBe("unknown");
    expect(unknownStatus?.conclusion).toBe("success");
    expect(unknownConclusion?.conclusion).toBe("unknown");
    expect(missingConclusion?.conclusion).toBe("unknown");
    expect(noApp).toMatchObject({
      app: "unknown",
      appId: null,
      actionsJob: false,
      detailsUrl: null,
    });
    expect(oddApp).toMatchObject({ app: "unknown", appId: null });
  });

  it("says when GitHub held more, or a run could not be read", async () => {
    const more = await listCheckRuns(
      deps({
        [RUNS_URL]: json({ check_runs: [checkRun()] }, 200, { link: '<x?page=2>; rel="next"' }),
      }).deps,
      TOKEN,
      REPO,
      SHA,
    );
    expect(more.kind === "ok" && more.value.truncated).toBe(true);
    const counted = await listCheckRuns(
      deps({ [RUNS_URL]: json({ total_count: 150, check_runs: [checkRun()] }) }).deps,
      TOKEN,
      REPO,
      SHA,
    );
    expect(counted.kind === "ok" && counted.value.truncated).toBe(true);
    const unreadable = await listCheckRuns(
      deps({
        [RUNS_URL]: json({
          check_runs: [
            "x",
            checkRun({ id: "11" }),
            checkRun({ id: -1 }),
            checkRun({ name: 4 }),
            checkRun({ id: 1.5 }),
          ],
        }),
      }).deps,
      TOKEN,
      REPO,
      SHA,
    );
    expect(unreadable).toEqual({ kind: "ok", value: { runs: [], truncated: true } });
  });

  it("passes on GitHub's refusals and refuses a body without the list", async () => {
    expect(await listCheckRuns(deps({ [RUNS_URL]: json({}, 404) }).deps, TOKEN, REPO, SHA)).toEqual(
      {
        kind: "not_found",
      },
    );
    expect(await listCheckRuns(deps({ [RUNS_URL]: json({}, 500) }).deps, TOKEN, REPO, SHA)).toEqual(
      {
        kind: "failed",
        category: "rejected",
        status: 500,
      },
    );
    for (const body of [[], { check_runs: "x" }]) {
      expect(await listCheckRuns(deps({ [RUNS_URL]: json(body) }).deps, TOKEN, REPO, SHA)).toEqual({
        kind: "failed",
        category: "malformed_response",
        status: 200,
      });
    }
  });
});

describe("listCheckSuites", () => {
  it("reads each suite and how many runs it has", async () => {
    const { deps: d } = deps({
      [SUITES_URL]: json({
        check_suites: [
          { id: 77, status: "completed", latest_check_runs_count: 2, app: { id: 15368 } },
          { id: 78, status: "queued", latest_check_runs_count: 0, app: null },
          { id: 79, status: "sleeping", latest_check_runs_count: 1 },
        ],
      }),
    });
    expect(await listCheckSuites(d, TOKEN, REPO, SHA)).toEqual({
      kind: "ok",
      value: {
        truncated: false,
        suites: [
          { id: "77", appId: "15368", status: "completed", runCount: 2 },
          { id: "78", appId: null, status: "queued", runCount: 0 },
          { id: "79", appId: null, status: "unknown", runCount: 1 },
        ],
      },
    });
  });

  it("says when it could not read them all, and passes on failures", async () => {
    const partial = await listCheckSuites(
      deps({
        [SUITES_URL]: json({ check_suites: [5, { id: 1 }, { latest_check_runs_count: 1 }] }, 200, {
          link: '<x>; rel="last"',
        }),
      }).deps,
      TOKEN,
      REPO,
      SHA,
    );
    expect(partial).toEqual({ kind: "ok", value: { suites: [], truncated: true } });
    expect(
      await listCheckSuites(deps({ [SUITES_URL]: null }).deps, TOKEN, REPO, SHA),
    ).toMatchObject({
      category: "unreachable",
    });
    expect(
      await listCheckSuites(
        deps({ [SUITES_URL]: json({ check_suites: {} }) }).deps,
        TOKEN,
        REPO,
        SHA,
      ),
    ).toMatchObject({
      category: "malformed_response",
    });
    expect(
      await listCheckSuites(deps({ [SUITES_URL]: json(null) }).deps, TOKEN, REPO, SHA),
    ).toMatchObject({
      category: "malformed_response",
    });
  });
});

describe("listAnnotations", () => {
  const url = `${PREFIX}/check-runs/11/annotations?per_page=${ANNOTATION_PAGE_SIZE}`;

  it("reads failures first, with the title before the message", async () => {
    const { deps: d } = deps({
      [url]: json([
        { path: "a.ts", start_line: 3, annotation_level: "notice", message: "fyi" },
        {
          path: "b.ts",
          start_line: 9,
          annotation_level: "failure",
          message: "boom",
          title: "Error",
        },
        { path: null, annotation_level: "warning", message: "careful", title: "" },
        { annotation_level: "odd", message: "huh" },
        { annotation_level: "failure" },
        7,
      ]),
    });
    expect(await listAnnotations(d, TOKEN, REPO, "11")).toEqual({
      kind: "ok",
      value: [
        { path: "b.ts", line: 9, level: "failure", message: "Error: boom" },
        { path: null, line: null, level: "warning", message: "careful" },
        { path: "a.ts", line: 3, level: "notice", message: "fyi" },
        { path: null, line: null, level: "unknown", message: "huh" },
      ],
    });
  });

  it("passes on failures and refuses a body that is not a list", async () => {
    expect(
      await listAnnotations(deps({ [url]: json({}, 403) }).deps, TOKEN, REPO, "11"),
    ).toMatchObject({
      status: 403,
    });
    expect(await listAnnotations(deps({ [url]: json({}) }).deps, TOKEN, REPO, "11")).toMatchObject({
      category: "malformed_response",
    });
  });
});

describe("readJobLogTail", () => {
  const url = `${PREFIX}/actions/jobs/11/logs`;
  const blob = "https://results.example.net/logs/11?sig=abc";

  it("follows GitHub's redirect without the token and keeps the log's tail", async () => {
    const { deps: d, seen } = deps({
      [url]: new Response(null, { status: 302, headers: { location: blob } }),
      [blob]: new Response("line 1\nline 2\nFAILED"),
    });
    expect(await readJobLogTail(d, TOKEN, REPO, "11")).toEqual({
      kind: "ok",
      value: "line 1\nline 2\nFAILED",
    });
    expect(seen[0]?.init?.redirect).toBe("manual");
    expect(seen[1]?.init?.headers).toBeUndefined();
  });

  it("keeps only the last bytes of a long log", async () => {
    const long = `${"x".repeat(JOB_LOG_MAX_BYTES)}END`;
    const { deps: d } = deps({
      [url]: new Response(null, { status: 302, headers: { location: blob } }),
      [blob]: new Response(long),
    });
    const answer = await readJobLogTail(d, TOKEN, REPO, "11");
    expect(answer.kind === "ok" && answer.value.length).toBe(JOB_LOG_MAX_BYTES);
    expect(answer.kind === "ok" && answer.value.endsWith("END")).toBe(true);
  });

  it("refuses a redirect that is missing, unparsable, or not https", async () => {
    for (const headers of [
      {},
      { location: "::not a url" },
      { location: "http://results.example.net/x" },
    ]) {
      expect(
        await readJobLogTail(
          deps({ [url]: new Response(null, { status: 302, headers }) }).deps,
          TOKEN,
          REPO,
          "11",
        ),
      ).toEqual({ kind: "failed", category: "malformed_response", status: 302 });
    }
  });

  it("answers what GitHub answered without the Actions permission, and transport failures", async () => {
    expect(await readJobLogTail(deps({ [url]: json({}, 403) }).deps, TOKEN, REPO, "11")).toEqual({
      kind: "failed",
      category: "rejected",
      status: 403,
    });
    expect(await readJobLogTail(deps({ [url]: json({}, 404) }).deps, TOKEN, REPO, "11")).toEqual({
      kind: "not_found",
    });
    expect(await readJobLogTail(deps({ [url]: null }).deps, TOKEN, REPO, "11")).toMatchObject({
      category: "unreachable",
    });
    const redirect = new Response(null, { status: 302, headers: { location: blob } });
    expect(
      await readJobLogTail(deps({ [url]: redirect, [blob]: null }).deps, TOKEN, REPO, "11"),
    ).toMatchObject({
      category: "unreachable",
    });
    expect(
      await readJobLogTail(
        deps({ [url]: redirect, [blob]: new Response("gone", { status: 410 }) }).deps,
        TOKEN,
        REPO,
        "11",
      ),
    ).toEqual({ kind: "failed", category: "rejected", status: 410 });
    expect(
      await readJobLogTail(
        deps({ [url]: redirect, [blob]: new Response(null, { status: 200 }) }).deps,
        TOKEN,
        REPO,
        "11",
      ),
    ).toEqual({ kind: "failed", category: "rejected", status: 200 });
  });
});

describe("tailOf", () => {
  it("joins chunks and keeps the last bytes across them", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("abcdef"));
        controller.enqueue(new TextEncoder().encode("ghij"));
        controller.close();
      },
    });
    expect(await tailOf(stream, 4)).toBe("ghij");
  });
});

function user(login = "octocat", id = 42, type = "User"): Record<string, unknown> {
  return { login, id, type };
}

describe("listReviews", () => {
  const url = `${PREFIX}/pulls/12/reviews?per_page=100`;

  it("reads submitted reviews and skips drafts and empty comment-only reviews", async () => {
    const { deps: d } = deps({
      [url]: json([
        {
          id: 1,
          user: user(),
          body: "Please fix the name.",
          state: "CHANGES_REQUESTED",
          submitted_at: "2026-11-21T10:00:00Z",
          commit_id: SHA,
          author_association: "OWNER",
          html_url: "https://github.com/acme/widgets/pull/12#pullrequestreview-1",
        },
        { id: 2, user: user(), body: "", state: "APPROVED", submitted_at: "2026-11-21T10:01:00Z" },
        {
          id: 3,
          user: user(),
          body: "  ",
          state: "COMMENTED",
          submitted_at: "2026-11-21T10:02:00Z",
        },
        { id: 4, user: user(), body: "draft", state: "PENDING", submitted_at: null },
        {
          id: 5,
          user: user("bot[bot]", 9, "Bot"),
          state: "DISMISSED",
          submitted_at: "2026-11-21T10:03:00Z",
          author_association: "weird",
        },
        { id: 6, user: user(), state: "APPROVED" },
      ]),
    });
    const answer = await listReviews(d, TOKEN, REPO, 12);
    if (answer.kind !== "ok") {
      throw new Error("expected reviews");
    }
    expect(answer.value.truncated).toBe(false);
    expect(answer.value.records.map((record) => record.key)).toEqual([
      "review:1",
      "review:2",
      "review:5",
    ]);
    expect(answer.value.records[0]).toEqual({
      key: "review:1",
      kind: "review",
      githubId: "1",
      author: { id: "42", login: "octocat", bot: false, association: "OWNER" },
      body: "Please fix the name.",
      reviewState: "changes_requested",
      path: null,
      line: null,
      side: null,
      commitSha: SHA,
      inReplyTo: null,
      outdated: false,
      url: "https://github.com/acme/widgets/pull/12#pullrequestreview-1",
      createdAt: "2026-11-21T10:00:00Z",
      updatedAt: "2026-11-21T10:00:00Z",
    });
    expect(answer.value.records[2]?.author).toEqual({
      id: "9",
      login: "bot[bot]",
      bot: true,
      association: "unknown",
    });
  });

  it("marks the list cut short when an entry cannot be read", async () => {
    const { deps: d } = deps({
      [url]: json([
        "x",
        { user: user(), state: "APPROVED" },
        { id: 1, state: "APPROVED" },
        { id: 1, user: { id: 1 }, state: "APPROVED" },
        { id: 1, user: { login: "a" }, state: "APPROVED" },
        { id: 1, user: user() },
        { id: 1, user: "x", state: "APPROVED" },
      ]),
    });
    expect(await listReviews(d, TOKEN, REPO, 12)).toEqual({
      kind: "ok",
      value: { records: [], truncated: true },
    });
  });

  it("passes on failures and refuses a body that is not a list", async () => {
    expect(await listReviews(deps({ [url]: json({}, 404) }).deps, TOKEN, REPO, 12)).toEqual({
      kind: "not_found",
    });
    expect(await listReviews(deps({ [url]: json({}) }).deps, TOKEN, REPO, 12)).toMatchObject({
      category: "malformed_response",
    });
  });
});

describe("listReviewComments", () => {
  const base = `${PREFIX}/pulls/12/comments?sort=updated&direction=asc&per_page=100`;

  it("reads line comments since a cursor, with their place in the diff", async () => {
    const since = "2026-11-21T10:00:00Z";
    const { deps: d } = deps({
      [`${base}&since=${encodeURIComponent(since)}`]: json([
        {
          id: 21,
          user: user(),
          body: "Rename this.",
          path: "src/a.ts",
          line: 12,
          side: "RIGHT",
          position: 4,
          commit_id: SHA,
          in_reply_to_id: 20,
          author_association: "COLLABORATOR",
          html_url: "https://github.com/acme/widgets/pull/12#discussion_r21",
          created_at: "2026-11-21T10:05:00Z",
          updated_at: "2026-11-21T10:06:00Z",
        },
        {
          id: 22,
          user: user(),
          body: "Old line.",
          path: "src/b.ts",
          line: null,
          side: "SIDEWAYS",
          position: null,
          created_at: "2026-11-21T10:07:00Z",
        },
      ]),
    });
    const answer = await listReviewComments(d, TOKEN, REPO, 12, since);
    if (answer.kind !== "ok") {
      throw new Error("expected comments");
    }
    expect(answer.value.records[0]).toMatchObject({
      key: "review_comment:21",
      path: "src/a.ts",
      line: 12,
      side: "RIGHT",
      inReplyTo: "20",
      outdated: false,
      updatedAt: "2026-11-21T10:06:00Z",
    });
    expect(answer.value.records[1]).toMatchObject({
      side: null,
      outdated: true,
      commitSha: null,
      updatedAt: "2026-11-21T10:07:00Z",
    });
  });

  it("reads from the start without a cursor, and drops what it cannot read", async () => {
    const { deps: d } = deps({
      [base]: json([
        5,
        { id: 1, user: user(), created_at: "x" },
        { id: 1, user: user(), body: "b" },
        { id: 1, body: "b", created_at: "x" },
        { user: user(), body: "b", created_at: "x" },
      ]),
    });
    expect(await listReviewComments(d, TOKEN, REPO, 12, null)).toEqual({
      kind: "ok",
      value: { records: [], truncated: true },
    });
  });
});

describe("listIssueComments", () => {
  const base = `${PREFIX}/issues/12/comments?per_page=100`;

  it("reads conversation comments", async () => {
    const { deps: d } = deps({
      [base]: json([
        {
          id: 31,
          user: user(),
          body: "Looks close.",
          author_association: "MEMBER",
          html_url: "https://github.com/acme/widgets/pull/12#issuecomment-31",
          created_at: "2026-11-21T10:00:00Z",
        },
      ]),
    });
    const answer = await listIssueComments(d, TOKEN, REPO, 12, null);
    expect(answer).toEqual({
      kind: "ok",
      value: {
        truncated: false,
        records: [
          {
            key: "issue_comment:31",
            kind: "issue_comment",
            githubId: "31",
            author: { id: "42", login: "octocat", bot: false, association: "MEMBER" },
            body: "Looks close.",
            reviewState: null,
            path: null,
            line: null,
            side: null,
            commitSha: null,
            inReplyTo: null,
            outdated: false,
            url: "https://github.com/acme/widgets/pull/12#issuecomment-31",
            createdAt: "2026-11-21T10:00:00Z",
            updatedAt: "2026-11-21T10:00:00Z",
          },
        ],
      },
    });
  });

  it("uses the cursor and drops what it cannot read", async () => {
    const since = "2026-11-21T00:00:00Z";
    const { deps: d } = deps({
      [`${base}&since=${encodeURIComponent(since)}`]: json([
        null,
        { id: 1, user: user(), created_at: "x" },
        { id: 1, user: user(), body: "b" },
        { id: 1, body: "b", created_at: "x" },
        { user: user(), body: "b", created_at: "x" },
      ]),
    });
    expect(await listIssueComments(d, TOKEN, REPO, 12, since)).toEqual({
      kind: "ok",
      value: { records: [], truncated: true },
    });
  });
});

describe("readAuthorPermission", () => {
  const url = `${PREFIX}/collaborators/octocat/permission`;

  it("maps GitHub's roles, and never reads an unknown one as write", async () => {
    const cases: [unknown, string][] = [
      ["admin", "admin"],
      ["write", "write"],
      ["maintain", "write"],
      ["triage", "read"],
      ["read", "read"],
      ["none", "none"],
      ["owner", "unknown"],
    ];
    for (const [permission, expected] of cases) {
      expect(
        await readAuthorPermission(
          deps({ [url]: json({ permission, role_name: "x" }) }).deps,
          TOKEN,
          REPO,
          "octocat",
        ),
      ).toEqual({ kind: "ok", value: expected });
    }
  });

  it("reads a user who is not a collaborator as none", async () => {
    expect(
      await readAuthorPermission(deps({ [url]: json({}, 404) }).deps, TOKEN, REPO, "octocat"),
    ).toEqual({
      kind: "ok",
      value: "none",
    });
  });

  it("passes on refusals and refuses a body without a permission", async () => {
    expect(
      await readAuthorPermission(deps({ [url]: json({}, 403) }).deps, TOKEN, REPO, "octocat"),
    ).toEqual({
      kind: "failed",
      category: "rejected",
      status: 403,
    });
    for (const body of [{ permission: 3 }, []]) {
      expect(
        await readAuthorPermission(deps({ [url]: json(body) }).deps, TOKEN, REPO, "octocat"),
      ).toEqual({
        kind: "failed",
        category: "malformed_response",
        status: 200,
      });
    }
  });

  it("escapes the login in the path", async () => {
    const { deps: d, seen } = deps({
      [`${PREFIX}/collaborators/a%2Fb/permission`]: json({ permission: "read" }),
    });
    await readAuthorPermission(d, TOKEN, REPO, "a/b");
    expect(seen[0]?.url).toBe(`${PREFIX}/collaborators/a%2Fb/permission`);
  });
});
