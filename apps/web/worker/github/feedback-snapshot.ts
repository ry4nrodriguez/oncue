/**
 * One read of GitHub for a session's reconcile (records 07, 14, and 16): the
 * branch head, its check runs and suites, and with a pull request its reviews,
 * comments, and the write access of the authors the session asks about. And,
 * when the person presses Fix CI, the failed checks' annotations and log
 * tails.
 *
 * Each read runs under one installation token narrowed to the repository and
 * to read permissions only, minted here and revoked in a `finally`; nothing is
 * written to GitHub. When the installation has not been granted a permission
 * the narrowing names, GitHub refuses the token, so the read asks again
 * without it and says what it could not read.
 */

import {
  type GitHubAppDeps,
  type MintFailure,
  type TokenNarrowing,
  withInstallationToken,
} from "./app";
import {
  type AnnotationRecord,
  type CheckRunRecord,
  type CheckSuiteRecord,
  type FeedbackAuthor,
  type FeedbackRecord,
  listAnnotations,
  listCheckRuns,
  listCheckSuites,
  listIssueComments,
  listReviewComments,
  listReviews,
  type PullRequestStateRecord,
  type RepositoryPath,
  type RepositoryPermission,
  readAuthorPermission,
  readBranchHead,
  readIssueClosedBy,
  readJobLogTail,
  readPullRequestState,
  repositoryPath,
} from "./feedback-read";

export interface FeedbackTarget {
  readonly installationId: number;
  readonly repositoryId: number;
  readonly fullName: string;
  readonly branch: string;
  readonly pullRequestNumber: number | null;
  /** The `since` cursor for comment reads; null reads from the start. */
  readonly commentCursor: string | null;
}

/** What the reconcile could not read, each for its own reason. */
export type FeedbackGap =
  | "checks_permission_missing"
  | "issues_permission_missing"
  | "actions_permission_missing"
  | "checks_unreadable"
  | "reviews_unreadable";

export interface CiRead {
  readonly runs: readonly CheckRunRecord[];
  readonly suites: readonly CheckSuiteRecord[];
  readonly truncated: boolean;
}

export interface ReviewsRead {
  readonly records: readonly FeedbackRecord[];
  readonly truncated: boolean;
  /** Each asked-about author's answer by user id; `failed` when GitHub gave none. */
  readonly permissions: ReadonlyMap<string, RepositoryPermission | "failed">;
}

export type SnapshotOutcome =
  | {
      readonly kind: "read";
      readonly headSha: string;
      /** Null when the checks could not be read; `gaps` says why. */
      readonly ci: CiRead | null;
      /** Null without a pull request, or when they could not be read. */
      readonly reviews: ReviewsRead | null;
      readonly gaps: readonly FeedbackGap[];
      /** The pull request's own state; null without one, or when it could not be read. */
      readonly pullRequest: PullRequestStateRecord | null;
    }
  | {
      readonly kind: "not_read";
      readonly reason: "repository_name" | "branch_missing" | "token_refused" | "github_failed";
      /** Read before the branch, so a pull request closed with its branch deleted is still seen. */
      readonly pullRequest?: PullRequestStateRecord | null;
    };

/** Each GitHub request's own time limit, so a slow GitHub cannot hold the session's request. */
export const GITHUB_READ_TIMEOUT_MS = 10_000;

function timed(deps: GitHubAppDeps): GitHubAppDeps {
  return {
    ...deps,
    fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
      deps.fetchImpl(input, {
        ...init,
        signal: AbortSignal.timeout(GITHUB_READ_TIMEOUT_MS),
      })) as typeof fetch,
  };
}

/** The most authors one read asks GitHub about. */
export const MAX_PERMISSION_READS = 10;

/** GitHub's answer when a narrowing names a permission the installation was not granted. */
const PERMISSION_REFUSED = 422;

function refusedForPermission(failure: MintFailure): boolean {
  return (
    failure.kind === "failed" &&
    failure.category === "rejected" &&
    failure.status === PERMISSION_REFUSED
  );
}

/**
 * Mints the first narrowing GitHub accepts, from the widest to the narrowest,
 * and runs `work` under it. `ladder` names, with each narrowing, the gaps it
 * leaves.
 */
