/**
 * The pure half of the session-details sheets: what each one lists and says,
 * read from the session view alone, so the rules are tested without drawing.
 * Every string that comes from the sandbox or GitHub is shown as text.
 */
import {
  diffBody,
  type ParsedDiffFile,
  parseUnifiedDiff,
  splitPath,
  toolFailureCategory,
} from "@oncue/client";
import type {
  CheckView,
  CiView,
  FileChange,
  ReviewItemView,
  SessionView,
  ToolView,
} from "@oncue/protocol";

/** The session's changed files, in the order the session reported them. */
export function changedFiles(view: SessionView): readonly FileChange[] {
  return [...view.git.changedFiles.values()];
}

/** "+72 −3 · 4 files": the totals line under a sheet's title. */
export function totalsWords(view: SessionView): {
  readonly additions: number;
  readonly deletions: number;
  readonly files: number;
} {
  return {
    additions: view.git.additions,
    deletions: view.git.deletions,
    files: view.git.changedFiles.size,
  };
}

export function filesWord(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

/** A path as a row draws it: the name, and the folder under it ("." at the root). */
export function pathParts(path: string): { readonly name: string; readonly folder: string } {
  const { directory, name } = splitPath(path);
  return { name, folder: directory.length === 0 ? "." : directory.replace(/\/$/, "") };
}

/** OnCue's checks on the newest code, in the rail's words (record 13). */
export function checksLine(
  view: SessionView,
): { readonly words: string; readonly tone: "positive" | "danger" | "muted" } | null {
  const checks = [...view.verification.checks.values()];
  if (checks.length === 0) {
    return null;
  }
  if (checks.some((check) => check.status === "running" || check.status === "pending")) {
    return { words: "Checks are running now", tone: "muted" };
  }
  const run = view.run;
  const latest = run === null ? checks : checks.filter((check) => check.runId === run.runId);
  const judged = latest.length === 0 ? checks : latest;
  if (judged.some((check) => check.status === "failed")) {
    return { words: "Checks failed on the latest change", tone: "danger" };
  }
  if (judged.every((check) => check.status === "passed" || check.status === "skipped")) {
    return { words: "Checks passed on the latest change", tone: "positive" };
  }
  return { words: "Checks finished without a clear result", tone: "muted" };
}

type PullRequestView = NonNullable<SessionView["git"]["pullRequest"]>;

export type FileDiff =
  | { readonly kind: "lines"; readonly file: ParsedDiffFile }
  /** The patch is stored apart; the screen reads it, then calls `fileFromPatch`. */
  | { readonly kind: "artifact"; readonly artifactId: string }
  | { readonly kind: "too_large" }
  /** The session diff has nothing for this path (it changed nothing, or no diff arrived yet). */
  | { readonly kind: "missing" };

/** One file of the session's whole diff. */
export function fileDiff(view: SessionView, path: string): FileDiff {
  const diff = view.git.sessionDiff;
  if (diff === null) {
    return { kind: "missing" };
  }
  if (diff.body.kind === "artifact") {
    // On a phone one file is drawn at a time, so a stored patch is read and cut to the file.
    return { kind: "artifact", artifactId: diff.body.artifact.artifactId };
  }
  const body = diffBody(diff);
  if (body.kind === "too_large") {
    // The inline patch was cut, or is past the render limit as a whole: try the file alone.
    if (diff.truncated) {
      return { kind: "too_large" };
    }
    const file = fileFromPatch(diff.body.patch, path);
    return file === null ? { kind: "missing" } : { kind: "lines", file };
  }
  const file = body.files.get(path);
  return file === undefined ? { kind: "missing" } : { kind: "lines", file };
}

/** The lines one file may draw before the sheet says it is too large. */
export const MAX_FILE_DIFF_LINES = 3_000;

export function fileFromPatch(patch: string, path: string): ParsedDiffFile | null {
  const file = parseUnifiedDiff(patch).find((candidate) => candidate.path === path) ?? null;
  if (file === null) {
    return null;
  }
  const lines = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  return lines > MAX_FILE_DIFF_LINES ? null : file;
}

/** "Lines 12–18" for a hunk, by its place in the new file. */
export function hunkWords(hunk: ParsedDiffFile["hunks"][number]): string {
  const start = Math.max(hunk.newStart, 1);
  const end = Math.max(start, hunk.newStart + hunk.newLines - 1);
  return start === end ? `Line ${start}` : `Lines ${start}–${end}`;
}

export function hunkCounts(hunk: ParsedDiffFile["hunks"][number]): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of hunk.lines) {
    if (line.kind === "added") {
      additions += 1;
    } else if (line.kind === "removed") {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

/** The changed files before and after `path`, for the diff sheet's arrows. */
export function neighbours(
  files: readonly FileChange[],
  path: string,
): { readonly previous: string | null; readonly next: string | null } {
  const at = files.findIndex((file) => file.path === path);
  if (at < 0) {
    return { previous: null, next: null };
  }
  return { previous: files[at - 1]?.path ?? null, next: files[at + 1]?.path ?? null };
}

/** The lines of a tree listing artifact: one path each, blank lines dropped. */
export function listingPaths(text: string): readonly string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The pull request's state in one word, as the pill draws it. */
export function pullRequestWord(pullRequest: PullRequestView): string {
  switch (pullRequest.state) {
    case "draft":
      return "Draft";
    case "open":
      return "Open";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
    default:
      return String(pullRequest.state);
  }
}

/**
 * GitHub's link to the pull request. One the session adopted arrives without
 * a URL, so it is built from the repository and number. Only an https link on
 * github.com is ever opened.
 */
export function pullRequestUrl(
  pullRequest: PullRequestView,
  repository: string | null,
): string | null {
  const url =
    pullRequest.url ??
    (repository !== null && /^[\w.-]+\/[\w.-]+$/.test(repository)
      ? `https://github.com/${repository}/pull/${pullRequest.number}`
      : null);
  return url === null ? null : safeGitHubUrl(url);
}

export function safeGitHubUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.href : null;
  } catch {
    return null;
  }
}

