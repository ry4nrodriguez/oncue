// The reconcile's pure decisions. An unknown status or conclusion must never
// count as passed or settle a head, and an unknown permission must never
// import a comment.

import { describe, expect, it } from "vitest";
import type {
  CheckRunRecord,
  CheckSuiteRecord,
  FeedbackAuthor,
  FeedbackRecord,
} from "../github/feedback-read";
import {
  AUTHOR_JUDGEMENT_TTL_MS,
  CI_POLL_DELAYS_MS,
  ciCounts,
  ciDigest,
  ciEventCheck,
  ciReadFailure,
  ciSettled,
  classifyFeedback,
  grantsWrite,
  isActionable,
  itemStateAfterRun,
  judgeAuthor,
  MAX_ITEMS_PER_RECONCILE,
  MAX_ITEMS_PER_SESSION,
  MAX_POLLS_PER_HEAD,
  nextPoll,
  phaseAfter,
  planIntake,
  REVIEW_POLL_INTERVAL_MS,
  REVIEW_WATCH_MS,
  reviewImportedPayload,
  SETTLE_QUIET_MS,
} from "./feedback-model";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const SHA = "b".repeat(40);

function run(overrides: Partial<CheckRunRecord> = {}): CheckRunRecord {
  return {
    id: "1",
    name: "test",
    app: "github-actions",
    appId: "15368",
    status: "completed",
    conclusion: "success",
    detailsUrl: null,
    completedAt: new Date(NOW - SETTLE_QUIET_MS).toISOString(),
    suiteId: "7",
    actionsJob: true,
    ...overrides,
  };
}

function suite(overrides: Partial<CheckSuiteRecord> = {}): CheckSuiteRecord {
  return { id: "7", appId: "15368", status: "completed", runCount: 1, ...overrides };
}

describe("ciCounts", () => {
  it("counts each kind of ending, and never folds unknown into passed", () => {
    expect(
      ciCounts([
        run({ id: "1" }),
        run({ id: "2", conclusion: "failure" }),
        run({ id: "3", conclusion: "timed_out" }),
        run({ id: "4", conclusion: "startup_failure" }),
        run({ id: "5", conclusion: "neutral" }),
        run({ id: "6", conclusion: "cancelled" }),
        run({ id: "7", conclusion: "unknown" }),
        run({ id: "8", conclusion: null }),
        run({ id: "9", status: "in_progress", conclusion: null }),
        run({ id: "10", status: "unknown", conclusion: "success" }),
      ]),
    ).toEqual({ total: 10, completed: 8, passed: 1, failed: 3, other: 2, unknown: 3 });
  });
});

describe("ciDigest", () => {
  it("changes when a run's state changes and not when only the order does", () => {
    const first = ciDigest(SHA, [
      run({ id: "1" }),
      run({ id: "2", conclusion: null, status: "queued" }),
    ]);
    expect(
      ciDigest(SHA, [run({ id: "2", conclusion: null, status: "queued" }), run({ id: "1" })]),
    ).toBe(first);
    expect(ciDigest(SHA, [run({ id: "1" }), run({ id: "2" })])).not.toBe(first);
    expect(
      ciDigest("c".repeat(40), [
        run({ id: "1" }),
        run({ id: "2", conclusion: null, status: "queued" }),
      ]),
    ).not.toBe(first);
  });
});

describe("ciSettled", () => {
  const settled = (overrides: Partial<Parameters<typeof ciSettled>[0]> = {}) =>
    ciSettled({
      runs: [run()],
      suites: [suite()],
      ownAppId: "999",
      truncated: false,
      nowMs: NOW,
      ...overrides,
    });

  it("settles once every run and suite completed and the quiet window passed", () => {
    expect(settled()).toBe(true);
  });

  it("does not settle with no runs, a cut list, or too soon after the last completion", () => {
    expect(settled({ runs: [] })).toBe(false);
    expect(settled({ truncated: true })).toBe(false);
    expect(settled({ nowMs: NOW - 1 })).toBe(false);
  });

  it("does not settle on a running, unknown, or undated run", () => {
    expect(
      settled({ runs: [run(), run({ id: "2", status: "in_progress", conclusion: null })] }),
    ).toBe(false);
    expect(settled({ runs: [run({ status: "unknown" })] })).toBe(false);
    expect(settled({ runs: [run({ conclusion: "unknown" })] })).toBe(false);
    expect(settled({ runs: [run({ completedAt: null })] })).toBe(false);
    expect(settled({ runs: [run({ completedAt: "yesterday" })] })).toBe(false);
  });

  it("waits for a suite with runs, but not for an empty suite or OnCue's own", () => {
    expect(settled({ suites: [suite({ status: "in_progress" })] })).toBe(false);
    expect(settled({ suites: [suite(), suite({ id: "8", status: "queued", runCount: 0 })] })).toBe(
      true,
    );
    expect(settled({ suites: [suite({ id: "9", appId: "999", status: "queued" })] })).toBe(true);
  });
});