async function withNarrowestGranted<T>(
  deps: GitHubAppDeps,
  installationId: number,
  repositoryId: number,
  ladder: readonly {
    readonly permissions: TokenNarrowing["permissions"];
    readonly gaps: readonly FeedbackGap[];
  }[],
  work: (token: string, gaps: readonly FeedbackGap[]) => Promise<T>,
): Promise<{ readonly kind: "ran"; readonly result: T } | { readonly kind: "refused" | "failed" }> {
  for (const step of ladder) {
    const outcome = await withInstallationToken(
      deps,
      { installationId, repositoryIds: [repositoryId], permissions: step.permissions },
      (token) => work(token, step.gaps),
    );
    if (outcome.kind === "ran") {
      return { kind: "ran", result: outcome.result };
    }
    if (!refusedForPermission(outcome.failure)) {
      return { kind: "failed" };
    }
  }
  return { kind: "refused" };
}

const RECONCILE_LADDER = [
  {
    permissions: {
      checks: "read",
      contents: "read",
      pull_requests: "read",
      issues: "read",
      metadata: "read",
    },
    gaps: [],
  },
  {
    permissions: { checks: "read", contents: "read", pull_requests: "read", metadata: "read" },
    gaps: ["issues_permission_missing"],
  },
  {
    permissions: { contents: "read", pull_requests: "read", metadata: "read" },
    gaps: ["checks_permission_missing", "issues_permission_missing"],
  },
] as const satisfies readonly {
  readonly permissions: TokenNarrowing["permissions"];
  readonly gaps: readonly FeedbackGap[];
}[];

async function readCi(
  deps: GitHubAppDeps,
  token: string,
  repo: RepositoryPath,
  headSha: string,
): Promise<CiRead | null> {
  const runs = await listCheckRuns(deps, token, repo, headSha);
  if (runs.kind !== "ok") {
    return null;
  }
  const suites = await listCheckSuites(deps, token, repo, headSha);
  if (suites.kind !== "ok") {
    return null;
  }
  return {
    runs: runs.value.runs,
    suites: suites.value.suites,
    truncated: runs.value.truncated || suites.value.truncated,
  };
}

async function readReviews(
  deps: GitHubAppDeps,
  token: string,
  repo: RepositoryPath,
  target: FeedbackTarget & { readonly pullRequestNumber: number },
  readIssueComments: boolean,
  needsAsking: (author: FeedbackAuthor) => boolean,
): Promise<ReviewsRead | null> {
  const reviews = await listReviews(deps, token, repo, target.pullRequestNumber);
  const lineComments = await listReviewComments(
    deps,
    token,
    repo,
    target.pullRequestNumber,
    target.commentCursor,
  );
  const conversation = readIssueComments
    ? await listIssueComments(deps, token, repo, target.pullRequestNumber, target.commentCursor)
    : ({ kind: "ok", value: { records: [], truncated: false } } as const);
  if (reviews.kind !== "ok" || lineComments.kind !== "ok" || conversation.kind !== "ok") {
    return null;
  }
  const records = [
    ...reviews.value.records,
    ...lineComments.value.records,
    ...conversation.value.records,
  ];
  const permissions = new Map<string, RepositoryPermission | "failed">();
  for (const record of records) {
    if (permissions.size >= MAX_PERMISSION_READS) {
      break;
    }
    if (permissions.has(record.author.id) || !needsAsking(record.author)) {
      continue;
    }
    const answer = await readAuthorPermission(deps, token, repo, record.author.login);
    permissions.set(record.author.id, answer.kind === "ok" ? answer.value : "failed");
  }
  return {
    records,
    truncated:
      reviews.value.truncated || lineComments.value.truncated || conversation.value.truncated,
    permissions,
  };
}

/**
 * The pull request's state, with who closed it when GitHub names them on the
 * issue and the Issues permission was granted. A failed read is null: the
 * session keeps what it knew.
 */
async function readPullState(
  deps: GitHubAppDeps,
  token: string,
  repo: RepositoryPath,
  number: number,
  issuesGranted: boolean,
): Promise<PullRequestStateRecord | null> {
  const read = await readPullRequestState(deps, token, repo, number);
  if (read.kind !== "ok") {
    return null;
  }
  if (read.value.to !== "closed" || !issuesGranted) {
    return read.value;
  }
  const closedBy = await readIssueClosedBy(deps, token, repo, number);
  return closedBy.kind === "ok" ? { ...read.value, actor: closedBy.value } : read.value;
}