export type CiTone = "passed" | "failed" | "running" | "neutral";

type CiCheck = NonNullable<CiView["head"]>["checks"][number];

/** How a GitHub check reads: passed, failed, still going, or neither. */
export function ciTone(check: CiCheck): CiTone {
  if (check.status !== "completed") {
    return "running";
  }
  switch (check.conclusion) {
    case "success":
      return "passed";
    case "failure":
    case "timed_out":
    case "startup_failure":
    case "action_required":
      return "failed";
    default:
      return "neutral";
  }
}

export function ciWord(check: CiCheck): string {
  if (check.status !== "completed") {
    return check.status === "in_progress" ? "Running" : "Waiting";
  }
  switch (check.conclusion) {
    case "success":
      return "Passed";
    case "failure":
      return "Failed";
    case "timed_out":
      return "Timed out";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Skipped";
    case "neutral":
      return "Neutral";
    case "action_required":
      return "Action required";
    case "startup_failure":
      return "Could not start";
    default:
      return "Unknown";
  }
}

/** Why GitHub's checks could not be read, in words. */
export function ciGapWords(failure: CiView["readFailure"]): string | null {
  switch (failure) {
    case null:
      return null;
    case "checks_permission_missing":
      return "The GitHub App can't read checks. Grant it Checks access on GitHub.";
    default:
      return "OnCue couldn't read GitHub's checks just now.";
  }
}

