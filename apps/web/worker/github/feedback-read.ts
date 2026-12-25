/**
 * What GitHub says about a session's branch and pull request: the check runs
 * and suites for a commit, a pull request's reviews and comments, and whether
 * a commenter has write access (records 07, 14, and 16). Read only, under a
 * token the caller minted with read permissions and revokes; nothing here
 * writes to GitHub.
 *
 * Every string GitHub returns is untrusted text and is kept as such. A value
 * outside the documented set reads as `unknown`, which never counts as passed
 * and never grants write access. Each list reads one page and says when there
 * was more.
 */

import { isPlainObject, readStringField } from "../broker/providers/adapter";
import { safeJsonParse } from "../json";
import { type GitHubAppDeps, githubFetch, githubHeaders, type UpstreamFailure } from "./app";
import { branchPath } from "./branches";

type ReadDeps = Pick<GitHubAppDeps, "fetchImpl" | "apiOrigin">;

/** `owner/name` split for a REST path, each part escaped. */
export interface RepositoryPath {
  readonly owner: string;
  readonly name: string;
}

export function repositoryPath(fullName: string): RepositoryPath | null {
  const parts = fullName.split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part === "..")
  ) {
    return null;
  }
  return { owner: parts[0] as string, name: parts[1] as string };
}

function repoPrefix(repo: RepositoryPath): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/** One page of each list. GitHub's maximum page size is 100. */
export const FEEDBACK_PAGE_SIZE = 100;

/** The most bytes of a job log read; the rest of a longer log is skipped from the start. */
export const JOB_LOG_MAX_BYTES = 64 * 1024;

type Read<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found" }
  | UpstreamFailure;

function failure(status: number | null): UpstreamFailure {
  return status === null
    ? { kind: "failed", category: "unreachable", status: null }
    : { kind: "failed", category: "rejected", status };
}

function malformed(status: number): UpstreamFailure {
  return { kind: "failed", category: "malformed_response", status };
}

async function readJson(
  deps: ReadDeps,
  path: string,
  token: string,
): Promise<
  | { readonly kind: "ok"; readonly value: unknown; readonly hasNext: boolean }
  | { readonly kind: "not_found" }
  | UpstreamFailure
> {
  const upstream = await githubFetch(deps.fetchImpl, `${deps.apiOrigin}${path}`, {
    method: "GET",
    headers: githubHeaders(token),
  });
  if (upstream === null) {
    return failure(null);
  }
  if (upstream.status === 404) {
    return { kind: "not_found" };
  }
  if (upstream.status !== 200) {
    return failure(upstream.status);
  }
  const parsed = safeJsonParse(await upstream.text());
  if (!parsed.ok) {
    return malformed(upstream.status);
  }
  const link = upstream.headers.get("link") ?? "";
  return { kind: "ok", value: parsed.value, hasNext: /rel="next"/.test(link) };
}

