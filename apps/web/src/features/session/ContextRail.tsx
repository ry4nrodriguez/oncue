/**
 * The session rail: a panel down the right of the conversation that says where
 * the session stands and holds what the person can do about it. Each kind of
 * thing has its own section: anything waiting on them, the environment
 * (sandbox, repository, branch), Push and Create PR, the changes, OnCue's
 * checks, the context window, and the session's settings. The header's list
 * button opens and closes it.
 */

import type { ContextMeterView } from "@oncue/client";
import {
  AGENT_LEVEL_HINTS,
  AGENT_LEVEL_LABELS,
  AGENT_LEVELS,
  type AgentLevel,
  agentLevelOf,
  type CommandOutcome,
  currentSandboxAction,
  DEFAULT_POLICY,
  diffForScope,
  filesWord,
  formatWholeElapsed,
  gitButtonStates,
  openPermissionApproval,
  PULL_REQUEST_OFF,
  policyForLevel,
  runningAgents,
  runningAgentsLabel,
  type SandboxPhase,
  type SessionPolicy,
  sandboxIsLive,
  sandboxRunningMs,
} from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import { displayStatusOf, type SessionView } from "@oncue/protocol";
import { ArrowUp, ExternalLink, GitBranch, GitPullRequest, TriangleAlert, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { GitHubMark, ModalMark } from "@/components/brand/icons";
import { ROW_ACTION } from "@/components/ui/button-classes";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ChangeCounts, DimmedPath } from "@/features/diff/ChangeCard";
import { useNow } from "@/features/session/use-now";
import { TONE_DOT_CLASS } from "@/features/status-tone";
import { checksStateOf } from "@/features/verification/checks-state";
import { ChecksBeforePushSwitch, RailChecksState } from "@/features/verification/RailChecks";
import { cn } from "@/lib/utils";
import { namedBranch } from "./branch";
import type { SubmitResult } from "./Composer";
import { ContextBreakdown } from "./ContextMeter";
import { canContinue, continueNeedsNewKey, MODEL_CONNECTIONS_PATH } from "./composer-state";
import {
  KEY_GUIDANCE,
  modelFailureNote,
  modelFailureNoteText,
  pausedModelFailureOf,
  type RunConnectionState,
} from "./model-failure";

/** The rail's "Agent can" choice, written as a `policy.set` with action `set`. */
export type PolicySwitch = {
  readonly policyVersion: number;
  readonly commit: SessionPolicy["commit"];
  readonly push: SessionPolicy["push"];
  readonly pullRequest: SessionPolicy["pullRequest"];
  readonly agentPush: "ask" | "off";
};

/** The Push and Create PR buttons' commands (record 07). */
export interface RailGitActions {
  /** With `openPullRequest`, the draft pull request follows the push once it lands. */
  readonly push: (pushAnyway: boolean, openPullRequest?: boolean) => Promise<CommandOutcome | null>;
  readonly openPullRequest: () => Promise<CommandOutcome | null>;
}

/** A plain anchor rather than a router link, since session views render outside a router in tests. */
export function ModelConnectionsLink({ className }: { className?: string }) {
  return (
    <a
      href={MODEL_CONNECTIONS_PATH}
      data-testid="model-connections-link"
      className={cn("mt-1 inline-block text-text underline underline-offset-2", className)}
    >
      Open Model providers
    </a>
  );
}

const LOST_LINE = "Work stopped when the sandbox was lost. Continue from the last checkpoint.";
const STOPPED_LINE = "The sandbox stopped. Continue from the last checkpoint.";

/** The rail lists this many changed files before "N more". */
export const RAIL_VISIBLE_FILES = 5;