/**
 * The reconcile's read. `needsAsking` says which authors the session wants
 * GitHub's answer for (it holds none, or an old one); at most
 * `MAX_PERMISSION_READS` are asked.
 */
export async function readFeedbackSnapshot(
  deps: GitHubAppDeps,
  target: FeedbackTarget,
  needsAsking: (author: FeedbackAuthor) => boolean = () => false,
): Promise<SnapshotOutcome> {
  const repo = repositoryPath(target.fullName);
  if (repo === null) {
    return { kind: "not_read", reason: "repository_name" };
  }
  const reader = timed(deps);
  const outcome = await withNarrowestGranted(
    reader,
    target.installationId,
    target.repositoryId,
    RECONCILE_LADDER,
    async (token, granted): Promise<SnapshotOutcome> => {
      const pullRequest =
        target.pullRequestNumber === null
          ? null
          : await readPullState(
              reader,
              token,
              repo,
              target.pullRequestNumber,
              !granted.includes("issues_permission_missing"),
            );
      const head = await readBranchHead(reader, token, repo, target.branch);
      if (head.kind === "not_found") {
        return { kind: "not_read", reason: "branch_missing", pullRequest };
      }
      if (head.kind !== "ok") {
        return { kind: "not_read", reason: "github_failed", pullRequest };
      }
      const gaps: FeedbackGap[] = [...granted];
      const ci = granted.includes("checks_permission_missing")
        ? null
        : await readCi(reader, token, repo, head.value);
      if (ci === null && !granted.includes("checks_permission_missing")) {
        gaps.push("checks_unreadable");
      }
      const reviews =
        target.pullRequestNumber === null
          ? null
          : await readReviews(
              reader,
              token,
              repo,
              { ...target, pullRequestNumber: target.pullRequestNumber },
              !granted.includes("issues_permission_missing"),
              needsAsking,
            );
      if (target.pullRequestNumber !== null && reviews === null) {
        gaps.push("reviews_unreadable");
      }
      return { kind: "read", headSha: head.value, ci, reviews, gaps, pullRequest };
    },
  );
  if (outcome.kind === "ran") {
    return outcome.result;
  }
  return {
    kind: "not_read",
    reason: outcome.kind === "refused" ? "token_refused" : "github_failed",
  };
}

/** What Fix CI reads about one failed check. */
export interface FailureExcerpt {
  readonly checkRunId: string;
  readonly annotations: readonly AnnotationRecord[];
  /** The job log's tail, or null when it could not be read or was not offered. */
  readonly logTail: string | null;
}

const EXCERPT_LADDER = [
  { permissions: { checks: "read", actions: "read", metadata: "read" }, gaps: [] },
  { permissions: { checks: "read", metadata: "read" }, gaps: ["actions_permission_missing"] },
] as const satisfies readonly {
  readonly permissions: TokenNarrowing["permissions"];
  readonly gaps: readonly FeedbackGap[];
}[];

/**
 * Annotations, and for a GitHub Actions run its log's tail, for each failed
 * check. Without the Actions permission the second narrowing is used and the
 * excerpt is the annotations alone. A read that fails leaves that check with
 * what was read.
 */
export async function readFailureExcerpts(
  deps: GitHubAppDeps,
  target: Pick<FeedbackTarget, "installationId" | "repositoryId" | "fullName">,
  checks: readonly CheckRunRecord[],
): Promise<readonly FailureExcerpt[] | null> {
  const repo = repositoryPath(target.fullName);
  if (repo === null) {
    return null;
  }
  const reader = timed(deps);
  const outcome = await withNarrowestGranted(
    reader,
    target.installationId,
    target.repositoryId,
    EXCERPT_LADDER,
    async (token, gaps) => {
      const logsAllowed = gaps.length === 0;
      const excerpts: FailureExcerpt[] = [];
      for (const check of checks) {
        const annotations = await listAnnotations(reader, token, repo, check.id);
        const log =
          logsAllowed && check.actionsJob
            ? await readJobLogTail(reader, token, repo, check.id)
            : null;
        excerpts.push({
          checkRunId: check.id,
          annotations: annotations.kind === "ok" ? annotations.value : [],
          logTail: log !== null && log.kind === "ok" ? log.value : null,
        });
      }
      return excerpts;
    },
  );
  return outcome.kind === "ran" ? outcome.result : null;
}