function author(overrides: Partial<FeedbackAuthor> = {}): FeedbackAuthor {
  return { id: "42", login: "octocat", bot: false, association: "COLLABORATOR", ...overrides };
}

describe("grantsWrite", () => {
  it("grants only admin and write", () => {
    expect(grantsWrite("admin")).toBe(true);
    expect(grantsWrite("write")).toBe(true);
    expect(grantsWrite("read")).toBe(false);
    expect(grantsWrite("none")).toBe(false);
    expect(grantsWrite("unknown")).toBe(false);
  });
});

describe("judgeAuthor", () => {
  const fresh = (permission: "admin" | "write" | "read" | "none" | "unknown") => ({
    permission,
    checkedAtMs: NOW - 1,
  });

  it("never imports a bot", () => {
    expect(judgeAuthor(author({ bot: true }), fresh("admin"), NOW)).toEqual({
      kind: "skip",
      reason: "bot",
    });
  });

  it("skips associations that cannot have write access without asking", () => {
    for (const association of [
      "CONTRIBUTOR",
      "FIRST_TIME_CONTRIBUTOR",
      "FIRST_TIMER",
      "MANNEQUIN",
      "NONE",
      "unknown",
    ] as const) {
      expect(judgeAuthor(author({ association }), fresh("admin"), NOW)).toEqual({
        kind: "skip",
        reason: "no_write_access",
      });
    }
  });

  it("asks GitHub when it has no answer or the answer is old", () => {
    expect(judgeAuthor(author({ association: "OWNER" }), null, NOW)).toEqual({ kind: "ask" });
    expect(
      judgeAuthor(
        author({ association: "MEMBER" }),
        { permission: "write", checkedAtMs: NOW - AUTHOR_JUDGEMENT_TTL_MS },
        NOW,
      ),
    ).toEqual({ kind: "ask" });
  });

  it("imports on write access and skips on anything else", () => {
    expect(judgeAuthor(author(), fresh("admin"), NOW)).toEqual({ kind: "import" });
    expect(judgeAuthor(author(), fresh("write"), NOW)).toEqual({ kind: "import" });
    for (const permission of ["read", "none", "unknown"] as const) {
      expect(judgeAuthor(author(), fresh(permission), NOW)).toEqual({
        kind: "skip",
        reason: "no_write_access",
      });
    }
  });
});

