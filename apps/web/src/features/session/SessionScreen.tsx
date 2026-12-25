import type {
  BranchMode,
  ConnectionState,
  InactiveModelConnection,
  ModelCatalog,
  ModelConnectionSummary,
  OutgoingCommand,
  ReviewTarget,
  RuntimeSummary,
} from "@oncue/client";
import {
  ANSWER_TIMEOUT_MS,
  addressFeedbackCommand,
  approvalCommand,
  appStartCommand,
  appStopCommand,
  askedDetail,
  asProposalId,
  type CommandOutcome,
  cancelRunCommand,
  canSwitchModel,
  catalogOfConnections,
  checksSetCommand,
  cleanupCommand,
  contextMeterOf,
  currentSandboxAction,
  dismissReviewCommand,
  FIX_CHECKS_MESSAGE,
  feedbackRefreshCommand,
  fixCiCommand,
  followUpCommand,
  isAnotherModel,
  type ModelSwitch,
  offersAfterThis,
  openPullRequestCommand,
  outcomeProblem,
  type PolicyPayload,
  policyCommand,
  pushCommand,
  resolveConflictsMessage,
  sandboxIsLive,
  sandboxPhaseOf,
  spendingPause,
  spendRaiseCommand,
  spendWarning,
  startRunCommand,
  switchRecord,
  switchRowOf,
  switchSummary,
  updateFromBaseCommand,
} from "@oncue/client";
import { type SideChatTransport, useSideChat, useStoredCost } from "@oncue/client/react";
import type {
  ArtifactRef,
  CommandId,
  EffortLevel,
  GitAllowance,
  ModelRecord,
  RunView,
} from "@oncue/protocol";
import { agentStatusOf, LIMITS, RUN_OUTCOMES, terminalOpen } from "@oncue/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePanelRef } from "react-resizable-panels";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import type { ApprovalAnswer } from "@/features/approvals/ApprovalCard";
import { harnessAsksPermission } from "@/features/approvals/approval-modes";
import { PermissionCard } from "@/features/approvals/PermissionCard";
import { useSessionApprovals } from "@/features/approvals/use-session-approvals";
import { SessionMenu } from "@/features/home/SessionMenu";
import { type PolicyAnswer, PolicyRow } from "@/features/policy/PolicyCard";
import {
  type QuestionAnswer,
  QuestionCard,
  questionAnnouncement,
} from "@/features/questions/QuestionCard";
import {
  SpendingCard,
  type SpendingChoice,
  SpendingNotice,
} from "@/features/spending/SpendingCard";
import {
  fetchSessionCost,
  keepSandboxAlive,
  sideChatTransport,
  stopSandbox as stopSandboxRequest,
} from "@/lib/api/sessions";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";
import { cn } from "@/lib/utils";
import { SessionNotFound } from "@/routes/NotFound";
import type { AddMenuConnections } from "./AddMenu";
import { ArchivedNotice } from "./ArchivedNotice";
import { AnnotationChip } from "./annotations/AnnotationChip";
import {
  sendAnnotated,
  TOO_LONG_WITH_ANNOTATIONS,
  useAnnotations,
} from "./annotations/use-annotations";
import { namedBranch } from "./branch";
import { Composer, type SubmitOptions, type SubmitResult } from "./Composer";
import { ContextMeter } from "./ContextMeter";
import { ContextRail, ModelConnectionsLink, type PolicySwitch } from "./ContextRail";
import {
  continueNeedsNewKey,
  deliveryFor,
  intentFor,
  WAIT_GUIDANCE,
  waitReason,
} from "./composer-state";
import { FeedbackCard } from "./FeedbackControls";
import { HeldMessages } from "./HeldMessages";
import { type ModelChoice, modelRowsOf } from "./ModelPicker";
import {
  KEY_GUIDANCE,
  type ModelFailure,
  modelFailureNote,
  modelFailureNoteText,
  pausedModelFailureOf,
  runConnectionStateOf,
} from "./model-failure";
import { previewLinkOf } from "./preview-link";
import { sendQuoted, TOO_LONG_WITH_QUOTES, useQuotes } from "./quotes/use-quotes";
import { SessionHeader } from "./SessionHeader";
import {
  type KeepAliveOutcome,
  type PanelTab,
  SessionPanel,
  type StopOutcome,
  StopSandboxButton,
  sandboxStateLabel,
} from "./SessionPanel";
import { captureScroll, restoreScroll, type ScrollSnapshot } from "./scroll-anchor";
import { isSideChatShortcut, SIDE_CHAT_FIELD } from "./side-chat-shortcut";
import { Timeline } from "./Timeline";
import { useCommands } from "./use-commands";
import type { SocketFactory } from "./use-session";
import { useSession } from "./use-session";

export { ANSWER_TIMEOUT_MS } from "@oncue/client";

/** Id of the note saying why the run stopped or takes no message now; the message box uses it as its description. */
const RUN_NOTE_ID = "composer-run-note";
/** Id of the note about the last send, or the connection a send would wait for. */
const SEND_NOTE_ID = "composer-send-note";

/**
 * What became of the last send, or, with nothing to report, that the
 * connection is down and a message sent now waits for it. A held message
 * can be withdrawn until it leaves.
 */
function SendNotice({
  notice,
  disconnected,
  onWithdraw,
}: {
  notice: ComposerNotice | null;
  disconnected: boolean;
  onWithdraw: () => void;
}) {
  if (notice === null && !disconnected) {
    return null;
  }
  const tone =
    notice !== null && notice.kind !== "queued" ? "text-danger" : "text-muted-foreground";
  return (
    <div
      id={SEND_NOTE_ID}
      role="status"
      data-testid="composer-send-notice"
      data-kind={notice?.kind ?? "disconnected"}
      className={cn("mt-2 flex flex-wrap items-center gap-x-2 px-1 text-[13px]", tone)}
    >
      <span>{noticeText(notice)}</span>
      {notice?.kind === "queued" ? (
        <button
          type="button"
          onClick={onWithdraw}
          data-testid="composer-withdraw"
          className="rounded-md px-1.5 py-0.5 text-text underline underline-offset-2 hover:bg-hover"
        >
          Don't send
        </button>
      ) : null}
    </div>
  );
}

function noticeText(notice: ComposerNotice | null): string {
  switch (notice?.kind) {
    case undefined:
      return "Reconnecting. A message you send now goes out once the connection is back.";
    case "queued":
      return "Not connected. Your message will send when OnCue reconnects.";
    case "unanswered":
      return "OnCue didn't confirm your message. It is still in the box: send again to retry, and it will not arrive twice.";
    case "not_ready":
      return "This session is still loading, so the message was not sent. Try again in a moment.";
    case "problem":
      return notice.text;
  }
}

/** The stop request as the panel's dialog reports it. Pure, so the panel test can drive it. */
export async function stopSandboxOutcome(sessionId: string): Promise<StopOutcome> {
  const result = await stopSandboxRequest(sessionId);
  switch (result.kind) {
    case "stopped":
      return { ok: true };
    case "stopping":
      // Accepted: the object finishes the stop whether this click began it or joined one.
      return { ok: true, notice: "Stopping the sandbox…" };
    case "not_running":
      return { ok: false, message: "There is no running sandbox to stop." };
    case "denied":
      return { ok: false, message: "You're signed out. Sign in again to stop the sandbox." };
    case "failed":
      return { ok: false, message: result.message };
    case "unreachable":
      return { ok: false, message: "OnCue couldn't reach the server. Try again." };
  }
}

/** The keep-alive request as the panel reports it. */
export async function keepAliveOutcome(sessionId: string): Promise<KeepAliveOutcome> {
  const result = await keepSandboxAlive(sessionId);
  switch (result.kind) {
    case "kept":
      return { ok: true, expiresAt: result.expiresAt };
    case "not_running":
      return { ok: false, message: "The sandbox is not running." };
    case "denied":
      return {
        ok: false,
        message: "You're signed out. Sign in again to keep the sandbox running.",
      };
    case "unreachable":
      return { ok: false, message: "OnCue couldn't reach the server. Try again." };
  }
}

/**
 * How long an accepted stop may leave its subagent running before the button
 * comes back. The bridge does not report an abort that failed, and a second
 * stop makes it try again.
 */
