/**
 * GitHub's CI results for the session branch's head (records 13 and 14),
 * shown in the Pull request tab and below OnCue's checks in the Tests tab.
 * Every line is GitHub's word, labelled as such: it is never OnCue's check,
 * never "Verified", and never changes OnCue's outcome. Names come from
 * GitHub and render as text nodes; links only to github.com.
 */
import { safeGitHubUrl } from "@/features/session/ContextRail";
import { TONE_TEXT_CLASS } from "@/features/status-tone";
import { cn } from "@/lib/utils";
import {
  GITHUB_CI_DISCLAIMER,
  type GitHubCheckLine,
  type GitHubCiCounts,
  githubCheckWords,
  githubCiSummary,
  pushedByWords,
} from "./github-ci-words";

export interface GitHubCiHead {
  readonly sha: string;
  readonly pushedBy: "oncue" | "other";
  readonly checks: readonly GitHubCheckLine[];
  readonly counts: GitHubCiCounts;
  /** GitHub held more checks than OnCue read. */
  readonly truncated: boolean;
}

/** Why OnCue could not read CI at all, when it could not. */
export type GitHubCiGap = "checks_permission_missing" | "checks_unreadable" | null;

const GAP_WORDS: Record<Exclude<GitHubCiGap, null>, string> = {
  checks_permission_missing:
    "OnCue cannot read CI yet: the GitHub App has not been granted the Checks permission.",
  checks_unreadable: "GitHub did not answer OnCue's last read of CI. It reads again soon.",
};

export function GitHubCiList({
  head,
  pushed,
  gap,
  compact = false,
}: {
  readonly head: GitHubCiHead | null;
  /** The session has pushed its branch, so CI can run on it. */
  readonly pushed: boolean;
  readonly gap: GitHubCiGap;
  /** The Tests tab's block, which says less about the head. */
  readonly compact?: boolean;
}) {
  if (!pushed) {
    return (
      <p className="text-[12px] text-muted-foreground" data-testid="github-ci-unpushed">
        Push the branch to see GitHub CI.
      </p>
    );
  }
  return (
    <div className="space-y-1.5" data-testid="github-ci">
      {gap === null ? null : (
        <p className="text-[12px] text-muted-foreground" data-testid="github-ci-gap">
          {GAP_WORDS[gap]}
        </p>
      )}
      {head === null ? (
        gap === null ? (
          <p className="text-[12px] text-muted-foreground" data-testid="github-ci-none">
            OnCue has not read CI for this branch yet.
          </p>
        ) : null
      ) : (
        <>
          {compact ? null : (
            <p className="text-[12px] text-muted-foreground" data-testid="github-ci-head">
              Reported by GitHub for <span className="font-mono">{head.sha.slice(0, 7)}</span> (
              {pushedByWords(head.pushedBy)}).
            </p>
          )}
          {head.checks.length === 0 ? null : (
            <ul className="space-y-1">
              {head.checks.map((check) => (
                <GitHubCheckRow key={check.checkRunId} check={check} />
              ))}
            </ul>
          )}
          <p className="text-[12px] text-text" data-testid="github-ci-summary">
            {githubCiSummary(head.counts)}
            {head.truncated ? " GitHub holds more checks than OnCue read." : ""}
          </p>
        </>
      )}
      <p className="text-[12px] text-muted-foreground" data-testid="github-ci-disclaimer">
        {GITHUB_CI_DISCLAIMER}
      </p>
    </div>
  );
}

function GitHubCheckRow({ check }: { readonly check: GitHubCheckLine }) {
  const words = githubCheckWords(check);
  const url = safeGitHubUrl(check.detailsUrl);
  const name = <span className="min-w-0 truncate text-text">{check.name}</span>;
  return (
    <li
      className="flex items-baseline gap-2 text-[12px]"
      data-testid="github-ci-check"
      data-check-run-id={check.checkRunId}
    >
      {url === null ? (
        name
      ) : (
        <a
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          className="min-w-0 truncate underline-offset-2 hover:underline"
        >
          {name}
        </a>
      )}
      <span className="shrink-0 text-muted-foreground">{check.app}</span>
      <span
        className={cn(
          "ml-auto shrink-0",
          words.tone === "plain" ? "text-muted-foreground" : TONE_TEXT_CLASS[words.tone],
        )}
        data-testid="github-ci-check-state"
      >
        {words.word}
      </span>
    </li>
  );
}