function record(
  key: string,
  updatedAt: string,
  kind: FeedbackRecord["kind"] = "issue_comment",
): FeedbackRecord {
  return {
    key,
    kind,
    githubId: key,
    author: author(),
    body: "b",
    reviewState: null,
    path: null,
    line: null,
    side: null,
    commitSha: null,
    inReplyTo: null,
    outdated: false,
    url: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("planIntake", () => {
  it("takes new and changed items oldest first and skips what is held", () => {
    const plan = planIntake(
      [
        record("c", "2026-11-21T03:00:00Z"),
        record("a", "2026-11-21T01:00:00Z"),
        record("b", "2026-11-21T02:00:00Z"),
      ],
      new Map([
        ["a", "2026-11-21T01:00:00Z"],
        ["b", "2026-11-21T00:00:00Z"],
      ]),
      2,
    );
    expect(plan.take.map((entry) => entry.key)).toEqual(["b", "c"]);
    expect(plan).toMatchObject({ overLimit: 0, deferred: 0 });
  });

  it("takes at most a reconcile's fill and defers the rest", () => {
    const records = Array.from({ length: MAX_ITEMS_PER_RECONCILE + 3 }, (_, index) =>
      record(`k${index}`, `2026-11-21T00:00:${String(index).padStart(2, "0")}Z`),
    );
    const plan = planIntake(records, new Map(), 0);
    expect(plan.take).toHaveLength(MAX_ITEMS_PER_RECONCILE);
    expect(plan.deferred).toBe(3);
  });

  it("counts new items past the session's limit and still takes changes to held ones", () => {
    const plan = planIntake(
      [record("held", "2026-11-21T02:00:00Z"), record("new", "2026-11-21T01:00:00Z")],
      new Map([["held", "2026-11-21T00:00:00Z"]]),
      MAX_ITEMS_PER_SESSION,
    );
    expect(plan.take.map((entry) => entry.key)).toEqual(["held"]);
    expect(plan.overLimit).toBe(1);
  });
});

describe("nextPoll", () => {
  const base = {
    phase: "ci" as const,
    polls: 0,
    settled: false,
    hasPullRequest: true,
    lastActivityMs: NOW,
    nowMs: NOW,
  };

  it("reads CI on the after-push schedule", () => {
    CI_POLL_DELAYS_MS.forEach((delay, polls) => {
      expect(nextPoll({ ...base, polls })).toEqual({ phase: "ci", atMs: NOW + delay });
    });
  });

  it("moves to reviews when CI settled or its schedule ran out", () => {
    expect(nextPoll({ ...base, settled: true })).toEqual({
      phase: "reviews",
      atMs: NOW + REVIEW_POLL_INTERVAL_MS,
    });
    expect(nextPoll({ ...base, polls: CI_POLL_DELAYS_MS.length })).toEqual({
      phase: "reviews",
      atMs: NOW + REVIEW_POLL_INTERVAL_MS,
    });
    expect(nextPoll({ ...base, phase: "reviews", polls: 1 })).toEqual({
      phase: "reviews",
      atMs: NOW + REVIEW_POLL_INTERVAL_MS,
    });
  });

  it("ends without a pull request, after a quiet day, or at the head's limit", () => {
    expect(nextPoll({ ...base, settled: true, hasPullRequest: false })).toBeNull();
    expect(nextPoll({ ...base, settled: true, lastActivityMs: NOW - REVIEW_WATCH_MS })).toBeNull();
    expect(nextPoll({ ...base, polls: MAX_POLLS_PER_HEAD })).toBeNull();
  });
});

describe("itemStateAfterRun", () => {
  it("marks an item addressed only when its run ended without failing", () => {
    expect(itemStateAfterRun("completed")).toBe("addressed");
    expect(itemStateAfterRun("verified")).toBe("addressed");
    expect(itemStateAfterRun("completed_with_warnings")).toBe("addressed");
    for (const outcome of ["failed", "cancelled", "blocked", "paused"]) {
      expect(itemStateAfterRun(outcome)).toBe("unreviewed");
    }
  });
});

describe("ciReadFailure", () => {
  it("names each way a read found no CI", () => {
    expect(ciReadFailure({ kind: "not_read", reason: "branch_missing" })).toBe("branch_missing");
    expect(ciReadFailure({ kind: "not_read", reason: "token_refused" })).toBe("token_refused");
    expect(ciReadFailure({ kind: "not_read", reason: "github_failed" })).toBe("checks_unreadable");
    expect(ciReadFailure({ kind: "not_read", reason: "repository_name" })).toBe(
      "checks_unreadable",
    );
    const read = { kind: "read" as const, headSha: SHA, reviews: null, pullRequest: null };
    expect(
      ciReadFailure({
        ...read,
        ci: null,
        gaps: ["checks_permission_missing", "issues_permission_missing"],
      }),
    ).toBe("checks_permission_missing");
    expect(ciReadFailure({ ...read, ci: null, gaps: ["checks_unreadable"] })).toBe(
      "checks_unreadable",
    );
    expect(
      ciReadFailure({ ...read, ci: { runs: [], suites: [], truncated: false }, gaps: [] }),
    ).toBeNull();
  });
});

describe("phaseAfter", () => {
  it("moves a settled head to reviews and starts a new head at CI", () => {
    expect(phaseAfter("ci", true, false)).toBe("reviews");
    expect(phaseAfter("reviews", false, false)).toBe("reviews");
    expect(phaseAfter("reviews", false, true)).toBe("ci");
    expect(phaseAfter("ci", false, false)).toBe("ci");
  });
});

describe("ciEventCheck", () => {
  it("cuts names, and keeps a link and a time only when usable", () => {
    const long = "n".repeat(300);
    expect(
      ciEventCheck(run({ name: long, app: long, detailsUrl: "https://github.com/x" })),
    ).toMatchObject({
      name: "n".repeat(100),
      app: "n".repeat(100),
      detailsUrl: "https://github.com/x",
      completedAt: new Date(NOW - SETTLE_QUIET_MS).toISOString(),
    });
    expect(
      ciEventCheck(
        run({ detailsUrl: `https://github.com/${"x".repeat(3000)}`, completedAt: "soon" }),
      ),
    ).toMatchObject({ detailsUrl: null, completedAt: null });
    expect(ciEventCheck(run({ detailsUrl: null, completedAt: null }))).toMatchObject({
      detailsUrl: null,
      completedAt: null,
    });
  });
});

describe("isActionable and classifyFeedback", () => {
  const judged = (permission: "write" | "read") => ({ permission, checkedAtMs: NOW - 1 });

  it("leaves out an approval or a dismissed review with no text, and keeps anything with text", () => {
    expect(isActionable({ ...record("a", "x", "review"), body: "", reviewState: "approved" })).toBe(
      false,
    );
    expect(
      isActionable({ ...record("a", "x", "review"), body: " ", reviewState: "dismissed" }),
    ).toBe(false);
    expect(
      isActionable({ ...record("a", "x", "review"), body: "", reviewState: "changes_requested" }),
    ).toBe(true);
    expect(
      isActionable({ ...record("a", "x", "review"), body: "ok", reviewState: "approved" }),
    ).toBe(true);
  });

  it("imports writers and counts the rest by why", () => {
    const writer = record("w", "2026-11-21T00:00:00Z");
    const reader = { ...record("r", "2026-11-21T00:00:00Z"), author: author({ id: "8" }) };
    const bot = { ...record("b", "2026-11-21T00:00:00Z"), author: author({ id: "9", bot: true }) };
    const unasked = { ...record("u", "2026-11-21T00:00:00Z"), author: author({ id: "10" }) };
    const stranger = {
      ...record("s", "2026-11-21T00:00:00Z"),
      author: author({ id: "11", association: "NONE" }),
    };
    const approval = { ...record("p", "x", "review"), body: "", reviewState: "approved" as const };
    const sorted = classifyFeedback(
      [writer, reader, bot, unasked, stranger, approval],
      new Map([
        ["42", judged("write")],
        ["8", judged("read")],
      ]),
      NOW,
    );
    expect(sorted.importable.map((entry) => entry.key)).toEqual(["w"]);
    expect(sorted).toMatchObject({ noWriteAccess: 2, bot: 1, pending: 1 });
  });
});

describe("reviewImportedPayload", () => {
  it("brands GitHub's text, keeps a full location, and names a reply as one", () => {
    const comment = {
      ...record("review_comment:5", "2026-11-21T10:00:00Z", "review_comment"),
      path: "src/a.ts",
      line: 3,
      side: "RIGHT" as const,
      commitSha: SHA,
      inReplyTo: "4",
      url: "https://github.com/acme/widgets/pull/1#discussion_r5",
      body: "b".repeat(9000),
    };
    const payload = reviewImportedPayload(comment, 1);
    expect(payload).toMatchObject({
      reviewItemId: "review_comment:5",
      sourceType: "reply",
      location: { path: "src/a.ts", line: 3, side: "RIGHT", commitSha: SHA },
      githubState: "commented",
      locationCurrent: true,
      url: "https://github.com/acme/widgets/pull/1#discussion_r5",
      updatedAt: "2026-11-21T10:00:00.000Z",
    });
    expect(payload?.body).toHaveLength(8000);
  });

  it("drops a location GitHub gave only in part, and says when a record's times cannot be read", () => {
    const partial = {
      ...record("review_comment:6", "2026-11-21T10:00:00Z", "review_comment"),
      path: "a.ts",
    };
    expect(reviewImportedPayload(partial, 1)).toMatchObject({
      location: null,
      sourceType: "review_comment",
    });
    expect(
      reviewImportedPayload({ ...partial, side: "LEFT", commitSha: "nope" }, 1)?.location,
    ).toBeNull();
    expect(reviewImportedPayload({ ...partial, createdAt: "never" }, 1)).toBeNull();
    expect(reviewImportedPayload({ ...partial, updatedAt: "never" }, 1)).toBeNull();
    const review = {
      ...record("review:7", "2026-11-21T10:00:00Z", "review"),
      reviewState: "changes_requested" as const,
    };
    expect(reviewImportedPayload(review, 1)).toMatchObject({
      sourceType: "review",
      githubState: "changes_requested",
    });
    expect(
      reviewImportedPayload(record("issue_comment:8", "2026-11-21T10:00:00Z"), 1),
    ).not.toHaveProperty("url");
  });
});