export const AGENT_STOP_WAIT_MS = 15_000;

/** What the subagent's row says when that wait runs out. */
export const AGENT_STILL_RUNNING = "It is still running. Try again.";

/** What the rail's Continue button sends, as an ordinary follow-up the timeline shows. */
export const CONTINUE_MESSAGE = "Continue from the last checkpoint.";

/** How a checks-only run is labelled on the timeline (record 14). */
export const RUN_CHECKS_MESSAGE = "Run the repository's checks.";

/**
 * A `run.start` that runs the repository's checks without prompting the model
 * (record 14). Offered only once the latest run has ended and its model is
 * still usable, since the checks continue that run's conversation.
 */
export function checksRequest(
  run: RunView | null,
  commandId: string,
  runModelUsable = true,
): OutgoingCommand<"run.start"> | null {
  if (run === null || run.model === null || run.outcome === null || !runModelUsable) {
    return null;
  }
  return startRunCommand({
    commandId,
    text: RUN_CHECKS_MESSAGE,
    model: run.model,
    continuesRunId: run.runId,
    checksOnly: true,
  });
}

const NO_MODEL_CONNECTIONS: readonly ModelConnectionSummary[] = [];

/** The workspace's connections as the agent chip lists them. */
function modelChoicesOf(connections: readonly ModelConnectionSummary[]): readonly ModelChoice[] {
  return connections.map((connection) => ({
    id: connection.modelConnectionId,
    label: connection.label,
    provider: connection.provider,
    modelId: connection.modelId,
    models: connection.models,
  }));
}
const NO_INACTIVE_CONNECTIONS: readonly InactiveModelConnection[] = [];

/**
 * The one note under the composer about the run itself: a model failure it
 * is paused on, a key its next message needs, or a sandbox it must wait for.
 */
type RunNote = {
  readonly testId: "composer-model-failure" | "composer-model-unavailable" | "composer-wait";
  readonly text: string;
  /** Whether the way forward is in Settings, Model providers. */
  readonly linksToKeys: boolean;
};
const NO_RUNTIMES: readonly RuntimeSummary[] = [];

/**
 * The command a composer message becomes. Pure, so the send and the label
 * beside the button both read `intentFor(run, sandboxLive)` and cannot disagree.
 * An ended run gets a `run.start` on the same model; a live run gets a
 * `run.follow_up`. With no run yet (before `run.queued` replays) there is no
 * model to continue on, so the message is refused and the draft stays.
 */
export function outgoingMessage(
  run: RunView | null,
  text: string,
  commandId: string,
  sandboxLive: boolean,
  runModelUsable = true,
  skipRequiredChecks = false,
  /** The next run's effort; `undefined` keeps the run's own. A steer never carries one. */
  effort?: EffortLevel | null,
  /** Uploaded attachments; the object claims them and records its own copy of each. */
  attachments: readonly ArtifactRef[] = [],
  /**
   * The model the owner confirmed for the next run (record 15), or null to
   * keep the run's own. Sent only where a change is allowed (`canSwitchModel`).
   */
  nextModel: ModelRecord | null = null,
  /** Record 07, "The agent's push": no composer control sets one, and a message held for the next run carries none. */
  gitAllowance: GitAllowance | null = null,
  /** The person chose "After this": a message that would steer waits for the next run. */
  holdForNext = false,
): OutgoingCommand | null {
  if (nextModel !== null && run !== null && canSwitchModel(run)) {
    // A run on another model, continuing this one; the object ends a paused
    // or interrupted run first and checks the model against its own rows.
    return startRunCommand({
      commandId,
      text,
      model: nextModel,
      continuesRunId: run.runId,
      attachments,
      skipRequiredChecks,
      gitAllowance,
    });
  }
  const steerOrHold = intentFor(run, sandboxLive, runModelUsable);
  const intent =
    holdForNext && steerOrHold === "steer" && offersAfterThis(run) ? "run_next" : steerOrHold;
  if (intent === "wait") {
    return null;
  }
  if (intent === "start_next") {
    if (run === null || run.model === null) {
      return null;
    }
    return startRunCommand({
      commandId,
      text,
      // A fresh run uses the effort chosen now.
      model: effort === undefined ? run.model : { ...run.model, effort },
      continuesRunId: run.runId,
      attachments,
      skipRequiredChecks,
      gitAllowance,
    });
  }
  // `intentFor` answers `steer`, `resume`, or `run_next` only for a live run.
  const live = run as RunView;
  return followUpCommand({
    commandId,
    run: live,
    text,
    attachments,
    delivery: deliveryFor(intent),
    // A queued message may change the next run's effort; a steer never
    // changes the running run's.
    ...(intent === "run_next" && effort !== undefined ? { effort } : {}),
    skipRequiredChecks,
    gitAllowance,
  });
}

/** A copy of `map` without `key`, or `map` itself when it has none. */
function withoutKey<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  if (!map.has(key)) {
    return map;
  }
  const next = new Map(map);
  next.delete(key);
  return next;
}

/** The problem shown under the composer, one at a time. */
type ComposerNotice =
  | { readonly kind: "queued"; readonly commandId: string }
  | { readonly kind: "unanswered" }
  | { readonly kind: "not_ready" }
  | { readonly kind: "problem"; readonly text: string };

/** What the route names a session with no repository; such a session has no branch to push. */
export const NO_REPOSITORY_LABEL = "No repository";

export type SessionScreenProps = {
  sessionId: string;
  repository?: string;
  /** The branch the control plane created for this session, shown until `run.started` names it. */
  taskBranch?: string | null;
  /** The branch the session started from; null for the default branch or an older session. */
  baseBranch?: string | null;
  /** `existing_branch` when the session works directly on `taskBranch` and pushes there. */
  branchMode?: BranchMode;
  /** The workspace's model connections, so the model control can name the one this session's runs use. */
  modelConnections?: readonly ModelConnectionSummary[];
  /**
   * The workspace's keys that stopped working. A run on one of them can
   * continue once its key is replaced; a run on a connection in neither list
   * cannot.
   */
  inactiveModelConnections?: readonly InactiveModelConnection[] | undefined;
  /**
   * Reads the connections again. They came with the page, so a run that pauses
   * on its key, or waits on one being replaced elsewhere, asks for a fresh read.
   */
  onRefreshConnections?: (() => unknown) | undefined;
  /** Counts the connection reads applied so far, so the screen can tell one made after a pause. */
  connectionsRevision?: number;
  /** The allowed harnesses; with more than one, the composer names this session's, read-only. */
  runtimes?: readonly RuntimeSummary[];
  /**
   * Every provider's models, for the context gauge's window and prices.
   * Absent, the connections' own catalogs stand in.
   */
  catalog?: ModelCatalog | undefined;
  runtime?: string | null;
  createSocket?: SocketFactory;
  /** Overrides the default send over the session socket; used only by tests. */
  onSubmit?: (
    text: string,
    commandId: string,
    modelConnectionId: string | null,
    options?: SubmitOptions,
  ) => Promise<boolean> | boolean;
  /** Stops the session's sandbox. Defaults to the real request; the harness stubs it. */
  onStopSandbox?: () => Promise<StopOutcome>;
  /** Keeps the session's sandbox running for an hour. Defaults to the real request. */
  onKeepSandboxAlive?: () => Promise<KeepAliveOutcome>;
  /**
   * Called when the current run or its state changes, so the sidebar can
   * refresh and mark a run that ended on screen as seen. `null` with no run.
   */
  onRunChange?: (run: { readonly runId: string; readonly ended: boolean } | null) => void;
  /** A card opened or closed; the shell reads its list again (record 17). */
  onWaitingChange?: () => void;
  /** An archived session is read-only: the timeline stays, the composer gives way to Unarchive. */
  archived?: boolean;
  /** The session's title, for its options menu. */
  title?: string;
  /**
   * Fixes whether the session details open pinned. Only the dev harness and
   * tests pass this; the app opens them as the reader last left them.
   */
  railPinnedAtStart?: boolean;
  /** Where side chats are read and asked; tests pass their own, absent the Worker's routes. */
  sideChats?: SideChatTransport;
  /** The session's outside connections, picked in the composer's add menu. */
  connections?: AddMenuConnections;
};

