/**
 * The side panel's Pull request tab. A new branch is named at its first push
 * (record 07), or when the person asks the agent to rename it, and is shown,
 * not edited; until then it has no name. Push and Create draft PR are the user's
 * buttons; the pull request itself is linked, and every push updates it.
 */

import { type CommandOutcome, gitButtonStates } from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import type { SessionView } from "@oncue/protocol";
import {
  ArrowUpFromLine,
  ArrowUpRight,
  CircleCheckBig,
  GitBranch,
  GitMerge,
  GitPullRequest,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { GitHubCiList } from "@/features/verification/GitHubCi";
import { githubCiGap, githubCiHead } from "@/features/verification/github-ci-view";
import { cn } from "@/lib/utils";
import { safeGitHubUrl } from "./ContextRail";
import { type FeedbackActions, FixCiControl, ReviewComments } from "./FeedbackControls";
import { PaneEmpty } from "./PaneEmpty";

/** The Push and Create PR buttons' commands (record 07); absent on a read-only surface. */
export interface GitActions {
  readonly push: (pushAnyway: boolean) => Promise<CommandOutcome | null>;
  readonly openPullRequest: () => Promise<CommandOutcome | null>;
  /** Reads GitHub's CI again (records 07 and 14); absent where nothing can be sent. */
  readonly refreshCi?: () => Promise<CommandOutcome | null>;
  /** Fix CI, Address feedback, and Dismiss (records 14 and 16); absent where nothing can be sent. */
  readonly feedback?: FeedbackActions;
  /** Update from base and the cleanup button; absent on a surface that offers neither. */
  readonly updateFromBase?: () => Promise<CommandOutcome | null>;
  readonly cleanup?: () => Promise<CommandOutcome | null>;
  /** Sends the fixed message asking the agent to resolve the named files' conflicts. */
  readonly askToResolve?: (files: readonly string[]) => Promise<unknown>;
}

export interface BranchEditing {
  /** The session's branch; null until its first push or a rename names it. */
  readonly named: string | null;
  /** The branch the session started from; null for the default branch or an older session. */
  readonly baseBranch?: string | null;
  /** The session works directly on an existing branch, so `named` is that branch from the start. */
  readonly existing?: boolean;
  /** `owner/name`, for the link to a pull request the session adopted rather than opened. */
  readonly repository?: string;
  /** The Push and Create PR buttons; absent where nothing can be sent. */
  readonly actions?: GitActions;
}

/**
 * GitHub's link to a pull request. One the session adopted arrives without a
 * URL, so it is built from the repository and number; `safeGitHubUrl` still
 * judges the result.
 */
export function pullRequestUrl(
  url: string | null,
  repository: string | undefined,
  number: number,
): string | null {
  if (url !== null) {
    return safeGitHubUrl(url);
  }
  return repository === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repository)
    ? null
    : safeGitHubUrl(`https://github.com/${repository}/pull/${number}`);
}