/** The review comments of the session's current pull request, newest first. */
export function reviewComments(view: SessionView): readonly ReviewItemView[] {
  const number = view.git.pullRequest?.number ?? null;
  return [...view.reviews.items.values()]
    .filter((item) => number === null || item.pullRequestNumber === number)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** "2m ago", "3h ago", "just now": when a push landed. */
export function agoWords(at: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(at)) / 1000));
  if (seconds < 45) {
    return "just now";
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** The newest push that landed, or null. */
export function latestPushAt(view: SessionView): string | null {
  let latest: string | null = null;
  for (const push of view.git.pushes.values()) {
    if (push.state === "completed" && (latest === null || push.at > latest)) {
      latest = push.at;
    }
  }
  return latest;
}

export type CommandEntry =
  | { readonly kind: "tool"; readonly at: string; readonly tool: ToolView }
  | { readonly kind: "check"; readonly at: string; readonly check: CheckView };

/**
 * Everything that ran, newest first, as the Commands sheet lists it: each
 * shell call and each check that started. Other tool calls (reads, edits) are
 * the timeline's, not commands.
 */
export function commandEntries(view: SessionView): readonly CommandEntry[] {
  const entries: CommandEntry[] = [];
  for (const tool of view.tools.values()) {
    if (tool.category === "shell" || tool.category === "verification") {
      entries.push({ kind: "tool", at: tool.requestedAt, tool });
    }
  }
  for (const check of view.verification.checks.values()) {
    const at = check.latest?.startedAt ?? check.attempts[0]?.startedAt ?? null;
    if (at !== null) {
      entries.push({ kind: "check", at, check });
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at));
}

/** The shell command for a shell call, else the runtime's title. */
export function commandLine(tool: Pick<ToolView, "category" | "input" | "title">): string {
  if (typeof tool.input === "object" && tool.input !== null) {
    const command = (tool.input as { readonly command?: unknown }).command;
    if (typeof command === "string" && command.trim().length > 0) {
      return command;
    }
  }
  return tool.title;
}

/** What a settled call printed, from its durable result, else its committed chunks. */
export function toolOutput(tool: ToolView): string {
  const result = tool.result;
  if (result !== null && result.kind === "inline") {
    const value: unknown = result.value;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const output = (value as { readonly output?: unknown }).output;
      if (typeof output === "string") {
        return output;
      }
    }
  }
  return tool.output.map((chunk) => chunk.text).join("");
}

/** The last `count` lines, and how many came before them. */
export function tailLines(
  text: string,
  count: number,
): { readonly text: string; readonly hidden: number } {
  const lines = text.replace(/\n$/, "").split("\n");
  if (text.length === 0) {
    return { text: "", hidden: 0 };
  }
  const hidden = Math.max(0, lines.length - count);
  return { text: lines.slice(hidden).join("\n"), hidden };
}

export type CommandState = "running" | "passed" | "failed" | "waiting";

export function toolState(tool: ToolView): CommandState {
  if (tool.failure !== null || toolFailureCategory(tool) !== null) {
    return "failed";
  }
  if (tool.result !== null) {
    return tool.exitCode !== null && tool.exitCode !== 0 ? "failed" : "passed";
  }
  return tool.startedAt === null ? "waiting" : "running";
}

export function checkState(check: CheckView): CommandState {
  switch (check.status) {
    case "passed":
    case "skipped":
      return "passed";
    case "failed":
    case "inconclusive":
      return "failed";
    case "pending":
      return "waiting";
    default:
      return "running";
  }
}

/** "4s", "11s", "1m 3s": how long a command took. */
export function durationWords(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** What the trailing word of a command row says: its time, or its exit code when it failed. */
export function toolMeta(tool: ToolView): string {
  const state = toolState(tool);
  if (state === "running") {
    return "Running";
  }
  if (state === "waiting") {
    return "Waiting";
  }
  if (tool.exitCode !== null && tool.exitCode !== 0) {
    return `exit ${tool.exitCode}`;
  }
  return tool.durationMs === null ? "" : durationWords(tool.durationMs);
}

export type IdleTimer = { readonly remainingMs: number; readonly totalMs: number };

/** The idle countdown while the sandbox waits to stop; null while it works or is gone. */
export function idleTimer(view: SessionView, now: number): IdleTimer | null {
  const { state, idleSince, stopAt } = view.sandbox;
  if (state !== "idle" || idleSince === null || stopAt === null) {
    return null;
  }
  const total = Date.parse(stopAt) - Date.parse(idleSince);
  if (!(total > 0)) {
    return null;
  }
  return { remainingMs: Math.max(0, Date.parse(stopAt) - now), totalMs: total };
}

/** "18m", "45s": the countdown in the ring. */
export function minutesLeft(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)}m`;
}