/** Only GitHub's own https URL is linked; anything else is shown as text. */
export function safeGitHubUrl(url: string | null): string | null {
  if (url === null) {
    return null;
  }
  try {
    const parsed = new URL(url);
    // The value came from GitHub's API, but the link is drawn from stored text.
    return parsed.protocol === "https:" && parsed.hostname === "github.com"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

/** GitHub's page for `owner/name`, or null for anything not shaped like one. */
export function repositoryUrl(repository: string | null): string | null {
  return repository === null || !/^[\w.-]+\/[\w.-]+$/.test(repository)
    ? null
    : safeGitHubUrl(`https://github.com/${repository}`);
}

const SMALL_BUTTON =
  "inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-border px-2.5 text-[12px] text-text transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent";

/** Push and Create PR: the rail's two main actions, sized to be found first. */
const ACTION_BUTTON =
  "inline-flex h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border px-2.5 font-medium text-[13px] text-text transition-colors enabled:hover:bg-hover disabled:cursor-default disabled:opacity-50";

const PRIMARY_ACTION =
  "border-transparent bg-text text-canvas enabled:hover:bg-text enabled:hover:opacity-90";

/** A quiet word-sized action in a section's heading, such as Review or Run checks. */
const HEADING_ACTION =
  "-mr-1.5 rounded-md px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-hover hover:text-text disabled:opacity-60";

const ICON_LINK =
  "flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-accent";

function Section({
  title,
  testId,
  label,
  aside,
  children,
}: {
  /** The heading; absent for a section that needs none, which then takes `label` as its name. */
  title?: string;
  testId: string;
  label?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      data-testid={testId}
      aria-label={title ?? label}
      className="border-border-soft border-b px-4 py-3.5 last:border-b-0"
    >
      {title === undefined ? null : (
        <div className="mb-1.5 flex min-h-6 items-center justify-between gap-2">
          <h3 className="font-medium text-[13px] text-muted-foreground">{title}</h3>
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

function Row({
  icon,
  children,
  aside,
  testId,
}: {
  icon: ReactNode;
  children: ReactNode;
  aside?: ReactNode;
  testId?: string | undefined;
}) {
  return (
    <div data-testid={testId} className="flex min-h-8 items-center gap-2.5 text-[13px] text-text">
      <span className="flex w-4 shrink-0 justify-center text-faint">{icon}</span>
      <span className="min-w-0 flex-1">{children}</span>
      {aside}
    </div>
  );
}

const SANDBOX_DOT: Record<SandboxPhase, string> = {
  none: "bg-faint",
  starting: `${TONE_DOT_CLASS.caution} motion-safe:animate-pulse`,
  running: TONE_DOT_CLASS.positive,
  stopped: "bg-faint",
  failed: TONE_DOT_CLASS.danger,
};

/** What a sandbox that is not up means for the person; said on hover, not under the row. */
const SANDBOX_HINT: Partial<Record<SandboxPhase, string>> = {
  none: "Starts with your first message",
  stopped: "Starts again with your next message",
  failed: "Starts again with your next message",
};

/** A branch name longer than this is cut in its middle. */
const BRANCH_FITS = 28;
/** The end of a long branch name that always stays in view: its suffix tells two branches apart. */
const BRANCH_TAIL = 10;

/**
 * A branch name in one line. A long one loses its middle, never its end, and
 * the cut moves with the rail's width; hovering or focusing it shows the whole
 * name and where the branch came from.
 */
function BranchName({ name, origin }: { name: string; origin: string | null }) {
  const long = name.length > BRANCH_FITS;
  const head = long ? name.slice(0, -BRANCH_TAIL) : name;
  const tail = long ? name.slice(-BRANCH_TAIL) : "";
  return (
    <Tooltip>
      <TooltipTrigger
        delay={150}
        // A button, so a keyboard reaches the full name as a pointer does.
        type="button"
        data-testid="rail-branch-name"
        className="flex min-w-0 max-w-full cursor-default rounded-sm text-left font-mono text-[12px] outline-none focus-visible:ring-1 focus-visible:ring-border"
      >
        <span className="truncate">{head}</span>
        {tail === "" ? null : <span className="shrink-0">{tail}</span>}
      </TooltipTrigger>
      <TooltipContent className="max-w-[min(92vw,480px)] break-all" data-testid="rail-branch-tip">
        <span className="block font-mono">{name}</span>
        {origin === null ? null : <span className="block opacity-70">{origin}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

/** Brings the open approval or question card into view and focuses it, for keyboard and screen reader users. */
function showCard(testId = "approval-card"): void {
  const card = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (card === null) {
    return;
  }
  card.scrollIntoView({ block: "center" });
  card.setAttribute("tabindex", "-1");
  card.focus({ preventScroll: true });
}

/** Commits made since the newest push that landed; all of them before any push. */
export function unpushedCommits(view: SessionView): number {
  const landed = [...view.git.pushes.values()]
    .filter((push) => push.state === "completed")
    .map((push) => push.at)
    .sort()
    .at(-1);
  return landed === undefined
    ? view.git.commits.length
    : view.git.commits.filter((commit) => commit.date > landed).length;
}

/**
 * What the agent may do with its work by itself (record 07). One choice of
 * three, written to the session's policy; the person's own Push and Create PR
 * work at every level.
 */
function AgentCan({
  policy,
  existingBranch,
  onSetPolicy,
}: {
  policy: SessionPolicy;
  existingBranch: boolean;
  onSetPolicy: (change: PolicySwitch) => Promise<CommandOutcome> | undefined;
}) {
  const action = useCommandAction(policy.version);
  // With pushing off for the session no level is in force, and choosing one turns it back on.
  const level = policy.push === "never" ? null : agentLevelOf(policy);
  function choose(next: AgentLevel) {
    if (next === level) {
      return;
    }
    const change = policyForLevel(next, policy);
    void action.run(
      () =>
        onSetPolicy({
          policyVersion: policy.version,
          commit: change.commit,
          push: change.push,
          pullRequest: change.pullRequest,
          agentPush: change.agentPush,
        }) ?? null,
    );
  }
  // The usual meaning of each level is on its button's hover; only an exception is spelled out.
  const exception =
    level === null
      ? "Pushing is off for this session. Choosing one turns it back on."
      : existingBranch && level === "itself"
        ? "On a branch that already existed, it still asks first."
        : null;
  return (
    <div data-testid="rail-agent-can">
      <p className="mb-1.5 text-[13px] text-text" id="rail-agent-can-label">
        Agent pushes and opens pull requests
      </p>
      {/* biome-ignore lint/a11y/useSemanticElements: a row of pressed buttons, as the effort picker is */}
      <div
        role="group"
        aria-labelledby="rail-agent-can-label"
        className="flex rounded-lg bg-track p-0.5"
      >
        {AGENT_LEVELS.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === level}
            disabled={action.busy}
            title={AGENT_LEVEL_HINTS[option]}
            data-testid={`rail-agent-can-${option}`}
            onClick={() => choose(option)}
            className={cn(
              "h-7 flex-auto whitespace-nowrap rounded-md px-1.5 text-[12px] text-text outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent",
              option === level ? "bg-thumb shadow-sm" : "hover:bg-hover-strong",
            )}
          >
            {AGENT_LEVEL_LABELS[option]}
          </button>
        ))}
      </div>
      {exception === null ? null : (
        <p className="mt-1.5 text-[12px] text-faint" data-testid="rail-agent-can-hint">
          {exception}
        </p>
      )}
      {action.problem === null ? null : (
        <p role="status" data-testid="rail-policy-problem" className="mt-1 text-[12px] text-danger">
          {action.problem}
        </p>
      )}
    </div>
  );
}

export function ContextRail({
  view,
  repository = null,
  taskBranch = null,
  baseBranch = null,
  existingBranch = false,
  sandboxPhase = "none",
  sandboxLabel,
  sandboxAction,
  git,
  contextMeter,
  onClose,
  onOpenChanges,
  onOpenSandbox,
  onOpenAgents,
  onContinue,
  onRunChecks,
  onFixChecks,
  onSetChecksBeforePublish,
  onOpenTests,
  onSetPolicy,
  onOpenPullRequest,
  runConnection = "active",
  keyStateKnown = true,
}: {
  view: SessionView;
  /** `owner/name`; null on a session with no repository. */
  repository?: string | null;
  /** The branch recorded in `session_index`: the existing branch, or a new one once its first push or a rename names it. */
  taskBranch?: string | null;
  /** The branch the session started from; null for the default branch or an older session. */
  baseBranch?: string | null;
  /** The session works directly on `taskBranch`, an existing branch, and pushes there. */
  existingBranch?: boolean;
  sandboxPhase?: SandboxPhase;
  /** The sandbox's state in words; the phase's own word when absent. */
  sandboxLabel?: string | undefined;
  /** The control beside the sandbox's state, such as Stop; absent where nothing can be stopped. */
  sandboxAction?: ReactNode;
  /** Push and Create PR; absent where no command can be sent, and the buttons are not drawn. */
  git?: RailGitActions | undefined;
  /** The context window's reading; absent, the rail has no Context section. */
  contextMeter?: ContextMeterView | undefined;
  onClose?: () => void;
  /** Opens the review on every change in the session; with a path, on that file. */
  onOpenChanges?: (path?: string) => void;
  /** Opens the panel's Modal view. */
  onOpenSandbox?: (() => void) | undefined;
  /** Opens the panel's Agents view. */
  onOpenAgents?: (() => void) | undefined;
  /** Opens the review panel's Tests tab on the latest run. */
  onOpenTests?: () => void;
  /**
   * Writes the same policy record as the confirmation card (records 07 and 09).
   * Absent where no command can be sent; the choice is then not drawn.
   */
  onSetPolicy?: ((change: PolicySwitch) => Promise<CommandOutcome> | undefined) | undefined;
  /** Where the run's model connection stands; Continue is offered only while it is active. */
  runConnection?: RunConnectionState;
  /** False while the connections on hand may predate the run's pause; the rail then says nothing about the key. */
  keyStateKnown?: boolean;
  /** Opens the panel's Pull request tab. */
  onOpenPullRequest?: (() => void) | undefined;
  /** Sends the Continue follow-up; shown only while `canContinue` holds, the composer's own test. */
  onContinue?: () => Promise<SubmitResult> | SubmitResult;
  /** Starts a checks-only run (record 14); passed only while the latest run has ended. */
  onRunChecks?: (() => Promise<CommandOutcome | null>) | undefined;
  /** Sends the message asking the agent to fix what OnCue's checks found; offered only after they failed. */
  onFixChecks?: (() => Promise<unknown>) | undefined;
  /** Sends the user's "Run checks before pushing" (`checks.set`, record 14). */
  onSetChecksBeforePublish?: ((beforePublish: boolean) => Promise<CommandOutcome>) | undefined;
}) {
  const [continuing, setContinuing] = useState(false);
  const [continueProblem, setContinueProblem] = useState<string | null>(null);
  // Each button is off while its command is out, and says so when it fails.
  const checks = useCommandAction(view.run?.runId ?? null);
  const moved = `${view.run?.runId ?? ""}:${view.git.pushes.size}:${view.git.refusal?.at ?? ""}`;
  const pushAction = useCommandAction(moved);
  const pushAnywayAction = useCommandAction(moved);
  const pullRequestAction = useCommandAction(`${view.git.pullRequest?.number ?? ""}:${moved}`);
  const status = displayStatusOf(view);
  const pullRequest = view.git.pullRequest;
  const policy = view.policy.current ?? DEFAULT_POLICY;
  const run = view.run;
  const sandboxLive = sandboxIsLive(view.sandbox.state);
  const runModelUsable = runConnection === "active";
  const needsNewKey = continueNeedsNewKey(run, sandboxLive, runModelUsable);
  // A run paused on `model_failure` also reads as `waiting_for_input` (record 15),
  // so this is checked ahead of the generic question line. The note under the
  // composer is built from the same call.
  const pausedOnModel = pausedModelFailureOf(run);
  const failureNote =
    pausedOnModel === null
      ? null
      : modelFailureNote({
          failure: pausedOnModel,
          sandboxLive,
          connection: keyStateKnown ? runConnection : null,
        });
  const modelFailureText = failureNote === null ? null : modelFailureNoteText(failureNote);
  // The key guidance, and the link to where keys are replaced, go together.
  const showsKeyGuidance = failureNote === null ? needsNewKey : failureNote.linksToKeys;
  const approvalWaiting =
    modelFailureText === null && !needsNewKey && view.openApprovalIds.length > 0;
  // An open question is answered on its card, which also resumes a stopped run.
  const questionWaiting =
    modelFailureText === null && !needsNewKey && !approvalWaiting && view.openQuestionId !== null;
  const needsYou =
    modelFailureText ??
    (needsNewKey && runConnection !== "active"
      ? KEY_GUIDANCE[runConnection]
      : view.openApprovalIds.length > 0
        ? "An approval is waiting"
        : status === "waiting_for_input"
          ? "The agent asked you a question"
          : null);
  // The line comes from the run's interruption reason; the unsaved-work
  // warning beneath it is informational only.
  const continueLine =
    view.openQuestionId !== null || !canContinue(run, sandboxLive, runModelUsable)
      ? null
      : run?.state === "interrupted" && run.interruption?.reason === "sandbox_lost"
        ? LOST_LINE
        : STOPPED_LINE;
  const unsavedWorkWarning = view.sandbox.stop?.unsavedWorkWarning ?? null;

  const diff = diffForScope(view, "session", null);
  const files = diff?.files ?? [];
  const shownFiles = files.slice(0, RAIL_VISIBLE_FILES);
  const unpushed = unpushedCommits(view);
  const states = gitButtonStates(view, { existingBranch });
  // Before the branch is on GitHub, Create draft PR is one step for the person:
  // their own push, with the pull request opened once it lands.
  const createPushesFirst =
    states.pullRequestOff === PULL_REQUEST_OFF.notPushed && states.pushOff === null;
  const createOff = createPushesFirst ? null : states.pullRequestOff;
  const pullRequestLink =
    pullRequest === null
      ? null
      : (safeGitHubUrl(pullRequest.url) ??
        (repositoryUrl(repository) === null
          ? null
          : safeGitHubUrl(`https://github.com/${repository}/pull/${pullRequest.number}`)));
  const repositoryLink = repositoryUrl(repository);
  const branch = namedBranch(view, taskBranch);
  // How long this sandbox has been up, counted only while it is: a running
  // sandbox is what bills, and the clock re-reads once a second.
  const now = useNow(sandboxPhase === "running");
  const runningMs =
    sandboxPhase === "running" ? sandboxRunningMs(currentSandboxAction(view), now) : null;
  const agents = runningAgents(view);

  async function continueRun(send: () => Promise<SubmitResult> | SubmitResult) {
    setContinuing(true);
    setContinueProblem(null);
    try {
      const result = await send();
      setContinueProblem(
        result === true
          ? null
          : result === "unanswered"
            ? "OnCue didn't answer in time. Try again."
            : "Not continued. The note under the message box says why.",
      );
    } finally {
      setContinuing(false);
    }
  }

  const branchOrigin = existingBranch
    ? "Existing branch, pushed to directly"
    : baseBranch === null
      ? null
      : `From ${baseBranch}`;
  const alert =
    "mx-4 mt-3 flex items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2.5 text-[12px] text-text";

  return (
    <aside
      data-testid="context-rail"
      aria-label="Session details"
      // A column of its own beside the conversation on a wide screen, the full
      // height of the session. On a narrow one it covers the conversation
      // instead, under the header whose button closes it.
      className="@3xl:static absolute inset-0 @3xl:z-auto z-20 flex @3xl:w-[320px] @3xl:shrink-0 flex-col overflow-y-auto border-border @3xl:border-l bg-canvas"
    >
      {onClose ? (
        // Only where the rail covers the conversation; beside it, the header's button is in reach.
        <div className="flex @3xl:hidden items-center justify-between px-4 pt-3">
          <span className="font-medium text-[13px] text-text">Session details</span>
          <button
            type="button"
            // The header's button is the one named "Close session details".
            aria-label="Hide session details"
            onClick={onClose}
            data-testid="rail-close"
            className={ICON_LINK}
          >
            <X className="size-[15px]" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {continueLine !== null ? (
        <div data-testid="needs-you" className={alert}>
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-caution" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            {/* A model failure stays named after the sandbox is gone. */}
            <p>{modelFailureText ?? continueLine}</p>
            {showsKeyGuidance ? <ModelConnectionsLink /> : null}
            {unsavedWorkWarning === null ? null : (
              <p
                data-testid="unsaved-work-warning"
                className="mt-1 whitespace-pre-wrap break-words text-muted-foreground"
              >
                {unsavedWorkWarning}
              </p>
            )}
            {onContinue === undefined ? null : (
              <button
                type="button"
                data-testid="rail-continue"
                disabled={continuing}
                onClick={() => void continueRun(onContinue)}
                className="mt-2 rounded-md bg-button px-2.5 py-1 font-medium text-[12px] text-button-text transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                Continue
              </button>
            )}
            {continueProblem === null ? null : (
              <p role="status" data-testid="rail-continue-problem" className="mt-1 text-danger">
                {continueProblem}
              </p>
            )}
          </div>
        </div>
      ) : needsYou ? (
        <div data-testid="needs-you" className={alert}>
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-caution" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            {approvalWaiting || questionWaiting ? (
              // The card is in the conversation or above the composer; this takes the reader to it.
              <button
                type="button"
                data-testid={approvalWaiting ? "needs-you-approval" : "needs-you-question"}
                className="text-left underline-offset-2 hover:underline focus-visible:underline"
                onClick={() =>
                  showCard(
                    !approvalWaiting
                      ? "question-card"
                      : openPermissionApproval(view) === null
                        ? "approval-card"
                        : "permission-card",
                  )
                }
              >
                {needsYou}
              </button>
            ) : (
              <p>{needsYou}</p>
            )}
            {showsKeyGuidance ? <ModelConnectionsLink /> : null}
          </div>
        </div>
      ) : null}

      <Section title="Environment" testId="rail-environment">
        <Row
          testId="rail-sandbox"
          icon={
            <ModalMark
              className={cn(
                "h-3 w-auto",
                sandboxPhase === "running" || sandboxPhase === "starting"
                  ? ""
                  : "opacity-50 grayscale",
              )}
            />
          }
          aside={sandboxAction}
        >
          <button
            type="button"
            onClick={onOpenSandbox}
            disabled={onOpenSandbox === undefined}
            data-testid="rail-sandbox-open"
            data-phase={sandboxPhase}
            title={SANDBOX_HINT[sandboxPhase]}
            // Spelled out, since the words and the time are separate boxes with no space between them in the markup.
            aria-label={
              runningMs === null
                ? undefined
                : `Sandbox ${(sandboxLabel ?? sandboxPhase).toLowerCase()} for ${formatWholeElapsed(runningMs)}`
            }
            className="flex max-w-full items-center gap-2 text-left underline-offset-2 enabled:hover:underline disabled:cursor-default"
          >
            <span className="truncate">Sandbox {(sandboxLabel ?? sandboxPhase).toLowerCase()}</span>
            <span
              className={cn("size-1.5 shrink-0 rounded-full", SANDBOX_DOT[sandboxPhase])}
              aria-hidden="true"
            />
            {runningMs === null ? null : (
              <span
                className="shrink-0 text-muted-foreground tabular-nums"
                data-testid="rail-sandbox-time"
              >
                {formatWholeElapsed(runningMs)}
              </span>
            )}
          </button>
        </Row>
        <Row
          testId="rail-repository"
          icon={<GitHubMark className="size-4" />}
          aside={
            repository === null || repositoryLink === null ? null : (
              <a
                href={repositoryLink}
                target="_blank"
                rel="noreferrer noopener"
                data-testid="rail-repository-link"
                aria-label={`Open ${repository} on GitHub`}
                className={ICON_LINK}
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            )
          }
        >
          {repository === null ? (
            <span className="text-faint">No repository</span>
          ) : (
            <span className="block truncate" title={repository}>
              {repository}
            </span>
          )}
        </Row>
        {repository === null ? null : (
          <Row icon={<GitBranch className="size-4" aria-hidden="true" />} testId="rail-branch">
            {branch === null ? (
              <span className="text-faint">Named at the first push</span>
            ) : (
              <BranchName name={branch} origin={branchOrigin} />
            )}
          </Row>
        )}
        {agents.length === 0 ? null : (
          <button
            type="button"
            onClick={onOpenAgents}
            disabled={onOpenAgents === undefined}
            data-testid="rail-agents"
            className={cn(ROW_ACTION, "mt-0.5 -ml-1.5 px-1.5 py-1 text-text")}
          >
            {runningAgentsLabel(agents.length)}
          </button>
        )}
      </Section>

      {repository === null || (git === undefined && pullRequest === null) ? null : (
        <Section testId="rail-actions" label="Push and pull request">
          <div className="flex items-center gap-2">
            {git === undefined ? null : (
              <button
                type="button"
                data-testid="rail-push"
                disabled={states.pushOff !== null || pushAction.busy}
                aria-busy={pushAction.busy}
                aria-describedby={states.pushOff === null ? undefined : "rail-push-off"}
                onClick={() => void pushAction.run(() => git.push(false))}
                className={cn(ACTION_BUTTON, PRIMARY_ACTION, "flex-[2]")}
              >
                <ArrowUp className="size-4 shrink-0" aria-hidden="true" />
                Push
              </button>
            )}
            {git === undefined || pullRequest !== null ? null : (
              <button
                type="button"
                data-testid="rail-create-pull-request"
                disabled={createOff !== null || pullRequestAction.busy}
                aria-busy={pullRequestAction.busy}
                // While Push itself is off, its reason is the one shown, and it explains both.
                aria-describedby={
                  createOff === null
                    ? undefined
                    : states.pushOff !== null
                      ? "rail-push-off"
                      : "rail-pull-request-off"
                }
                onClick={() =>
                  void pullRequestAction.run(() =>
                    createPushesFirst ? git.push(false, true) : git.openPullRequest(),
                  )
                }
                className={cn(ACTION_BUTTON, "flex-[3]")}
              >
                <GitPullRequest className="size-4 shrink-0" aria-hidden="true" />
                <span className="truncate">Create draft PR</span>
              </button>
            )}
            {pullRequest === null ? null : (
              <div
                data-testid="rail-pull-request"
                className="flex h-9 min-w-0 flex-1 items-center rounded-lg border border-border pr-1 pl-3"
              >
                {/* Opens the panel's Pull request tab, which has GitHub's CI and the review comments. */}
                <button
                  type="button"
                  onClick={onOpenPullRequest}
                  disabled={onOpenPullRequest === undefined}
                  data-testid="rail-pull-request-open"
                  className="flex min-w-0 flex-1 items-center gap-2 text-left font-medium text-[13px] text-text underline-offset-2 enabled:hover:underline disabled:cursor-default"
                >
                  <GitPullRequest className="size-4 shrink-0 text-faint" aria-hidden="true" />
                  <span className="truncate">
                    #{pullRequest.number} · {pullRequest.state}
                  </span>
                </button>
                {pullRequestLink === null ? null : (
                  <a
                    href={pullRequestLink}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={`Open pull request ${pullRequest.number} on GitHub`}
                    data-testid="rail-pull-request-link"
                    className={ICON_LINK}
                  >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                )}
              </div>
            )}
          </div>
          {git !== undefined && states.offersPushAnyway && states.pushOff === null ? (
            <button
              type="button"
              data-testid="rail-push-anyway"
              disabled={pushAnywayAction.busy}
              onClick={() => void pushAnywayAction.run(() => git.push(true))}
              className={cn(SMALL_BUTTON, "mt-2")}
            >
              Push anyway
            </button>
          ) : null}
          {git === undefined || states.pushOff === null ? null : (
            <p
              id="rail-push-off"
              className="mt-2 text-[12px] text-faint"
              data-testid="rail-push-off"
            >
              {states.pushOff}
            </p>
          )}
          {git === undefined ||
          pullRequest !== null ||
          createOff === null ||
          states.pushOff !== null ? null : (
            // Said only once Push itself is free, so the two reasons never stack.
            <p
              id="rail-pull-request-off"
              className="mt-2 text-[12px] text-faint"
              data-testid="rail-pull-request-off"
            >
              {createOff}
            </p>
          )}
          {pushAction.problem === null && pullRequestAction.problem === null ? null : (
            <p
              role="status"
              className="mt-2 text-[12px] text-danger"
              data-testid="rail-git-problem"
            >
              {pushAction.problem ?? pullRequestAction.problem}
            </p>
          )}
          {git === undefined || states.refusal === null ? null : (
            <p role="status" className="mt-2 text-[12px] text-text" data-testid="rail-git-refusal">
              {states.refusal}
            </p>
          )}
        </Section>
      )}

      {repository === null ? null : (
        <Section
          title="Changes"
          testId="rail-changes-section"
          aside={
            diff === null || files.length === 0 ? null : (
              <button
                type="button"
                data-testid="rail-changes"
                aria-label="Review all changes"
                onClick={() => onOpenChanges?.()}
                disabled={onOpenChanges === undefined}
                className={cn(HEADING_ACTION, "flex items-center gap-1.5 disabled:opacity-100")}
              >
                <ChangeCounts additions={diff.additions} deletions={diff.deletions} />
                <span>· {filesWord(files.length)}</span>
              </button>
            )
          }
        >
          {/* A run that changed nothing still reports a diff, with no files in it. */}
          {diff === null || files.length === 0 ? (
            <p
              className="flex min-h-8 items-center text-[13px] text-faint"
              data-testid="rail-changes"
            >
              No changes yet
            </p>
          ) : (
            <>
              <ul data-testid="rail-files">
                {shownFiles.map((file) => (
                  <li key={file.path}>
                    <button
                      type="button"
                      data-testid="rail-file"
                      aria-label={`Review ${file.path}`}
                      onClick={() => onOpenChanges?.(file.path)}
                      disabled={onOpenChanges === undefined}
                      className="-mx-1.5 flex min-h-7 w-[calc(100%+0.75rem)] items-center justify-between gap-3 rounded-md px-1.5 text-left text-[13px] transition-colors enabled:hover:bg-hover disabled:cursor-default"
                    >
                      <DimmedPath path={file.path} />
                      <ChangeCounts
                        additions={file.additions}
                        deletions={file.deletions}
                        hideZero
                      />
                    </button>
                  </li>
                ))}
              </ul>
              {files.length <= shownFiles.length ? null : (
                <button
                  type="button"
                  data-testid="rail-files-more"
                  onClick={() => onOpenChanges?.()}
                  className="mt-1 rounded-md text-[12px] text-muted-foreground underline-offset-2 hover:underline"
                >
                  {files.length - shownFiles.length} more
                </button>
              )}
            </>
          )}
          {unpushed === 0 ? null : (
            // Said only while something waits; "all pushed" is the quiet state.
            <p className="mt-1.5 text-[12px] text-muted-foreground" data-testid="rail-commits">
              {unpushed} {unpushed === 1 ? "commit" : "commits"} not pushed
            </p>
          )}
        </Section>
      )}

      {repository === null ? null : (
        <Section
          title="Checks"
          testId="rail-checks-section"
          aside={
            run?.outcome == null || onRunChecks === undefined ? null : (
              <button
                type="button"
                data-testid="rail-run-checks"
                aria-busy={checks.busy}
                disabled={checks.busy}
                onClick={() => void checks.run(onRunChecks)}
                className={HEADING_ACTION}
              >
                Run checks
              </button>
            )
          }
        >
          <RailChecksState view={view} onOpenTests={onOpenTests} />
          {checks.problem === null ? null : (
            <p
              role="status"
              data-testid="rail-run-checks-problem"
              className="text-[12px] text-danger"
            >
              {checks.problem}
            </p>
          )}
          {onFixChecks === undefined ||
          checksStateOf(view).kind !== "failed" ||
          run?.outcome == null ? null : (
            // The agent already has the results: OnCue hands them over with its next prompt.
            <button
              type="button"
              data-testid="rail-fix-checks"
              onClick={() => void onFixChecks()}
              className={cn(SMALL_BUTTON, "mt-1.5")}
            >
              Have the agent fix it
            </button>
          )}
        </Section>
      )}

      {contextMeter === undefined ? null : (
        <Section title="Context" testId="rail-context-section">
          <ContextBreakdown meter={contextMeter} prefix="rail-context" title="Window" />
        </Section>
      )}

      {repository === null ? null : (
        // Everything the person can set for this session, in one place.
        <Section title="Settings" testId="rail-settings">
          <div className="space-y-3">
            {onSetPolicy === undefined ? null : (
              <AgentCan policy={policy} existingBranch={existingBranch} onSetPolicy={onSetPolicy} />
            )}
            <ChecksBeforePushSwitch
              view={view}
              onSetChecksBeforePublish={onSetChecksBeforePublish}
            />
          </div>
        </Section>
      )}
    </aside>
  );
}