export function PullRequestPane({ view, branch }: { view: SessionView; branch: BranchEditing }) {
  const pullRequest = view.git.pullRequest;
  const states = gitButtonStates(view, { existingBranch: branch.existing === true });
  // Each button is off while its command is out and until the view moves on
  // (a push, a refusal, a pull request), and says why when it fails.
  const moved = `${view.run?.runId ?? ""}:${view.git.pushes.size}:${view.git.refusal?.at ?? ""}`;
  const pushAction = useCommandAction(moved);
  const pushAnywayAction = useCommandAction(moved);
  const pullRequestAction = useCommandAction(`${pullRequest?.number ?? ""}:${moved}`);
  // A Refresh whose read changes nothing moves no subject, so it rests once accepted.
  const refreshAction = useCommandAction(view.ci.lastReadAt ?? "", { holdAfterAck: false });
  const updateAction = useCommandAction(`${view.git.baseUpdate?.at ?? ""}:${moved}`);
  const cleanupAction = useCommandAction(`${view.git.branchDeleted?.at ?? ""}:${moved}`);
  const actions = branch.actions;
  const url =
    pullRequest === null
      ? null
      : pullRequestUrl(pullRequest.url, branch.repository, pullRequest.number);
  const baseSentence =
    branch.existing === true
      ? "An existing branch: the session pushes to it directly, and adopts its open pull request."
      : `Started from ${branch.baseBranch ?? "the default branch"}.`;

  const pushButtons =
    actions === undefined ? null : (
      <>
        <Button
          variant="outline"
          size="sm"
          data-testid="git-push"
          disabled={states.pushOff !== null || pushAction.busy}
          aria-busy={pushAction.busy}
          onClick={() => void pushAction.run(() => actions.push(false))}
          className={ACTION}
        >
          <ArrowUpFromLine className="size-3.5" aria-hidden="true" />
          Push
        </Button>
        {states.offersPushAnyway && states.pushOff === null ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="git-push-anyway"
            disabled={pushAnywayAction.busy}
            onClick={() => void pushAnywayAction.run(() => actions.push(true))}
            className={ACTION}
          >
            Push anyway
          </Button>
        ) : null}
      </>
    );
  const updateButton =
    actions?.updateFromBase === undefined ? null : (
      <Button
        variant="outline"
        size="sm"
        data-testid="git-update-from-base"
        disabled={states.updateOff !== null || updateAction.busy}
        aria-busy={updateAction.busy}
        onClick={() => {
          const update = actions.updateFromBase;
          if (update !== undefined) {
            void updateAction.run(update);
          }
        }}
        className={ACTION}
      >
        <GitMerge className="size-3.5" aria-hidden="true" />
        Update from {branch.baseBranch ?? "base"}
      </Button>
    );
  const createButton =
    actions === undefined || pullRequest !== null ? null : (
      <Button
        variant="outline"
        size="sm"
        data-testid="git-open-pull-request"
        disabled={states.pullRequestOff !== null || pullRequestAction.busy}
        aria-busy={pullRequestAction.busy}
        onClick={() => void pullRequestAction.run(() => actions.openPullRequest())}
        className={ACTION}
      >
        <GitPullRequest className="size-3.5" aria-hidden="true" />
        Create draft PR
      </Button>
    );
  // Why a button is off, and what went wrong with the last press.
  const pushNotes = (
    <>
      {actions === undefined || states.pushOff === null ? null : (
        <p className="text-[12px] text-muted-foreground" data-testid="git-push-off">
          {states.pushOff}
        </p>
      )}
      {pushAction.problem === null ? null : (
        <p role="status" className="text-[12px] text-danger" data-testid="git-push-problem">
          {pushAction.problem}
        </p>
      )}
    </>
  );
  const updateNotes =
    actions?.updateFromBase === undefined ? null : (
      <>
        {states.updateOff === null ? null : (
          <p className="text-[12px] text-muted-foreground" data-testid="git-update-off">
            {states.updateOff}
          </p>
        )}
        {states.baseUpdateLine === null ? null : (
          <p className="text-[12px] text-text" data-testid="git-base-update">
            {states.baseUpdateLine}
          </p>
        )}
        {states.conflictFiles.length === 0 ? null : (
          <>
            <ul className="font-mono text-[12px] text-text" data-testid="git-conflict-files">
              {states.conflictFiles.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
            {actions.askToResolve === undefined ? null : (
              <Button
                variant="outline"
                size="sm"
                data-testid="git-ask-to-resolve"
                onClick={() => void actions.askToResolve?.(states.conflictFiles)}
                className={ACTION}
              >
                Ask the agent to resolve
              </Button>
            )}
          </>
        )}
      </>
    );
  const createNotes =
    actions === undefined || pullRequest !== null ? null : (
      <>
        {states.pullRequestOff === null ? null : (
          <p className="text-[12px] text-muted-foreground" data-testid="git-open-pull-request-off">
            {states.pullRequestOff}
          </p>
        )}
        {pullRequestAction.problem === null ? null : (
          <p role="status" className="text-[12px] text-danger">
            {pullRequestAction.problem}
          </p>
        )}
      </>
    );
  const refusal =
    states.refusal === null ? null : (
      <p role="status" className="text-[12px] text-text" data-testid="git-refusal">
        {states.refusal}
      </p>
    );

  // Nothing has been pushed, named, opened or refused: the pane is its
  // buttons and a sentence, in the middle, rather than four empty sections.
  const untouched =
    branch.named === null &&
    branch.existing !== true &&
    pullRequest === null &&
    view.git.pushes.size === 0 &&
    view.ci.head === null &&
    states.refusal === null &&
    states.baseUpdateLine === null &&
    states.conflictFiles.length === 0 &&
    states.branchDeletedLine === null;
  if (untouched) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="panel-pull-request">
        <PaneEmpty
          icon={<GitPullRequest aria-hidden="true" />}
          title="No pull request yet"
          actions={
            actions === undefined ? null : (
              <>
                {pushButtons}
                {createButton}
                {updateButton}
              </>
            )
          }
        >
          <p>
            <span data-testid="panel-branch-unnamed">
              The branch is named when the session first pushes.
            </span>{" "}
            <span data-testid="panel-branch-base">{baseSentence}</span>
          </p>
          {pushNotes}
          {createNotes}
          {updateNotes}
        </PaneEmpty>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="panel-pull-request">
      <div className={CARDS}>
        <section>
          <h3 className={HEADING}>
            <GitBranch className="size-4 text-muted-foreground" aria-hidden="true" />
            Branch
          </h3>
          {branch.named === null ? (
            <p
              className="mt-2.5 text-[13px] text-muted-foreground"
              data-testid="panel-branch-unnamed"
            >
              Named when the session first pushes.
            </p>
          ) : (
            <p
              className="mt-2.5 break-all font-mono text-[13px] text-text leading-5"
              data-testid="panel-branch-name"
            >
              {branch.named}
            </p>
          )}
          <p className="mt-1 text-[12px] text-muted-foreground" data-testid="panel-branch-base">
            {baseSentence}
          </p>
          {pushButtons === null && updateButton === null ? null : (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {pushButtons}
              {updateButton}
            </div>
          )}
          <div className="mt-2 space-y-1.5 empty:hidden">
            {pushNotes}
            {updateNotes}
            {refusal}
          </div>
        </section>

        <section>
          <h3 className={HEADING}>
            <GitPullRequest className="size-4 text-muted-foreground" aria-hidden="true" />
            Pull request
          </h3>
          {pullRequest === null ? (
            <div className="mt-2.5 space-y-2">
              <p className="text-[13px] text-muted-foreground">None yet.</p>
              {createButton}
              {createNotes}
            </div>
          ) : url === null ? (
            <p className="mt-2.5 text-[13px] text-text">
              #{pullRequest.number} · {pullRequest.state}
            </p>
          ) : (
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              data-testid="pull-request-link"
              className="group mt-2.5 block rounded-md outline-none focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
            >
              <span className="block text-[12px] text-muted-foreground">
                #{pullRequest.number} ·{" "}
                <span
                  className={PR_STATE_CLASS[pullRequest.state] ?? ""}
                  data-testid="pull-request-state"
                >
                  {pullRequest.state}
                </span>
              </span>
              <span className="mt-0.5 flex items-start gap-1.5 font-medium text-[14px] text-text leading-5 underline-offset-2 group-hover:underline">
                {pullRequest.title ?? "Open on GitHub"}
                <ArrowUpRight
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              </span>
            </a>
          )}
          {pullRequest?.baseBranch == null ? null : (
            <p className="mt-1.5 text-[12px] text-muted-foreground" data-testid="pull-request-base">
              Into {pullRequest.baseBranch}
            </p>
          )}
          {!states.offersCleanup || actions?.cleanup === undefined ? null : (
            <div className="mt-3 space-y-2 border-border border-t pt-3">
              <p className="text-[12px] text-muted-foreground">
                The pull request is {pullRequest?.state}. Deleting the branch on GitHub also deletes
                its saved checkpoint; GitHub can restore the branch from the pull request.
              </p>
              <Button
                variant="outline"
                size="sm"
                data-testid="git-cleanup"
                disabled={cleanupAction.busy}
                aria-busy={cleanupAction.busy}
                onClick={() => {
                  const cleanup = actions.cleanup;
                  if (cleanup !== undefined) {
                    void cleanupAction.run(cleanup);
                  }
                }}
                className={ACTION}
              >
                Delete branch
              </Button>
            </div>
          )}
          {states.branchDeletedLine === null ? null : (
            <p className="mt-2 text-[12px] text-text" data-testid="git-branch-deleted">
              {states.branchDeletedLine}
            </p>
          )}
        </section>

        <section data-testid="panel-github-ci">
          <h3 className={HEADING}>
            <CircleCheckBig className="size-4 text-muted-foreground" aria-hidden="true" />
            GitHub CI
            {actions?.refreshCi === undefined ? null : (
              <Button
                variant="ghost"
                size="sm"
                data-testid="github-ci-refresh"
                disabled={refreshAction.busy}
                aria-busy={refreshAction.busy}
                onClick={() => {
                  const refresh = actions.refreshCi;
                  if (refresh !== undefined) {
                    void refreshAction.run(refresh);
                  }
                }}
                className="-my-1 -mr-1.5 ml-auto h-7 gap-1.5 rounded-md px-2 font-normal text-[12px] text-muted-foreground hover:text-text"
              >
                <RefreshCw
                  className={cn("size-3.5", refreshAction.busy ? "animate-spin" : "")}
                  aria-hidden="true"
                />
                Refresh
              </Button>
            )}
          </h3>
          <div className="mt-2.5 space-y-2">
            <GitHubCiList
              head={githubCiHead(view)}
              pushed={branch.named !== null && (view.ci.head !== null || hasPushed(view, branch))}
              gap={githubCiGap(view)}
            />
            {actions?.feedback === undefined ? null : (
              <FixCiControl view={view} actions={actions.feedback} />
            )}
            {refreshAction.problem === null ? null : (
              <p role="status" className="text-[12px] text-danger">
                {refreshAction.problem}
              </p>
            )}
          </div>
        </section>

        {pullRequest === null ? null : <ReviewComments view={view} actions={actions?.feedback} />}
      </div>
    </div>
  );
}

/** The pane's sections as cards in one column that stops growing on a wide panel. */
const CARDS =
  "mx-auto w-full max-w-2xl space-y-3 p-4 [&>section]:rounded-xl [&>section]:border [&>section]:border-border [&>section]:bg-card [&>section]:p-4";
const HEADING = "flex items-center gap-2 font-medium text-[13px] text-text";
// A soft fill and no outline, as the empty panes' buttons have.
const ACTION =
  "h-8 gap-1.5 rounded-lg border-transparent bg-hover px-3 text-[12px] hover:bg-hover-strong";

/** A pull request's state as its word's colour; a state not named here is drawn quietly. */
const PR_STATE_CLASS: Partial<Record<string, string>> = {
  open: "text-positive",
  merged: "text-accent-text",
  closed: "text-danger",
};

/** Whether the session's branch is on GitHub: a push landed, or it is an existing branch. */
function hasPushed(view: SessionView, branch: BranchEditing): boolean {
  return (
    branch.existing === true ||
    [...view.git.pushes.values()].some((push) => push.state === "completed")
  );
}
