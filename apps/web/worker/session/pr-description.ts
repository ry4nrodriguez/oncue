// The agent's title, body, and branch name for its pull request (record 07).
// A description is text, not authority: it only names what the policy already
// allows. It is still bounded per run, because every admitted frame is a stored row.
import type { FileChange, PayloadOf } from "@oncue/protocol";
import { codeSpanText, plainMarkdownLine } from "../github/agent-text";
import { withoutAttribution } from "../github/attribution";

export const MAX_DESCRIPTIONS_PER_RUN = 10;
/** Looser than the bridge's own limit of 30 (record 07), so an honest bridge never meets it. */
export const MAX_COMMITS_PER_RUN = 50;

export type DescriptionRefusal = "description_run_not_running" | "too_many_descriptions";
export type CommitRefusal = "commit_run_not_running" | "too_many_commits";

/** OpenCode runs tools in parallel, so a call can land while another waits on an approval. */
export const LIVE_RUN_STATES: ReadonlySet<string> = new Set([
  "running",
  "waiting_for_approval",
  "paused",
]);

export function decideDescription(context: {
  /** The frame names the session's current run, and that run is live (`LIVE_RUN_STATES`). */
  readonly runRunning: boolean;
  readonly admittedThisRun: number;
}): { readonly kind: "admit" } | { readonly kind: "refuse"; readonly reason: DescriptionRefusal } {
  if (!context.runRunning) {
    return { kind: "refuse", reason: "description_run_not_running" };
  }
  if (context.admittedThisRun >= MAX_DESCRIPTIONS_PER_RUN) {
    return { kind: "refuse", reason: "too_many_descriptions" };
  }
  return { kind: "admit" };
}

/** The same judgement for the agent's `git.committed` events, against their own bound. */
export function decideCommit(context: {
  readonly runRunning: boolean;
  readonly admittedThisRun: number;
}): { readonly kind: "admit" } | { readonly kind: "refuse"; readonly reason: CommitRefusal } {
  if (!context.runRunning) {
    return { kind: "refuse", reason: "commit_run_not_running" };
  }
  if (context.admittedThisRun >= MAX_COMMITS_PER_RUN) {
    return { kind: "refuse", reason: "too_many_commits" };
  }
  return { kind: "admit" };
}

/** The object's one row: the latest value of each field, and which version GitHub last got. */
export interface StoredDescription {
  readonly title: string | null;
  readonly body: string | null;
  readonly branchName: string | null;
  /** One more for each admitted description. */
  readonly version: number;
  /** The version whose title and body the pull request last took; 0 before any. */
  readonly appliedVersion: number;
}

/** Attribution dropped; a field left with nothing in it counts as not given. */
function cleaned(text: string | null): string | null {
  if (text === null) {
    return null;
  }
  const clean = withoutAttribution(text);
  return clean === "" ? null : clean;
}

/**
 * A field the new description leaves null keeps the stored value. Title and
 * body are sandbox text, so attribution lines are dropped here as well as in
 * the bridge (record 07).
 */
export function mergeDescription(
  stored: StoredDescription | null,
  payload: PayloadOf<"pull_request.described">,
): StoredDescription {
  return {
    title: cleaned(payload.title) ?? stored?.title ?? null,
    body: cleaned(payload.body) ?? stored?.body ?? null,
    branchName: payload.branchName ?? stored?.branchName ?? null,
    version: (stored?.version ?? 0) + 1,
    appliedVersion: stored?.appliedVersion ?? 0,
  };
}

export interface PullRequestText {
  readonly title: string;
  /** What goes above OnCue's footer and verification section. */
  readonly summary: string;
  /** The summary is OnCue's own, built from the branch's commits and the session's diff. */
  readonly generated: boolean;
  /** Non-null when the pull request has not yet taken the agent's latest description. */
  readonly rewrite: { readonly title: string; readonly summary: string } | null;
}

/** The description holds words of the agent's own, as the bridge's `git_push` gate counts them. */
export function hasDescription(description: StoredDescription | null): boolean {
  return description !== null && (description.title !== null || description.body !== null);
}