/** A side-chat question's id; the object answers a repeated one once. */
function newSideQuestionId(): string {
  return `side_q_${crypto.randomUUID()}`;
}

export function SessionScreen({
  sessionId,
  repository = "acme/oncue",
  taskBranch = null,
  baseBranch = null,
  branchMode = "new_branch",
  modelConnections = NO_MODEL_CONNECTIONS,
  inactiveModelConnections = NO_INACTIVE_CONNECTIONS,
  onRefreshConnections,
  connectionsRevision = 0,
  runtimes = NO_RUNTIMES,
  catalog,
  runtime = null,
  createSocket,
  onSubmit,
  onStopSandbox,
  onKeepSandboxAlive,
  onRunChange,
  onWaitingChange,
  archived = false,
  title = "Untitled session",
  railPinnedAtStart,
  sideChats,
  connections,
}: SessionScreenProps) {
  const {
    view,
    connection,
    denied,
    sendCommand,
    cancelQueued,
    terminal: terminalChannel,
    held,
    side: sideChannel,
  } = useSession(sessionId, createSocket ? { createSocket } : {});
  const currentRunId = view.run?.runId ?? null;
  const currentRunState = view.run?.state ?? null;
  useEffect(() => {
    onRunChange?.(
      currentRunId === null
        ? null
        : {
            runId: currentRunId,
            ended:
              currentRunState !== null &&
              (RUN_OUTCOMES as readonly string[]).includes(currentRunState),
          },
    );
  }, [currentRunId, currentRunState, onRunChange]);
  // A card opening or closing changes whether the session needs the user,
  // which the shell's list and tab badge read (record 17).
  const waitingKey = [
    view.openQuestionId ?? "",
    view.openApprovalIds.join(","),
    view.policy.pendingProposal?.proposalId ?? "",
  ].join("|");
  const lastWaitingKey = useRef(waitingKey);
  useEffect(() => {
    if (lastWaitingKey.current !== waitingKey) {
      lastWaitingKey.current = waitingKey;
      onWaitingChange?.();
    }
  }, [waitingKey, onWaitingChange]);
  // Open or closed is the reader's choice for every session, so it is kept in this browser.
  const [railPinned, setRailPinned] = useState(() => railPinnedAtStart ?? storedRailOpen());
  useEffect(() => {
    // A harness or test that fixed the starting state is not the reader's choice.
    if (railPinnedAtStart !== undefined) {
      return;
    }
    try {
      window.localStorage.setItem(RAIL_OPEN_KEY, railPinned ? "1" : "0");
    } catch {
      // Without storage the rail still opens and closes; it only starts closed next time.
    }
  }, [railPinned, railPinnedAtStart]);
  const [side, setSideState] = useState<SideState | null>(null);
  const sandbox = currentSandboxAction(view);

  // Opening or closing the side panel reflows the timeline, so the reading
  // position is saved before the change and restored after (`scroll-anchor.ts`).
  const conversation = useRef<StickToBottomContext | null>(null);
  const sideRef = useRef<SideState | null>(null);
  const pendingScroll = useRef<ScrollSnapshot | null>(null);
  const [layoutChanges, setLayoutChanges] = useState(0);
  const setSide = useCallback((next: SideState | null) => {
    // Switching tabs inside the open panel keeps its width, so only open and close reflow.
    if ((sideRef.current === null) !== (next === null)) {
      const context = conversation.current;
      pendingScroll.current = captureScroll(
        context?.scrollRef.current,
        context?.isAtBottom ?? false,
      );
      setLayoutChanges((count) => count + 1);
    }
    sideRef.current = next;
    setSideState(next);
  }, []);
  useLayoutEffect(() => {
    const snapshot = pendingScroll.current;
    if (layoutChanges === 0 || snapshot === null) {
      return;
    }
    pendingScroll.current = null;
    const restore = () => {
      const context = conversation.current;
      restoreScroll(context?.scrollRef.current, snapshot, () => {
        void context?.scrollToBottom("instant");
      });
    };
    restore();
    // The split applies its sizes after this commit, so the reflow can land a
    // frame later; restoring again is a no-op when nothing moved.
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [layoutChanges]);

  // A running app wants room. Opening Preview brings the panel to at least
  // half the window; after that its width is the reader's to drag.
  const sidePanel = usePanelRef();
  const [widenings, setWidenings] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `sidePanel` is a stable ref; the count is what asks for another look.
  useEffect(() => {
    if (widenings === 0) {
      return;
    }
    // The panel takes its place a frame after it mounts.
    const frame = requestAnimationFrame(() => {
      const panel = sidePanel.current;
      if (panel === null || panel.getSize().asPercentage >= WIDE_PANEL_PERCENT) {
        return;
      }
      const context = conversation.current;
      const snapshot = captureScroll(context?.scrollRef.current, context?.isAtBottom ?? false);
      panel.resize(`${WIDE_PANEL_PERCENT}%`);
      restoreScroll(context?.scrollRef.current, snapshot, () => {
        void context?.scrollToBottom("instant");
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [widenings]);

  /**
   * Brings a tab to the front, opening it (and the panel) first if needed.
   * `widen` makes room for Preview even when its tab is already open: the
   * agent's start and the "Open preview" link ask for it, a click on the tab does not.
   */
  const openPanel = useCallback(
    (tab: PanelTab, widen = false) => {
      const current = sideRef.current;
      const alreadyOpen = current?.open.includes(tab) === true;
      if (tab === "preview" && (widen || !alreadyOpen)) {
        setWidenings((count) => count + 1);
      }
      setSide({
        open: current === null ? [tab] : alreadyOpen ? current.open : [...current.open, tab],
        active: tab,
        review: current?.review ?? DEFAULT_REVIEW,
        // Agents opened by name starts on its list; switching back to its open
        // tab keeps the subagent it was on.
        agent: tab === "agents" && !alreadyOpen ? null : (current?.agent ?? null),
      });
    },
    [setSide],
  );
  // The agent started the app while the reader was watching: the tab its
  // reply names opens for them, once per start. A page that loads onto an app
  // already up opens nothing, since that is not something that just happened.
  const previewLinkState = previewLinkOf(view)?.state ?? null;
  // What the link said the last time the session was caught up; `undefined` until it has been.
  const livePreviewLinkState = useRef<"starting" | "ready" | null | undefined>(undefined);
  useEffect(() => {
    if (!SETTLED_CONNECTIONS.has(connection)) {
      // Replaying history walks through every old state; none of it is news.
      return;
    }
    const before = livePreviewLinkState.current;
    livePreviewLinkState.current = previewLinkState;
    if (before !== undefined && before !== "ready" && previewLinkState === "ready") {
      openPanel("preview", true);
    }
  }, [previewLinkState, connection, openPanel]);
  /**
   * Opens the Agents view on one subagent's detail, or on the list with
   * `null`: the timeline's subagent row, and the running-agents pill.
   */
  const openAgent = useCallback(
    (agentId: string | null) => {
      const current = sideRef.current;
      setSide({
        open:
          current === null
            ? ["agents"]
            : current.open.includes("agents")
              ? current.open
              : [...current.open, "agents"],
        active: "agents",
        review: current?.review ?? DEFAULT_REVIEW,
        agent: agentId,
      });
    },
    [setSide],
  );
  const openAgents = useCallback(() => openAgent(null), [openAgent]);
  // Finished subagents the reader cleared from the Agents view, for this screen.
  const [clearedAgents, setClearedAgents] = useState<ReadonlySet<string>>(() => new Set());
  const clearFinishedAgents = useCallback((agentIds: readonly string[]) => {
    setClearedAgents((current) => new Set([...current, ...agentIds]));
  }, []);
  /** Opens the Review tab on a target: a change card's turn, the rail's whole session, an outcome's Tests. */
  const openReview = useCallback(
    (target: ReviewTarget) => {
      const current = sideRef.current;
      setSide({
        open:
          current === null
            ? ["review"]
            : current.open.includes("review")
              ? current.open
              : [...current.open, "review"],
        active: "review",
        review: target,
        agent: current?.agent ?? null,
      });
    },
    [setSide],
  );
  // Side chats are read once the person first opens one, so a screen that never does costs no request.
  const sideChatOpen = side?.open.includes("sideChat") === true;
  const [sideChatUsed, setSideChatUsed] = useState(false);
  useEffect(() => {
    if (sideChatOpen) {
      setSideChatUsed(true);
    }
  }, [sideChatOpen]);
  const sideTransport = useMemo(
    () => sideChats ?? sideChatTransport(sessionId),
    [sideChats, sessionId],
  );
  const sideChat = useSideChat(sideChannel, sideTransport, newSideQuestionId, null, sideChatUsed);
  // Text "Ask about this" quoted into the side chat's next question.
  const [sideQuote, setSideQuote] = useState<string | null>(null);
  const askAbout = useCallback(
    (text: string) => {
      setSideQuote(text);
      openPanel("sideChat");
    },
    [openPanel],
  );
  const clearSideQuote = useCallback(() => setSideQuote(null), []);
  const closeTab = useCallback(
    (tab: PanelTab) => {
      const current = sideRef.current;
      if (current === null) {
        return;
      }
      const open = current.open.filter((entry) => entry !== tab);
      const last = open.at(-1);
      // A closed Agents tab forgets which subagent it was on.
      const agent = tab === "agents" ? null : (current.agent ?? null);
      // Closing the last tab goes back to the list of views; only the
      // panel's own close hides it.
      if (last === undefined) {
        setSide({ ...current, open: [], active: null, agent });
        return;
      }
      const active = current.active === tab ? last : current.active;
      setSide({ ...current, open, active, agent });
    },
    [setSide],
  );
  // The header's toggle opens the panel on its list of views, never on a
  // view the reader did not choose.
  const togglePanel = useCallback(() => {
    if (sideRef.current === null) {
      setSide({ open: [], active: null, review: DEFAULT_REVIEW });
    } else {
      setSide(null);
    }
  }, [setSide]);
  const stop = useCallback(
    () => (onStopSandbox ?? (() => stopSandboxOutcome(sessionId)))(),
    [onStopSandbox, sessionId],
  );
  const keepAlive = useCallback(
    () => (onKeepSandboxAlive ?? (() => keepAliveOutcome(sessionId)))(),
    [onKeepSandboxAlive, sessionId],
  );
  // The header tells a plain disconnect from "offline with unsent input" (record 13).
  const [hasUnsentInput, setHasUnsentInput] = useState(false);
  const run = view.run;
  const sandboxLive = sandboxIsLive(view.sandbox.state);
  // A run whose connection is no longer active cannot be continued; the object would refuse it.
  const runConnection = runConnectionStateOf(
    run?.model?.modelConnectionId ?? null,
    modelConnections,
    inactiveModelConnections,
  );
  const runModelUsable = runConnection === "active";
  // The connections on hand were read before this pause was seen, and a
  // rejected key changes them. Until a read made since arrives, the screen
  // says nothing about the key's state.
  const modelPause = pausedModelFailureOf(run);
  const [pauseSeen, setPauseSeen] = useState<{
    readonly pause: ModelFailure;
    readonly revision: number;
  } | null>(null);
  if (modelPause !== null && pauseSeen?.pause !== modelPause) {
    setPauseSeen({ pause: modelPause, revision: connectionsRevision });
  }
  const keyStateKnown =
    modelPause === null ||
    onRefreshConnections === undefined ||
    (pauseSeen?.pause === modelPause && connectionsRevision > pauseSeen.revision);
  // Read again at the pause, and on every return to the tab while the run
  // waits on a key the person replaces in Settings or another tab.
  useRefreshOnReturn(
    !keyStateKnown || runConnection === "replaceable",
    onRefreshConnections,
    modelPause,
  );
  // The model the owner chose for the next run (record 15). It belongs to
  // the run it was chosen against.
  const [nextModel, setNextModel] = useState<{
    readonly runId: string;
    readonly choice: ModelSwitch;
  } | null>(null);
  const modelSwitchable = !archived && canSwitchModel(run);
  const modelRows = useMemo(
    () => modelRowsOf(modelChoicesOf(modelConnections)),
    [modelConnections],
  );
  // A choice lasts until its run is followed by another, or its key leaves the list.
  const switchRow =
    modelSwitchable && nextModel !== null && nextModel.runId === run?.runId
      ? switchRowOf(modelRows, nextModel.choice)
      : undefined;
  const switching = switchRow !== undefined && switchRecord(switchRow, null) !== null;
  // Whether any active connection offers a model a change could name.
  const canOfferAnotherModel = modelRows.some((row) => switchRecord(row, null) !== null);
  const intent = switching ? "start_next" : intentFor(run, sandboxLive, runModelUsable);
  // No send is offered that the object would refuse; the composer says why.
  const needsNewKey = !switching && continueNeedsNewKey(run, sandboxLive, runModelUsable);
  // `run.cancel` is allowed from every non-terminal state (record 10), and
  // `ending` is set only by a terminal outcome.
  const canCancelRun = run !== null && run.ending === null;

  const modelChoices = useMemo(() => modelChoicesOf(modelConnections), [modelConnections]);
  // The run's own connection even when inactive, so the picker says it is
  // unavailable rather than naming a key this run does not use. A chosen
  // change shows in its place.
  const runModelConnectionId = run?.model?.modelConnectionId ?? null;
  const selectedModelConnectionId =
    (switching ? switchRow.connectionId : runModelConnectionId) ?? modelChoices.at(0)?.id ?? null;
  const chooseModel = useCallback(
    (connectionId: string, modelId: string) => {
      const choice = { connectionId, modelId };
      // Nothing is sent on choosing: the choice rides the next message, and
      // the note under the composer says what it will do, with a way back.
      setNextModel(
        run === null || !isAnotherModel(run, choice) ? null : { runId: run.runId, choice },
      );
    },
    [run],
  );

  const meterCatalog = useMemo(
    () => catalog ?? catalogOfConnections(modelConnections),
    [catalog, modelConnections],
  );
  // A model chosen for the next run sizes the meter at once: its window is the next call's.
  const chosenProvider = switching ? switchRow.provider : undefined;
  const chosenModelId = switching ? switchRow.modelId : undefined;
  // The broker's stored cost replaces the meter's estimate once it is read.
  const storedCost = useStoredCost(fetchSessionCost, sessionId, view.usage);
  const contextMeter = useMemo(
    () =>
      contextMeterOf(
        {
          messages: view.messages,
          runs: view.runs,
          run: view.run,
          sandbox: view.sandbox,
          usage: view.usage,
        },
        meterCatalog,
        chosenProvider === undefined || chosenModelId === undefined
          ? null
          : { provider: chosenProvider, modelId: chosenModelId },
        storedCost,
      ),
    [
      view.messages,
      view.runs,
      view.run,
      view.sandbox,
      view.usage,
      meterCatalog,
      chosenProvider,
      chosenModelId,
      storedCost,
    ],
  );
  // What the note under the composer says about the chosen model.
  const switchNote =
    switching && run !== null
      ? switchSummary({ row: switchRow, run, usedTokens: contextMeter.used })
      : null;

  const { issue, withdraw, queued, issueAction, commandIdFor, settleAction } = useCommands(
    view.commands,
    sendCommand,
    cancelQueued,
  );
  const [lastCommandId, setLastCommandId] = useState<CommandId | null>(null);
  const [heldNotice, setNotice] = useState<ComposerNotice | null>(null);
  // A held message stops being "waiting to send" the moment it leaves.
  const notice =
    heldNotice?.kind === "queued" && !queued.has(heldNotice.commandId) ? null : heldNotice;
  const rejection =
    lastCommandId === null ? null : (view.commands.get(lastCommandId)?.rejection ?? null);

  /**
   * A message to the object. `hold` keeps it through a disconnect, which only
   * the composer asks for: Continue starts a billed sandbox, so it is never
   * sent minutes later behind the person's back.
   */
  const sendText = useCallback(
    async (
      text: string,
      commandId: string,
      options: SubmitOptions | undefined,
      hold: boolean,
    ): Promise<SubmitResult> => {
      const command = outgoingMessage(
        run,
        text,
        commandId,
        sandboxLive,
        runModelUsable,
        options?.skipRequiredChecks === true,
        options?.effort,
        options?.attachments ?? [],
        switchRow === undefined ? null : switchRecord(switchRow, options?.effort),
        options?.gitAllowance ?? null,
        options?.holdForNext === true,
      );
      if (command === null) {
        // Nothing to address it to yet (no run has replayed), or the run
        // takes no message now; the note under the composer says which.
        setNotice(intent === "wait" ? null : { kind: "not_ready" });
        return false;
      }
      setNotice(null);
      // The view keys answers by the branded id the object echoes back.
      setLastCommandId(command.commandId);
      // A held message waits while the socket is down: the draft stays on
      // screen, and its command id makes the eventual send a single message.
      const issued = issue(command, { queue: hold });
      if (issued.sent === "queued") {
        setNotice({ kind: "queued", commandId });
      }
      const outcome = await issued.outcome;
      setNotice((current) =>
        current?.kind === "queued" && current.commandId === commandId ? null : current,
      );
      switch (outcome.kind) {
        case "acknowledged":
          return true;
        case "unanswered":
          setNotice({ kind: "unanswered" });
          return "unanswered";
        case "rejected":
          // The rejection line under the composer names it.
          return false;
        case "not_sent":
          setNotice({ kind: "problem", text: outcomeProblem(outcome) ?? "" });
          return false;
        case "withdrawn":
          return false;
      }
    },
    [run, sandboxLive, runModelUsable, intent, issue, switchRow],
  );

  // The composer's send keeps its own command id across an unanswered try.
  const sendMessage = useCallback(
    (
      text: string,
      commandId: string,
      _modelConnectionId?: string | null,
      options?: SubmitOptions,
    ): Promise<SubmitResult> => sendText(text, commandId, options, true),
    [sendText],
  );

  // Quotes and preview annotations go out with the composer's next message,
  // as blocks after the person's words, and are gone once that message is accepted.
  const annotations = useAnnotations();
  const quotes = useQuotes();
  const composerSubmit = useRef<(() => void) | null>(null);
  // "Use in message" adds a side chat's answer to the draft through this.
  const composerInsert = useRef<((text: string) => void) | null>(null);
  const baseSubmit = onSubmit ?? sendMessage;
  const submitWithAnnotations = useCallback(
    async (
      text: string,
      commandId: string,
      modelConnectionId: string | null,
      options: SubmitOptions,
    ): Promise<SubmitResult> =>
      sendQuoted({
        quotes,
        text,
        maxChars: LIMITS.bodyTextChars,
        onTooLong: () => setNotice({ kind: "problem", text: TOO_LONG_WITH_QUOTES }),
        send: (quoted) =>
          sendAnnotated({
            annotations,
            text: quoted,
            maxChars: LIMITS.bodyTextChars,
            send: (full) => baseSubmit(full, commandId, modelConnectionId, options),
            onTooLong: () => setNotice({ kind: "problem", text: TOO_LONG_WITH_ANNOTATIONS }),
          }),
      }),
    [annotations, quotes, baseSubmit],
  );
  const quoteChip =
    quotes.list.length === 0 ? null : (
      <AnnotationChip
        kind="quote"
        testId="composer-quotes"
        items={quotes.list.map((one, index) => ({
          key: one.id,
          number: index + 1,
          excerpt: one.text,
          note: one.note,
        }))}
        onClear={quotes.clear}
        onRemove={quotes.remove}
        onEditNote={quotes.update}
      />
    );
  const annotationChip =
    annotations.list.length === 0 ? null : (
      <AnnotationChip
        testId="composer-annotations"
        items={annotations.list.map((one, index) => ({
          key: one.id,
          number: index + 1,
          tag: one.tag,
          note: one.note,
        }))}
        onClear={annotations.clear}
        onRemove={annotations.remove}
        onEdit={(id) => {
          annotations.requestEdit(id);
          openPanel("preview");
        }}
      />
    );
  const previewAnnotations = useMemo(
    () => ({ api: annotations, onSend: () => composerSubmit.current?.() }),
    [annotations],
  );

  // A send that only waits on the socket may be called back before it leaves.
  const withdrawQueued = useCallback(() => {
    if (notice?.kind === "queued") {
      withdraw(notice.commandId);
    }
  }, [notice, withdraw]);

  // The rail's Run checks; the rail shows its answer beside the button.
  const runChecks = useCallback(
    (): Promise<CommandOutcome | null> =>
      issueAction(`checks:${run?.runId ?? ""}`, (commandId) =>
        checksRequest(run, commandId, runModelUsable),
      ),
    [run, runModelUsable, issueAction],
  );
  const canRunChecks = checksRequest(run, "probe", runModelUsable) !== null;

  // The rail's Continue is the composer's `resume` follow-up, so a rejection
  // shows in the same place. It is not held, and a retry after no answer
  // reuses its id.
  const continueRun = useCallback(async (): Promise<SubmitResult> => {
    const action = `continue:${run?.runId ?? ""}`;
    const commandId = commandIdFor(action);
    const result = await sendText(CONTINUE_MESSAGE, commandId, undefined, false);
    settleAction(action, commandId, result === "unanswered");
    return result;
  }, [run, sendText, commandIdFor, settleAction]);

  // One subagent of its run; the bridge aborts its conversation and the run
  // goes on. It reads "Stopping" from the press until its end moves it to
  // Finished; any outcome but the object's acceptance frees the button and
  // says why on the subagent's row, and so does an accepted stop that has not
  // ended it in `AGENT_STOP_WAIT_MS`.
  const [stoppingAgents, setStoppingAgents] = useState<ReadonlySet<string>>(() => new Set());
  const [stopProblems, setStopProblems] = useState<ReadonlyMap<string, string>>(() => new Map());
  const stoppingRef = useRef(stoppingAgents);
  stoppingRef.current = stoppingAgents;
  const viewRef = useRef(view);
  viewRef.current = view;
  const stopWaits = useRef(new Map<string, number>());
  // The waits die with the screen.
  useEffect(() => {
    const waits = stopWaits.current;
    return () => {
      for (const wait of waits.values()) {
        window.clearTimeout(wait);
      }
      waits.clear();
    };
  }, []);
  /** Ends a subagent's "Stopping", and the wait behind it. */
  const releaseStop = useCallback((agentId: string) => {
    window.clearTimeout(stopWaits.current.get(agentId));
    stopWaits.current.delete(agentId);
    setStoppingAgents((current) => {
      if (!current.has(agentId)) {
        return current;
      }
      const next = new Set(current);
      next.delete(agentId);
      stoppingRef.current = next;
      return next;
    });
  }, []);
  // A subagent that has ended is no longer stopping.
  useEffect(() => {
    for (const agentId of stoppingAgents) {
      const agent = view.agents.get(agentId as never);
      if (agent !== undefined && agentStatusOf(view, agent) !== "running") {
        releaseStop(agentId);
      }
    }
  }, [view, stoppingAgents, releaseStop]);
  // The Preview tab's app (record 08): `app.start` and `app.stop`, one at a time each.
  const startApp = useCallback(() => {
    void issueAction("app-start", (commandId) => appStartCommand(commandId));
  }, [issueAction]);
  const stopApp = useCallback(() => {
    void issueAction("app-stop", (commandId) => appStopCommand(commandId));
  }, [issueAction]);
  const stopAgent = useCallback(
    async (agentId: string): Promise<void> => {
      if (stoppingRef.current.has(agentId)) {
        return;
      }
      const marked = new Set(stoppingRef.current).add(agentId);
      stoppingRef.current = marked;
      setStoppingAgents(marked);
      setStopProblems((current) => withoutKey(current, agentId));
      const outcome = await issueAction(`agent-stop:${agentId}`, (commandId) => {
        const agent = view.agents.get(agentId as never);
        const agentRun = agent === undefined ? undefined : view.runs.get(agent.runId);
        if (agent === undefined || agentRun === undefined) {
          return null;
        }
        return {
          type: "agent.stop",
          commandId,
          runId: agent.runId,
          expected: { scope: "run", state: agentRun.state },
          payload: { agentId },
        } as unknown as OutgoingCommand<"agent.stop">;
      });
      if (outcome?.kind === "acknowledged") {
        // Accepted is not stopped. Still running when the wait runs out, it
        // gets its button back, so the next press is a new stop.
        window.clearTimeout(stopWaits.current.get(agentId));
        stopWaits.current.set(
          agentId,
          window.setTimeout(() => {
            const latest = viewRef.current;
            const agent = latest.agents.get(agentId as never);
            const running = agent !== undefined && agentStatusOf(latest, agent) === "running";
            releaseStop(agentId);
            if (running) {
              setStopProblems((current) => new Map(current).set(agentId, AGENT_STILL_RUNNING));
            }
          }, AGENT_STOP_WAIT_MS),
        );
        return;
      }
      releaseStop(agentId);
      const problem = outcome === null ? null : outcomeProblem(outcome);
      if (problem !== null) {
        setStopProblems((current) => new Map(current).set(agentId, problem));
      }
    },
    [view.agents, view.runs, issueAction, releaseStop],
  );

  // Stop run's problem shows under the composer, where the button is.
  const cancelRun = useCallback(async () => {
    if (run === null) {
      return;
    }
    const outcome = await issueAction(`cancel:${run.runId}`, (commandId) =>
      cancelRunCommand(run, commandId),
    );
    const problem = outcome === null ? null : outcomeProblem(outcome);
    setNotice(problem === null ? null : { kind: "problem", text: `Stop run: ${problem}` });
  }, [run, issueAction]);

  // A new branch is named at its first push, or by a rename the person asked
  // for (record 07); until then it has no name.
  const namedTaskBranch = namedBranch(view, taskBranch);
  // Record 07: the Push and Create PR buttons. The object decides, and says
  // why in the timeline and the tab when it does not.
  const gitActions = useMemo(
    () => ({
      push: (pushAnyway: boolean, openPullRequest = false) =>
        issueAction(
          `git:push:${pushAnyway ? "anyway" : "plain"}${openPullRequest ? ":pr" : ""}`,
          (commandId) => pushCommand(commandId, pushAnyway, openPullRequest),
        ),
      openPullRequest: () =>
        issueAction("git:pull_request", (commandId) => openPullRequestCommand(commandId)),
      refreshCi: () =>
        issueAction("feedback:refresh", (commandId) => feedbackRefreshCommand(commandId)),
      feedback: {
        fixCi: (headSha: string, allowPush: boolean) =>
          issueAction(`feedback:fix:${headSha}`, (commandId) =>
            fixCiCommand(commandId, headSha, allowPush),
          ),
        addressFeedback: (reviewItemIds: readonly string[], allowPush: boolean) =>
          issueAction(`feedback:address:${reviewItemIds.join(",")}`, (commandId) =>
            addressFeedbackCommand(commandId, reviewItemIds, allowPush),
          ),
        dismissReview: (reviewItemId: string) =>
          issueAction(`feedback:dismiss:${reviewItemId}`, (commandId) =>
            dismissReviewCommand(commandId, reviewItemId),
          ),
      },
      updateFromBase: () =>
        issueAction("git:update", (commandId) => updateFromBaseCommand(commandId)),
      cleanup: () => issueAction("git:cleanup", (commandId) => cleanupCommand(commandId)),
      askToResolve: (files: readonly string[]) =>
        sendText(resolveConflictsMessage(files), commandIdFor("git:resolve"), undefined, false),
    }),
    [issueAction, sendText, commandIdFor],
  );
  const branchEditing = useMemo(
    () => ({
      named: namedTaskBranch,
      baseBranch,
      existing: branchMode === "existing_branch",
      repository,
      ...(repository === NO_REPOSITORY_LABEL || archived ? {} : { actions: gitActions }),
    }),
    [namedTaskBranch, baseBranch, branchMode, repository, archived, gitActions],
  );
  const pendingPolicy = useMemo(() => {
    const proposalId = view.policy.pendingProposal?.proposalId;
    return proposalId === undefined
      ? null
      : (view.policy.changes.find(
          (change) => change.kind === "proposed" && change.proposalId === proposalId,
        ) ?? null);
  }, [view.policy]);

  // Each answer is its own action, keyed by everything its payload holds.
  const sendPolicy = useCallback(
    async (action: string, payload: PolicyPayload): Promise<CommandOutcome> =>
      (await issueAction(action, (commandId) => policyCommand(commandId, payload))) ?? {
        kind: "not_sent",
      },
    [issueAction],
  );
  const answerPolicy = useCallback(
    (answer: PolicyAnswer): Promise<CommandOutcome> =>
      answer.action === "decline"
        ? sendPolicy(`policy:decline:${answer.proposalId}`, {
            action: "decline",
            proposalId: asProposalId(answer.proposalId),
          })
        : sendPolicy(`policy:confirm:${answer.proposalId}:${answer.policyVersion}`, {
            action: "confirm",
            proposalId: asProposalId(answer.proposalId),
            policyVersion: answer.policyVersion,
          }),
    [sendPolicy],
  );
  const setChecksBeforePublish = useCallback(
    async (beforePublish: boolean): Promise<CommandOutcome> =>
      (await issueAction(`checks:set:${beforePublish}`, (commandId) =>
        checksSetCommand(commandId, beforePublish),
      )) ?? { kind: "not_sent" },
    [issueAction],
  );
  const setPolicy = useCallback(
    (change: PolicySwitch): Promise<CommandOutcome> =>
      sendPolicy(`policy:set:${JSON.stringify(change)}`, { action: "set", ...change }),
    [sendPolicy],
  );

  // Only the approval id and decision: who decided and when are the control
  // plane's to record (records 04 and 09). An expired card's click is refused.
  const sendApproval = useCallback(
    async (answer: ApprovalAnswer): Promise<CommandOutcome> => {
      if (run === null) {
        return { kind: "not_sent" };
      }
      return (
        (await issueAction(`approval:${answer.approvalId}:${answer.decision}`, (commandId) =>
          approvalCommand(run.runId, commandId, answer),
        )) ?? { kind: "not_sent" }
      );
    },
    [run, issueAction],
  );

  // The spending limit's card: Continue raises it by the object's fixed amount, Stop cancels.
  const spendPause = spendingPause(run);
  const spendNotice = spendWarning(view.spend);
  const chooseSpending = useCallback(
    async (choice: SpendingChoice): Promise<CommandOutcome> => {
      if (run === null) {
        return { kind: "not_sent" };
      }
      return (
        (await issueAction(`spend:${run.runId}:${choice}`, (commandId) =>
          choice === "continue"
            ? spendRaiseCommand(run.runId, commandId)
            : cancelRunCommand(run, commandId),
        )) ?? { kind: "not_sent" }
      );
    },
    [run, issueAction],
  );

  const waiting = needsNewKey || switching ? null : waitReason(run, sandboxLive, runModelUsable);
  const failureNote =
    modelPause === null
      ? null
      : modelFailureNote({
          failure: modelPause,
          sandboxLive,
          connection: keyStateKnown ? runConnection : null,
        });
  // A model failure names itself; otherwise the key the next message needs, or the wait.
  // A model chosen for the next run has its own note, which replaces these.
  const runNote: RunNote | null = switching
    ? null
    : failureNote !== null
      ? {
          testId: "composer-model-failure",
          text: modelFailureNoteText(failureNote),
          linksToKeys: failureNote.linksToKeys,
        }
      : needsNewKey && runConnection !== "active"
        ? {
            testId: "composer-model-unavailable",
            text: KEY_GUIDANCE[runConnection],
            linksToKeys: true,
          }
        : waiting !== null
          ? { testId: "composer-wait", text: WAIT_GUIDANCE[waiting], linksToKeys: false }
          : null;
  // The other way on from a key that stopped working: a model on a key that works.
  const offersAnotherModel =
    !archived && runNote?.linksToKeys === true && modelSwitchable && canOfferAnotherModel;
  // Said under the composer while the socket is down, so typing on is not a surprise.
  const disconnected = connection === "reconnecting" || connection === "offline";
  // The open question, answered or dismissed through the card above the
  // composer. Who answered is the control plane's to record.
  const openQuestion =
    view.openQuestionId === null ? null : (view.questions.get(view.openQuestionId) ?? null);
  // The answer on its way: which question it answers, and its command. The
  // card waits only for its own question's answer, and gets the controls back
  // on a refusal or when no answer came within `ANSWER_TIMEOUT_MS`, as a
  // message does; a late duplicate is refused harmlessly.
  const [questionSent, setQuestionSent] = useState<{
    readonly questionId: string;
    readonly commandId: string;
  } | null>(null);
  useEffect(() => {
    if (questionSent === null) {
      return;
    }
    const timer = window.setTimeout(
      () => setQuestionSent((current) => (current === questionSent ? null : current)),
      ANSWER_TIMEOUT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [questionSent]);
  const questionSending =
    questionSent !== null &&
    questionSent.questionId === openQuestion?.questionId &&
    view.commands.get(questionSent.commandId as CommandId)?.state !== "rejected";
  const sendQuestion = useCallback(
    (answer: QuestionAnswer): boolean => {
      if (run === null) {
        return false;
      }
      const commandId = crypto.randomUUID();
      // An answer is a one-shot control: never held through a disconnect, so
      // the card gets its controls back at once when no socket took it.
      const sent =
        sendCommand({
          type: "question.resolve",
          commandId,
          runId: openQuestion?.runId ?? run.runId,
          expected: { scope: "run", state: run.state },
          payload: answer,
        } as unknown as OutgoingCommand<"question.resolve">) === "sent";
      if (sent) {
        setQuestionSent({ questionId: answer.questionId, commandId });
        setLastCommandId(commandId as CommandId);
      }
      return sent;
    },
    [run, openQuestion, sendCommand],
  );
  // Where focus goes when the card closes under it: the composer, which is
  // where the conversation continues.
  const composerArea = useRef<HTMLDivElement | null>(null);
  const focusComposer = useCallback(() => {
    composerArea.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  }, []);

  // The side chat's shortcut: opens it with its field focused, and from that
  // field closes the panel and hands focus back to the composer.
  const [sideChatFocus, setSideChatFocus] = useState(0);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSideChatShortcut(event)) {
        return;
      }
      event.preventDefault();
      if (document.activeElement?.matches(SIDE_CHAT_FIELD) === true) {
        setSide(null);
        focusComposer();
        return;
      }
      openPanel("sideChat");
      setSideChatFocus((count) => count + 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openPanel, setSide, focusComposer]);

  // A quote added from a selected reply waits on the composer's chip; the person writes on there.
  const addQuote = useCallback(
    (text: string, note: string) => {
      quotes.add(text, note);
      focusComposer();
    },
    [quotes, focusComposer],
  );

  // An archived session is read-only (record 10): nothing that answers the
  // agent or changes the session is offered, only the timeline and Unarchive.
  const cardQuestion = archived ? null : openQuestion;

  const approvals = useSessionApprovals(view, run, issueAction);
  // The picker means nothing for a harness whose gate never asks.
  const showApprovals = harnessAsksPermission(runtime);

  if (denied) {
    return <SessionNotFound />;
  }

  return (
    // The conversation is always the first panel, so opening the side panel
    // never remounts the timeline or its scroller.
    <ResizablePanelGroup orientation="horizontal" className="bg-canvas">
      <ResizablePanel id="conversation" minSize="360px" className="h-full">
        <div className="relative flex h-full min-w-0 flex-col">
          <SessionHeader
            connection={connection}
            hasUnsentInput={hasUnsentInput}
            railOpen={railPinned}
            onToggleRail={() => setRailPinned((open) => !open)}
            panelOpen={side !== null}
            onTogglePanel={togglePanel}
            menu={
              <SessionMenu
                sessionId={sessionId}
                title={title}
                archived={archived}
                runOpen={view.run !== null && view.run.outcome === null}
                trigger="title"
              />
            }
            sandboxPhase={sandboxPhaseOf(sandbox)}
            terminalOpen={terminalOpen(view)}
          />

          {/* The rail is a column beside the conversation where there is room for both,
              and covers it where there is not; the container sets which. */}
          <div className="@container relative flex min-h-0 flex-1">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <Timeline
                view={view}
                sessionId={sessionId}
                onReview={openReview}
                onPolicyAnswer={answerPolicy}
                onApprovalAnswer={sendApproval}
                onOpenAgent={openAgent}
                onOpenAgents={openAgents}
                onOpenPreview={() => openPanel("preview", true)}
                contextRef={conversation}
                decisionsAbove
                catalog={meterCatalog}
                pauseLinksToKeys={failureNote?.linksToKeys}
                onAskAbout={archived ? undefined : askAbout}
                onQuote={archived ? undefined : addQuote}
                canQuote={!quotes.full}
                pushOffer={
                  repository === NO_REPOSITORY_LABEL || archived
                    ? undefined
                    : {
                        existingBranch: branchMode === "existing_branch",
                        onAccept: (openPullRequest, pushAnyway) =>
                          gitActions.push(pushAnyway, openPullRequest),
                      }
                }
              />

              <div className="shrink-0 px-6 pb-5">
                <div ref={composerArea} className="mx-auto max-w-[720px]">
                  {/* Always present, so a screen reader hears a card that opens. */}
                  <p role="status" className="sr-only" data-testid="question-announcement">
                    {cardQuestion === null ? "" : questionAnnouncement(cardQuestion)}
                  </p>
                  {cardQuestion === null ? null : (
                    // The agent's questions wait above the composer, one card at a time.
                    <div className="mb-3">
                      <QuestionCard
                        key={cardQuestion.questionId}
                        question={cardQuestion}
                        onAnswer={sendQuestion}
                        sending={questionSending}
                        onClosedWithFocus={focusComposer}
                      />
                    </div>
                  )}
                  {archived ? null : (
                    // Something new on GitHub: failed CI or review comments (records 14 and 16).
                    <FeedbackCard view={view} onOpen={() => openPanel("pullRequest")} />
                  )}
                  {pendingPolicy === null || archived ? null : (
                    // The pending question sits above the composer (record 13).
                    <div className="mb-3">
                      <PolicyRow
                        view={view}
                        change={pendingPolicy}
                        onAnswer={answerPolicy}
                        repository={repository}
                      />
                    </div>
                  )}
                  {archived || spendPause === null ? null : (
                    // The run stopped at the spending limit waits here for a choice.
                    <div className="mb-3">
                      <SpendingCard
                        key={spendPause.runId}
                        pause={spendPause}
                        onChoose={chooseSpending}
                      />
                    </div>
                  )}
                  {archived || spendNotice === null ? null : <SpendingNotice text={spendNotice} />}
                  {archived || approvals.open === null || openQuestion !== null ? null : (
                    // The agent's own permission ask waits above the composer
                    // (record 09), one card at a time: an open question first,
                    // since the run is paused on it.
                    <div className="mb-3">
                      <PermissionCard
                        key={approvals.open.approvalId}
                        view={view}
                        approval={approvals.open}
                        detail={askedDetail(view, approvals.open)}
                        hasRepository={repository !== NO_REPOSITORY_LABEL}
                        onAnswer={approvals.answer}
                      />
                    </div>
                  )}
                  <HeldMessages
                    sessionId={sessionId}
                    messages={held}
                    questionOpen={openQuestion !== null}
                    archived={archived}
                  />
                  {archived ? (
                    <ArchivedNotice sessionId={sessionId} />
                  ) : (
                    <Composer
                      sessionId={sessionId}
                      intent={intent}
                      placeholder="Reply to steer this run, or queue the next one"
                      repositoryLabel={repository}
                      modelConnections={modelChoices}
                      runtimes={runtimes}
                      selectedRuntimeId={runtime}
                      selectedModelConnectionId={selectedModelConnectionId}
                      selectedModelId={
                        switching ? switchRow.modelId : (run?.model?.modelId ?? null)
                      }
                      // A changed model opens on its own default effort, not the run's.
                      {...(switching ? {} : { effort: run?.model?.effort ?? null })}
                      // Between runs the chip chooses the next run's model, and
                      // it opens even when the run's own key takes no message.
                      {...(modelSwitchable
                        ? { onSelectModel: chooseModel, agentChipEnabled: true }
                        : {})}
                      onUnsentChange={setHasUnsentInput}
                      onCancelRun={cancelRun}
                      showCancelRun={canCancelRun}
                      onSubmit={submitWithAnnotations}
                      aboveField={
                        quoteChip === null && annotationChip === null ? null : (
                          <>
                            {quoteChip}
                            {annotationChip}
                          </>
                        )
                      }
                      offerAfterThis={!switching && offersAfterThis(run)}
                      allowEmpty={annotations.list.length > 0 || quotes.list.length > 0}
                      submitRef={composerSubmit}
                      insertRef={composerInsert}
                      {...(showApprovals
                        ? {
                            approvalMode: approvals.mode,
                            onApprovalModeChange: approvals.changeMode,
                          }
                        : {})}
                      // Under the box's bottom-right corner, on the approvals picker's line.
                      belowEnd={<ContextMeter meter={contextMeter} />}
                      {...(connections === undefined ? {} : { connections })}
                      disabled={needsNewKey}
                      messageDescribedBy={
                        runNote !== null
                          ? RUN_NOTE_ID
                          : notice !== null || disconnected
                            ? SEND_NOTE_ID
                            : undefined
                      }
                    />
                  )}
                  {runNote === null || archived ? null : (
                    <div className="mt-2 px-1 text-[13px] text-muted-foreground">
                      <p id={RUN_NOTE_ID} role="status" data-testid={runNote.testId}>
                        {runNote.text}
                      </p>
                      {runNote.linksToKeys ? <ModelConnectionsLink /> : null}
                    </div>
                  )}
                  {offersAnotherModel ? (
                    // The other way on from a refused key: a model on a key that works.
                    <p
                      data-testid="composer-model-switch-hint"
                      className="mt-1 px-1 text-[13px] text-muted-foreground"
                    >
                      Or open the model menu in the box above and choose another model to continue
                      on.
                    </p>
                  ) : null}
                  {switchNote !== null && !archived ? (
                    <div
                      role="status"
                      data-testid="composer-next-model"
                      className="mt-2 px-1 text-[13px] text-muted-foreground"
                    >
                      <p className="flex flex-wrap items-center gap-x-2">
                        <span>
                          Your next message starts a run on {switchNote.modelName}
                          {switchNote.effort === null ? "" : ` at ${switchNote.effort} effort`},
                          charged to your {switchNote.charged}.
                        </span>
                        <button
                          type="button"
                          onClick={() => setNextModel(null)}
                          data-testid="composer-next-model-undo"
                          className="rounded underline underline-offset-2 hover:text-text"
                        >
                          Keep the current model
                        </button>
                      </p>
                      {switchNote.endsRun ? (
                        <p className="mt-1" data-testid="composer-next-model-ends-run">
                          The current run is paused or interrupted and keeps its model, so it ends
                          when you send, and a new run continues its conversation.
                        </p>
                      ) : null}
                      {switchNote.shortfalls.map((shortfall) => (
                        <p
                          key={shortfall}
                          className="mt-1 text-caution"
                          data-testid="composer-next-model-shortfall"
                        >
                          {shortfall}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  <SendNotice
                    notice={notice}
                    disconnected={disconnected}
                    onWithdraw={withdrawQueued}
                  />
                  {rejection === null ? null : (
                    <p
                      role="status"
                      data-testid="composer-rejection"
                      className="mt-2 px-1 text-[13px] text-danger"
                    >
                      The message was not accepted: {rejection.reason} ({rejection.detail})
                    </p>
                  )}
                </div>
              </div>
            </div>
            {/* The side panel narrows the conversation, so the rail waits until it closes. */}
            {railPinned && side === null ? (
              <ContextRail
                view={view}
                repository={repository === NO_REPOSITORY_LABEL ? null : repository}
                taskBranch={taskBranch}
                baseBranch={baseBranch}
                existingBranch={branchMode === "existing_branch"}
                sandboxPhase={sandboxPhaseOf(sandbox)}
                sandboxLabel={sandboxStateLabel(sandboxPhaseOf(sandbox), view.sandbox)}
                sandboxAction={
                  archived || !sandboxIsLive(view.sandbox.state) ? null : (
                    <StopSandboxButton onStop={stop} onNotice={() => undefined} compact />
                  )
                }
                git={repository === NO_REPOSITORY_LABEL || archived ? undefined : gitActions}
                contextMeter={contextMeter}
                onClose={() => setRailPinned(false)}
                onOpenChanges={(path) =>
                  openReview(path === undefined ? DEFAULT_REVIEW : { ...DEFAULT_REVIEW, path })
                }
                onOpenSandbox={() => openPanel("modal")}
                onOpenAgents={openAgents}
                onOpenTests={() =>
                  openReview({ tab: "tests", scope: "turn", runId: view.run?.runId ?? null })
                }
                onContinue={continueRun}
                onRunChecks={canRunChecks ? runChecks : undefined}
                onFixChecks={
                  archived
                    ? undefined
                    : () =>
                        sendText(FIX_CHECKS_MESSAGE, commandIdFor("checks:fix"), undefined, false)
                }
                onSetChecksBeforePublish={setChecksBeforePublish}
                onSetPolicy={archived ? undefined : setPolicy}
                onOpenPullRequest={() => openPanel("pullRequest")}
                runConnection={runConnection}
                keyStateKnown={keyStateKnown}
              />
            ) : null}
          </div>
        </div>
      </ResizablePanel>

      {side === null ? null : (
        <>
          <ResizableHandle aria-label="Resize the side panel" />
          <ResizablePanel
            // A diff wants half the screen and the other panes do not, so the
            // panel remounts at the wider size the moment Review joins it.
            key={side.open.includes("review") ? "side-wide" : "side"}
            id="side"
            panelRef={sidePanel}
            defaultSize={
              side.open.includes("review") || side.open.includes("preview")
                ? `${WIDE_PANEL_PERCENT}%`
                : "420px"
            }
            minSize="320px"
            maxSize="75%"
            className="h-full border-border border-l"
          >
            <SessionPanel
              view={view}
              sessionId={sessionId}
              open={side.open}
              active={side.active}
              reviewTarget={side.review}
              onSelectTab={(tab) => openPanel(tab)}
              onCloseTab={closeTab}
              onClose={() => setSide(null)}
              onReviewTargetChange={openReview}
              branch={branchEditing}
              sandbox={sandbox}
              onStopSandbox={stop}
              onKeepAlive={keepAlive}
              agents={{
                selectedAgentId: side.agent ?? null,
                onSelectAgent: openAgent,
                // An archived session is read-only: its Agents view offers no stop.
                onStopAgent: archived ? undefined : (agentId: string) => void stopAgent(agentId),
                stopping: stoppingAgents,
                stopProblems,
                cleared: clearedAgents,
                onClearFinished: clearFinishedAgents,
                modelConnections,
              }}
              terminal={{
                channel: terminalChannel,
                issue: (command) => issue(command).outcome,
                archived,
              }}
              sideChat={{
                controls: sideChat,
                archived,
                onUseInMessage: archived
                  ? undefined
                  : (text: string) => composerInsert.current?.(text),
                quote: sideQuote,
                onClearQuote: clearSideQuote,
                focusRequest: sideChatFocus,
              }}
              // An archived session is read-only: its preview starts nothing.
              preview={
                archived
                  ? undefined
                  : { onStartApp: startApp, onStopApp: stopApp, annotations: previewAnnotations }
              }
            />
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  );
}

/** The connection states in which the view holds everything committed so far. */
const SETTLED_CONNECTIONS: ReadonlySet<ConnectionState> = new Set(["live", "caught_up"]);

const RAIL_OPEN_KEY = "oncue:rail-open";

/** How much of the window the side panel takes when a diff or a running app wants room. */
const WIDE_PANEL_PERCENT = 50;

/** Whether the reader left the session rail open; closed when nothing is stored or storage is unavailable. */
function storedRailOpen(): boolean {
  try {
    return window.localStorage.getItem(RAIL_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * What the side panel shows: the tabs the reader has opened, which is in
 * front, and what the Review tab is on. `null` is the panel closed; no open
 * tab and no active one is the panel on its list of views.
 */
type SideState = {
  readonly open: readonly PanelTab[];
  readonly active: PanelTab | null;
  readonly review: ReviewTarget;
  /** The subagent the Agents view shows; absent or null is its list. */
  readonly agent?: string | null;
};

const DEFAULT_REVIEW: ReviewTarget = { tab: "review", scope: "session", runId: null };