function readNumber(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function readNested(source: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = source[key];
  return isPlainObject(value) ? value : null;
}

/** GitHub's ids as strings: they are opaque here and may pass 2^53 one day. */
function readId(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

function pick<T extends string>(value: string | null, allowed: readonly T[]): T | "unknown" {
  return value !== null && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : "unknown";
}

// ---------------------------------------------------------------------------
// The branch head

const SHA = /^[0-9a-f]{40}$/;

/** The commit a branch points at on GitHub now. */
export async function readBranchHead(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  branch: string,
): Promise<Read<string>> {
  const answer = await readJson(
    deps,
    `${repoPrefix(repo)}/git/ref/heads/${branchPath(branch)}`,
    token,
  );
  if (answer.kind !== "ok") {
    return answer;
  }
  const object = isPlainObject(answer.value) ? readNested(answer.value, "object") : null;
  const sha = object === null ? null : readStringField(object, "sha");
  if (sha === null || !SHA.test(sha)) {
    return malformed(200);
  }
  return { kind: "ok", value: sha };
}

// ---------------------------------------------------------------------------
// The pull request's own state

/** What GitHub says of a pull request now, in the words the webhook's arm uses. */
export interface PullRequestStateRecord {
  readonly to: "draft" | "open" | "closed" | "merged";
  /** Who merged it, as GitHub reports; null when GitHub names no one here. */
  readonly actor: string | null;
  readonly mergedSha: string | null;
  /** When it was merged or closed, as GitHub reports; null while open. */
  readonly changedAt: string | null;
}

function loginOf(source: Record<string, unknown>, key: string): string | null {
  const user = readNested(source, key);
  return user === null ? null : readStringField(user, "login");
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{number}`: open, draft, closed, or merged,
 * so a pull request closed while no delivery arrived is still seen. A state
 * outside GitHub's documented two is malformed, never a guess.
 */
export async function readPullRequestState(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  number: number,
): Promise<Read<PullRequestStateRecord>> {
  const answer = await readJson(deps, `${repoPrefix(repo)}/pulls/${number}`, token);
  if (answer.kind !== "ok") {
    return answer;
  }
  if (!isPlainObject(answer.value)) {
    return malformed(200);
  }
  const pull = answer.value;
  const state = readStringField(pull, "state");
  if (state === "open") {
    return {
      kind: "ok",
      value: {
        to: pull.draft === true ? "draft" : "open",
        actor: null,
        mergedSha: null,
        changedAt: null,
      },
    };
  }
  if (state !== "closed") {
    return malformed(200);
  }
  const merged = pull.merged === true;
  const mergedSha = merged ? readStringField(pull, "merge_commit_sha") : null;
  return {
    kind: "ok",
    value: {
      to: merged ? "merged" : "closed",
      actor: merged ? loginOf(pull, "merged_by") : null,
      mergedSha: mergedSha !== null && SHA.test(mergedSha) ? mergedSha : null,
      changedAt: readStringField(pull, merged ? "merged_at" : "closed_at"),
    },
  };
}

/**
 * Who closed a pull request: GitHub names it only on the issue
 * (`GET /repos/{owner}/{repo}/issues/{number}`, `closed_by`), read under the
 * Issues permission. Null when it names no one.
 */
export async function readIssueClosedBy(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  number: number,
): Promise<Read<string | null>> {
  const answer = await readJson(deps, `${repoPrefix(repo)}/issues/${number}`, token);
  if (answer.kind !== "ok") {
    return answer;
  }
  if (!isPlainObject(answer.value)) {
    return malformed(200);
  }
  return { kind: "ok", value: loginOf(answer.value, "closed_by") };
}

// ---------------------------------------------------------------------------
// Check runs and suites

export const CHECK_STATUSES = [
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number] | "unknown";

export const CHECK_CONCLUSIONS = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
] as const;
export type CheckConclusion = (typeof CHECK_CONCLUSIONS)[number] | "unknown";

/** One check run as OnCue keeps it. `name` and `app` are GitHub's text. */
export interface CheckRunRecord {
  readonly id: string;
  readonly name: string;
  /** The reporting App's slug, or its name, or "unknown". */
  readonly app: string;
  readonly appId: string | null;
  readonly status: CheckStatus;
  /** Null while the run has not completed. */
  readonly conclusion: CheckConclusion | null;
  /** GitHub's details page, kept only when it is an https URL on github.com. */
  readonly detailsUrl: string | null;
  readonly completedAt: string | null;
  readonly suiteId: string | null;
  /** For a GitHub Actions run, its id is the workflow job's id. */
  readonly actionsJob: boolean;
}

export const GITHUB_ACTIONS_SLUG = "github-actions";

/** A link OnCue may show: https on github.com or a subdomain of it, nothing else. */
export function githubPageUrl(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    (host === "github.com" || host.endsWith(".github.com"))
    ? url.toString()
    : null;
}

function checkRunOf(entry: unknown): CheckRunRecord | null {
  if (!isPlainObject(entry)) {
    return null;
  }
  const id = readId(entry, "id");
  const name = readStringField(entry, "name");
  if (id === null || name === null) {
    return null;
  }
  const app = readNested(entry, "app");
  const appSlug =
    app === null ? null : (readStringField(app, "slug") ?? readStringField(app, "name"));
  const status = pick(readStringField(entry, "status"), CHECK_STATUSES);
  const rawConclusion = readStringField(entry, "conclusion");
  const suite = readNested(entry, "check_suite");
  return {
    id,
    name,
    app: appSlug ?? "unknown",
    appId: app === null ? null : readId(app, "id"),
    status,
    conclusion:
      rawConclusion === null && status !== "completed"
        ? null
        : pick(rawConclusion, CHECK_CONCLUSIONS),
    detailsUrl: githubPageUrl(
      readStringField(entry, "details_url") ?? readStringField(entry, "html_url"),
    ),
    completedAt: readStringField(entry, "completed_at"),
    suiteId: suite === null ? null : readId(suite, "id"),
    actionsJob: appSlug === GITHUB_ACTIONS_SLUG,
  };
}

export interface CheckRunList {
  readonly runs: readonly CheckRunRecord[];
  /** GitHub held more than one page, or a run OnCue could not read. */
  readonly truncated: boolean;
}

/** The newest run of each check for a commit (`filter=latest`), one page. */
export async function listCheckRuns(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  sha: string,
): Promise<Read<CheckRunList>> {
  const answer = await readJson(
    deps,
    `${repoPrefix(repo)}/commits/${encodeURIComponent(sha)}/check-runs?filter=latest&per_page=${FEEDBACK_PAGE_SIZE}`,
    token,
  );
  if (answer.kind !== "ok") {
    return answer;
  }
  const body = isPlainObject(answer.value) ? answer.value : null;
  const list = body === null ? null : body.check_runs;
  if (body === null || !Array.isArray(list)) {
    return malformed(200);
  }
  const runs = list.map(checkRunOf);
  const readable = runs.filter((run): run is CheckRunRecord => run !== null);
  const total = readNumber(body, "total_count");
  return {
    kind: "ok",
    value: {
      runs: readable,
      truncated:
        answer.hasNext ||
        readable.length !== runs.length ||
        (total !== null && total > runs.length),
    },
  };
}

export interface CheckSuiteRecord {
  readonly id: string;
  readonly appId: string | null;
  readonly status: CheckStatus;
  /** How many runs GitHub holds for the suite; a suite an App never ran has none. */
  readonly runCount: number;
}

function checkSuiteOf(entry: unknown): CheckSuiteRecord | null {
  if (!isPlainObject(entry)) {
    return null;
  }
  const id = readId(entry, "id");
  const runCount = readNumber(entry, "latest_check_runs_count");
  if (id === null || runCount === null) {
    return null;
  }
  const app = readNested(entry, "app");
  return {
    id,
    appId: app === null ? null : readId(app, "id"),
    status: pick(readStringField(entry, "status"), CHECK_STATUSES),
    runCount,
  };
}

export interface CheckSuiteList {
  readonly suites: readonly CheckSuiteRecord[];
  readonly truncated: boolean;
}

/** The check suites for a commit, one page. */
export async function listCheckSuites(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  sha: string,
): Promise<Read<CheckSuiteList>> {
  const answer = await readJson(
    deps,
    `${repoPrefix(repo)}/commits/${encodeURIComponent(sha)}/check-suites?per_page=${FEEDBACK_PAGE_SIZE}`,
    token,
  );
  if (answer.kind !== "ok") {
    return answer;
  }
  const list = isPlainObject(answer.value) ? answer.value.check_suites : null;
  if (!Array.isArray(list)) {
    return malformed(200);
  }
  const suites = list.map(checkSuiteOf);
  const readable = suites.filter((suite): suite is CheckSuiteRecord => suite !== null);
  return {
    kind: "ok",
    value: { suites: readable, truncated: answer.hasNext || readable.length !== suites.length },
  };
}

/** One line GitHub attached to a check run. Every field but the line is GitHub's text. */
export interface AnnotationRecord {
  readonly path: string | null;
  readonly line: number | null;
  readonly level: "notice" | "warning" | "failure" | "unknown";
  readonly message: string;
}

/** The most annotations read for one check run. */
export const ANNOTATION_PAGE_SIZE = 50;

function annotationOf(entry: unknown): AnnotationRecord | null {
  if (!isPlainObject(entry)) {
    return null;
  }
  const message = readStringField(entry, "message");
  if (message === null) {
    return null;
  }
  const title = readStringField(entry, "title");
  return {
    path: readStringField(entry, "path"),
    line: readNumber(entry, "start_line"),
    level: pick(readStringField(entry, "annotation_level"), [
      "notice",
      "warning",
      "failure",
    ] as const),
    message: title === null || title.length === 0 ? message : `${title}: ${message}`,
  };
}

/** A check run's annotations, failures first, one page. */
export async function listAnnotations(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  checkRunId: string,
): Promise<Read<readonly AnnotationRecord[]>> {
  const answer = await readJson(
    deps,
    `${repoPrefix(repo)}/check-runs/${encodeURIComponent(checkRunId)}/annotations?per_page=${ANNOTATION_PAGE_SIZE}`,
    token,
  );
  if (answer.kind !== "ok") {
    return answer;
  }
  if (!Array.isArray(answer.value)) {
    return malformed(200);
  }
  const rank = { failure: 0, warning: 1, notice: 2, unknown: 3 } as const;
  const annotations = answer.value
    .map(annotationOf)
    .filter((annotation): annotation is AnnotationRecord => annotation !== null)
    .sort((left, right) => rank[left.level] - rank[right.level]);
  return { kind: "ok", value: annotations };
}

/**
 * A workflow job's log tail. GitHub answers with a redirect to a link that
 * lives one minute; the link is followed only to an https host, without the
 * token, and only the last `JOB_LOG_MAX_BYTES` are kept. Needs the Actions
 * read permission; without it GitHub refuses and the caller uses the
 * annotations alone.
 */
export async function readJobLogTail(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  jobId: string,
): Promise<Read<string>> {
  const redirect = await githubFetch(
    deps.fetchImpl,
    `${deps.apiOrigin}${repoPrefix(repo)}/actions/jobs/${encodeURIComponent(jobId)}/logs`,
    { method: "GET", headers: githubHeaders(token), redirect: "manual" },
  );
  if (redirect === null) {
    return failure(null);
  }
  if (redirect.status === 404) {
    return { kind: "not_found" };
  }
  if (redirect.status !== 302) {
    return failure(redirect.status);
  }
  const location = redirect.headers.get("location");
  let target: URL | null = null;
  try {
    target = location === null ? null : new URL(location);
  } catch {
    target = null;
  }
  if (target === null || target.protocol !== "https:") {
    return malformed(redirect.status);
  }
  const log = await githubFetch(deps.fetchImpl, target.toString(), { method: "GET" });
  if (log === null) {
    return failure(null);
  }
  if (log.status !== 200 || log.body === null) {
    return failure(log.status);
  }
  return { kind: "ok", value: await tailOf(log.body, JOB_LOG_MAX_BYTES) };
}

/** The last `maxBytes` of a stream, read once without holding the rest. */
export async function tailOf(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = body.getReader();
  let kept = new Uint8Array(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const joined = new Uint8Array(kept.length + value.length);
    joined.set(kept, 0);
    joined.set(value, kept.length);
    kept = joined.length > maxBytes ? joined.slice(joined.length - maxBytes) : joined;
  }
  return new TextDecoder().decode(kept);
}

// ---------------------------------------------------------------------------
// Reviews and comments

/** How GitHub relates a comment's author to the repository. Not a grant: only the permission read grants. */
export type AuthorAssociation =
  | "OWNER"
  | "MEMBER"
  | "COLLABORATOR"
  | "CONTRIBUTOR"
  | "FIRST_TIME_CONTRIBUTOR"
  | "FIRST_TIMER"
  | "MANNEQUIN"
  | "NONE"
  | "unknown";

const ASSOCIATIONS = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
] as const;

export interface FeedbackAuthor {
  readonly id: string;
  readonly login: string;
  readonly bot: boolean;
  readonly association: AuthorAssociation;
}

export type FeedbackKind = "review" | "review_comment" | "issue_comment";

export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

/** One review or comment as GitHub holds it. `body` is GitHub's text. */
export interface FeedbackRecord {
  /** `<kind>:<GitHub id>`, unique across the three kinds. */
  readonly key: string;
  readonly kind: FeedbackKind;
  readonly githubId: string;
  readonly author: FeedbackAuthor;
  readonly body: string;
  readonly reviewState: ReviewState | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly side: "LEFT" | "RIGHT" | null;
  readonly commitSha: string | null;
  readonly inReplyTo: string | null;
  /** GitHub no longer maps the comment to the diff. */
  readonly outdated: boolean;
  readonly url: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function authorOf(entry: Record<string, unknown>): FeedbackAuthor | null {
  const user = readNested(entry, "user");
  if (user === null) {
    return null;
  }
  const id = readId(user, "id");
  const login = readStringField(user, "login");
  if (id === null || login === null) {
    return null;
  }
  return {
    id,
    login,
    bot: readStringField(user, "type") !== "User",
    association: pick(readStringField(entry, "author_association"), ASSOCIATIONS),
  };
}

const REVIEW_STATES: Readonly<Record<string, ReviewState>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

function reviewOf(entry: unknown): FeedbackRecord | null | "skip" {
  if (!isPlainObject(entry)) {
    return null;
  }
  const id = readId(entry, "id");
  const author = authorOf(entry);
  const submittedAt = readStringField(entry, "submitted_at");
  const rawState = readStringField(entry, "state");
  if (id === null || author === null || rawState === null) {
    return null;
  }
  const state = REVIEW_STATES[rawState];
  const body = readStringField(entry, "body") ?? "";
  // A pending review is its author's draft, and a comment-only review with no
  // text only groups its line comments, which arrive on their own.
  if (
    state === undefined ||
    submittedAt === null ||
    (state === "commented" && body.trim() === "")
  ) {
    return "skip";
  }
  return {
    key: `review:${id}`,
    kind: "review",
    githubId: id,
    author,
    body,
    reviewState: state,
    path: null,
    line: null,
    side: null,
    commitSha: readStringField(entry, "commit_id"),
    inReplyTo: null,
    outdated: false,
    url: githubPageUrl(readStringField(entry, "html_url")),
    createdAt: submittedAt,
    updatedAt: submittedAt,
  };
}

function reviewCommentOf(entry: unknown): FeedbackRecord | null {
  if (!isPlainObject(entry)) {
    return null;
  }
  const id = readId(entry, "id");
  const author = authorOf(entry);
  const body = readStringField(entry, "body");
  const createdAt = readStringField(entry, "created_at");
  if (id === null || author === null || body === null || createdAt === null) {
    return null;
  }
  const line = readNumber(entry, "line");
  const side = readStringField(entry, "side");
  return {
    key: `review_comment:${id}`,
    kind: "review_comment",
    githubId: id,
    author,
    body,
    reviewState: null,
    path: readStringField(entry, "path"),
    line,
    side: side === "LEFT" || side === "RIGHT" ? side : null,
    commitSha: readStringField(entry, "commit_id"),
    inReplyTo: readId(entry, "in_reply_to_id"),
    // GitHub drops a comment's position once the line it was on is gone.
    outdated: line === null && entry.position === null,
    url: githubPageUrl(readStringField(entry, "html_url")),
    createdAt,
    updatedAt: readStringField(entry, "updated_at") ?? createdAt,
  };
}

function issueCommentOf(entry: unknown): FeedbackRecord | null {
  if (!isPlainObject(entry)) {
    return null;
  }
  const id = readId(entry, "id");
  const author = authorOf(entry);
  const body = readStringField(entry, "body");
  const createdAt = readStringField(entry, "created_at");
  if (id === null || author === null || body === null || createdAt === null) {
    return null;
  }
  return {
    key: `issue_comment:${id}`,
    kind: "issue_comment",
    githubId: id,
    author,
    body,
    reviewState: null,
    path: null,
    line: null,
    side: null,
    commitSha: null,
    inReplyTo: null,
    outdated: false,
    url: githubPageUrl(readStringField(entry, "html_url")),
    createdAt,
    updatedAt: readStringField(entry, "updated_at") ?? createdAt,
  };
}

export interface FeedbackList {
  readonly records: readonly FeedbackRecord[];
  /** GitHub held more than one page, or an entry OnCue could not read. */
  readonly truncated: boolean;
}

async function readFeedbackList(
  deps: ReadDeps,
  token: string,
  path: string,
  parse: (entry: unknown) => FeedbackRecord | null | "skip",
): Promise<Read<FeedbackList>> {
  const answer = await readJson(deps, path, token);
  if (answer.kind !== "ok") {
    return answer;
  }
  if (!Array.isArray(answer.value)) {
    return malformed(200);
  }
  const parsed = answer.value.map(parse);
  return {
    kind: "ok",
    value: {
      records: parsed.filter(
        (entry): entry is FeedbackRecord => entry !== null && entry !== "skip",
      ),
      truncated: answer.hasNext || parsed.includes(null),
    },
  };
}

function sinceParameter(since: string | null): string {
  return since === null ? "" : `&since=${encodeURIComponent(since)}`;
}

/** A pull request's submitted reviews, one page, oldest first. */
export function listReviews(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  pullRequestNumber: number,
): Promise<Read<FeedbackList>> {
  return readFeedbackList(
    deps,
    token,
    `${repoPrefix(repo)}/pulls/${pullRequestNumber}/reviews?per_page=${FEEDBACK_PAGE_SIZE}`,
    reviewOf,
  );
}

/** A pull request's line comments changed at or after `since`, one page, oldest change first. */
export function listReviewComments(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  pullRequestNumber: number,
  since: string | null,
): Promise<Read<FeedbackList>> {
  return readFeedbackList(
    deps,
    token,
    `${repoPrefix(repo)}/pulls/${pullRequestNumber}/comments?sort=updated&direction=asc&per_page=${FEEDBACK_PAGE_SIZE}${sinceParameter(since)}`,
    reviewCommentOf,
  );
}

/** A pull request's conversation comments changed at or after `since`, one page. */
export function listIssueComments(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  pullRequestNumber: number,
  since: string | null,
): Promise<Read<FeedbackList>> {
  return readFeedbackList(
    deps,
    token,
    `${repoPrefix(repo)}/issues/${pullRequestNumber}/comments?per_page=${FEEDBACK_PAGE_SIZE}${sinceParameter(since)}`,
    issueCommentOf,
  );
}

/** GitHub's legacy base role: `maintain` already reads as `write`, `triage` as `read`. */
export type RepositoryPermission = "admin" | "write" | "read" | "none" | "unknown";

/**
 * What a user may do in the repository. A user who is not a collaborator
 * answers 404, which reads as `none`.
 */
export async function readAuthorPermission(
  deps: ReadDeps,
  token: string,
  repo: RepositoryPath,
  login: string,
): Promise<{ readonly kind: "ok"; readonly value: RepositoryPermission } | UpstreamFailure> {
  const answer = await readJson(
    deps,
    `${repoPrefix(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
    token,
  );
  if (answer.kind === "not_found") {
    return { kind: "ok", value: "none" };
  }
  if (answer.kind !== "ok") {
    return answer;
  }
  const permission = isPlainObject(answer.value)
    ? readStringField(answer.value, "permission")
    : null;
  if (permission === null) {
    return malformed(200);
  }
  const mapped: RepositoryPermission =
    permission === "maintain"
      ? "write"
      : permission === "triage"
        ? "read"
        : pick(permission, ["admin", "write", "read", "none"] as const);
  return { kind: "ok", value: mapped };
}