/**
 * The agent's words; else the session's title, with a summary OnCue built
 * from facts it holds when there are any (`fallbackSummary`); else the branch.
 */
export function pullRequestText(
  description: StoredDescription | null,
  sessionTitle: string | null,
  branch: string,
  fallback: string | null = null,
): PullRequestText {
  const title = description?.title ?? sessionTitle ?? `OnCue: ${branch}`;
  const body = description?.body ?? null;
  const generated = body === null && fallback !== null;
  const summary = body ?? fallback ?? title;
  const unapplied =
    hasDescription(description) &&
    (description as StoredDescription).version > (description as StoredDescription).appliedVersion;
  return { title, summary, generated, rewrite: unapplied ? { title, summary } : null };
}

/** At most this many commit subjects and changed files in OnCue's own summary. */
export const FALLBACK_MAX_COMMITS = 20;
export const FALLBACK_MAX_FILES = 30;
const MAX_SUBJECT_CHARS = 120;
const MAX_PATH_CHARS = 200;

export interface FallbackFacts {
  /** The newest commit messages on the branch, newest first, at most `FALLBACK_MAX_COMMITS + 1`. */
  readonly commitMessages: readonly string[];
  /** How many commits the session reported in all, counted up to `commitCountCap`. */
  readonly commitCount: number;
  /** The count stopped here, so there may be more. */
  readonly commitCountCap: number;
  /** The session's newest diff against its base, or null when the object holds none. */
  readonly diff: {
    readonly files: readonly FileChange[];
    readonly additions: number;
    readonly deletions: number;
  } | null;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function fileLine(file: FileChange): string {
  const path = `\`${codeSpanText(file.path, MAX_PATH_CHARS) || "file"}\``;
  const counts = `+${file.additions} -${file.deletions}`;
  if (file.status === "renamed" && file.previousPath !== undefined) {
    const from = codeSpanText(file.previousPath, MAX_PATH_CHARS) || "file";
    return `- \`${from}\` renamed to ${path} (${counts})`;
  }
  return `- ${path} (${file.status === "modified" ? "" : `${file.status}, `}${counts})`;
}

/**
 * Record 07: the summary of a pull request the agent did not describe, from
 * what the object already holds. Commit subjects and paths are sandbox text,
 * so each is cut to one plain line. It says nothing about tests: OnCue's
 * verification section does. Null when there is nothing to say.
 */
export function fallbackSummary(facts: FallbackFacts): string | null {
  const sections: string[] = [];
  const subjects = facts.commitMessages
    .map((message) => {
      // The first line: everything from the first line break on goes.
      const subject = withoutAttribution(message).replace(/\n[\s\S]*/, "");
      return plainMarkdownLine(subject, MAX_SUBJECT_CHARS);
    })
    .filter((subject) => subject !== "");
  if (subjects.length > 0) {
    const shown = subjects.slice(0, FALLBACK_MAX_COMMITS).reverse();
    const total = Math.max(facts.commitCount, subjects.length);
    const earlier = total - shown.length;
    const lines = ["## Commits", "", ...shown.map((subject) => `- ${subject}`)];
    if (earlier > 0) {
      const capped = facts.commitCount >= facts.commitCountCap;
      lines.push(
        `- and ${capped ? "at least " : ""}${plural(earlier, "earlier commit", "earlier commits")}`,
      );
    }
    sections.push(lines.join("\n"));
  }
  const diff = facts.diff;
  if (diff !== null && diff.files.length > 0) {
    const lines = [
      "## Files changed",
      "",
      `${plural(diff.files.length, "file", "files")}, +${diff.additions} -${diff.deletions} lines.`,
      "",
      ...diff.files.slice(0, FALLBACK_MAX_FILES).map(fileLine),
    ];
    const more = diff.files.length - FALLBACK_MAX_FILES;
    if (more > 0) {
      lines.push(`- and ${plural(more, "more file", "more files")}`);
    }
    sections.push(lines.join("\n"));
  }
  return sections.length === 0 ? null : sections.join("\n\n");
}
