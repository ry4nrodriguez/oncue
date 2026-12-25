/**
 * The bridge's reducer, where every decision is made. `step(state, input, ctx)`
 * is total, synchronous, and pure: clocks and ids come from `StepContext`, and
 * the shell (`agent-io.ts`) performs effects after the state is committed,
 * which serialises commands, runtime events, relay failures, and process exits.
 *
 * Invariants held by the types:
 *
 * - At most one active run, one checkpoint, and one mid-run diff rebuild.
 * - A run winding down cannot also complete (`phase` is a discriminant).
 * - A git grant is consumed once, and each commandId and grantId gets one ack,
 *   replayed verbatim on redelivery.
 * - No token is ever in the state: model and push tokens go straight to their
 *   holders by effect, and an upload token lives only in its `upload` effect.
 * - Byte payloads (patches, check logs) live in the interpreter, never here.
 * - Effects carry `Draft`s; the interpreter stamps sequences, ids, and times.
 */

import {
  APPROVAL_NO_DEADLINE,
  type EffortLevel,
  type PayloadOf,
  SCREENSHOT_CONTENT_TYPE,
  sessionBranchName,
  setupSecretExplanation,
} from "@oncue/protocol";
import type { CommitIdentity } from "./commit-identity";
import { commitMessageOrFallback } from "./commit-message";
import { standingForSession } from "./connection-offer";
import {
  DIFF_ARTIFACT_LABELS,
  DIFF_CONTENT_TYPE,
  type DiffBody,
  type DiffBuild,
  type DiffRefs,
  type DiffReport,
  type DiffScope,
  diffKey,
  diffUpdatedDraft,
  repositoryStatusDraft,
  type TurnBase,
} from "./diff-report";
import type {
  AckOutcome,
  AckRef,
  AckRejection,
  AttachmentFetch,
  CommandFrame,
  DeliverableCommand,
  GrantFrame,
  ModelGrantCatalogEntry,
  ModelGrantSpec,
  SessionFrame,
  SessionPolicy,
} from "./frames";
import { checkpointRefFor, type PushFailureReason } from "./git";
import {
  advance,
  draft,
  emptyNormalizerState,
  type NormalizerState,
  type PromptCountsReading,
  type RuntimeEvent,
  summaryText,
  type ToolOverflow,
  type Unbranded,
} from "./normalize";
import {
  dropUnsent as dropUnsentAsks,
  INITIAL_PERMISSIONS,
  onAsk,
  onCallSettled,
  onApprovalFrame as onPermissionFrame,
  onRequestSettled as onPermissionSettled,
  onReconnected as onPermissionsReconnected,
  onRunEnded as onPermissionsRunEnded,
  ownsRef,
  type PermissionsState,
  type PermissionsStep,
  pump as pumpPermissions,
} from "./permissions";
import { type PreviewToolStatus, sameStart } from "./preview-tool";
import type { Draft } from "./protocol";
import {
  INITIAL_QUESTIONS,
  onQuestionAsked,
  onQuestionFrame,
  onQuestionRunEnded,
  onQuestionSettled,
  type QuestionReply,
  type QuestionsState,
  type QuestionsStep,
} from "./questions";
import {
  clipCommand,
  DEFAULT_READY_TIMEOUT_SECONDS,
  describeDefinition,
  type InstallStep,
  type ProjectFilePreview,
  type ProjectFileStart,
  type ResolvedDefinition,
  readProjectYaml,
} from "./repo-config";
import {
  type InstructionsFile,
  promptableModels,
  type RuntimeId,
  type RuntimeModel,
  type RuntimePlan,
  type SubagentSupport,
} from "./runtime";
import { DEFAULT_RUNTIME_ID, isRuntimeId, runtimePlan } from "./runtimes";
import type { ScanOutcome } from "./secret-scan";
import {
  hasUnsentRequest,
  INITIAL_SECRETS,
  onApprovalFrame,
  onPermissionAsked,
  onRequestSettled as onRequestSettledSecret,
  onRunEnded,
  onSecretGrant,
  onSecretsReconnected,
  onSecretsWritten,
  onShutdown,
  onToolPart,
  pump as pumpSecrets,
  SECRET_TOOL_NAME,
  type SecretsState,
  type SecretsStep,
} from "./secrets";
import { firstPromptInstructions } from "./standing-instructions";
import {
  NO_SUBAGENTS,
  onAbortFailed,
  onChildEvent,
  onForeignEvent,
  onRootToolPart,
  onSessionCreated,
  onStopAsked,
  onRunEnded as onSubagentRunEnded,
  onTaskAnswered,
  onTaskAsked,
  onWindDown,
  routeOf,
  type SubagentState,
  type SubagentStep,
  type TrackedSubagent,
} from "./subagents";
import { ALLOWED_CWD } from "./supervisor-protocol";
import {
  awaitedArtifact,
  type CheckRunOutcome,
  isDone,
  planChecks,
  startVerification,
  stepVerify,
  type VerifyEffect,
  type VerifyInput,
  type VerifyState,
  type Where,
} from "./verify";

export type RuntimePhase =
  /** Not asked for yet: the workspace or the model grant is still pending. */
  | { readonly kind: "not_started" }
  /** `start_runtime` is in flight. */
  | { readonly kind: "starting" }
  /** Process is up; `/global/health` has not answered. `runtime.ready` is NOT sent. */
  | {
      readonly kind: "probing";
      readonly attempts: number;
      readonly startedAtMs: number;
      readonly port: number;
    }
  /**
   * Health answered; the event subscription is being opened. `runtime.ready`
   * waits for the stream's first event, because a server-sent stream has no
   * replay and a run prompted earlier would lose the events in between.
   */
  | {
      readonly kind: "listening";
      readonly version: string;
      readonly port: number;
      readonly startedAtMs: number;
    }
  | { readonly kind: "ready"; readonly version: string; readonly port: number }
  /** Not restarted. Later commands ack `no_runtime`; the sandbox stays for the user to stop. */
  | { readonly kind: "exited"; readonly code: number | null };

export type WorkspacePhase =
  /** No grant yet and no `workspace: "none"` yet. */
  | { readonly kind: "pending" }
  | {
      readonly kind: "cloning";
      readonly grantId: string;
      readonly branch: string;
      /** The task branch, or null until the first push names it. */
      readonly taskBranch: string | null;
      readonly baseSha: string;
    }
  | {
      readonly kind: "ready";
      readonly branch: string;
      readonly taskBranch: string | null;
      readonly baseSha: string;
      readonly headSha: string;
    }
  /**
   * No repository on this session, and the empty `/workspace` is being handed
   * to the agent user, so the agent can write its work tree.
   */
  | { readonly kind: "handing_over" }
  /** No repository on this session. `run.started` uses `EMPTY_TREE_SHA` and `NO_REPOSITORY_BRANCH`. */
  | { readonly kind: "none" }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * The setup step between the hand-over and the harness's start: run as the
 * agent with only the setup-scoped secrets, then end every agent process and
 * scan what it left for any value the sandbox holds. The harness starts only
 * from `done`; `blocked` means setup left a value in a file.
 */
export type SetupPhase =
  | { readonly kind: "not_started" }
  /**
   * The git grant carried setup-only secrets and the supervisor has not yet
   * said they are held. `handedOver` records that the tree is ready and
   * setup waits only on them.
   */
  | { readonly kind: "secrets_pending"; readonly handedOver: boolean }
  | { readonly kind: "secrets_held" }
  | {
      readonly kind: "running";
      readonly checkRunId: string;
      readonly command: string;
      readonly source: "repository_file" | "detected";
    }
  | {
      readonly kind: "quiescing" | "scanning";
      readonly command: string;
      readonly source: "repository_file" | "detected";
      readonly result: SetupResult;
    }
  /** The services the file asked for are starting, before setup. */
  | { readonly kind: "services_starting" }
  | { readonly kind: "services_ready" }
  /**
   * Setup scanned clean and the control plane is saving the tree (record 08);
   * the agent waits, since a value it is given later must not be saved.
   */
  | { readonly kind: "saving" }
  /** `failed` when the setup command did not succeed; absent in a state from before it was kept. */
  | { readonly kind: "done"; readonly failed?: boolean }
  | { readonly kind: "blocked" };

/** The repository's app (`start` in the project file), started by `app.start`. */
export type AppPhase =
  | { readonly kind: "none" }
  | {
      readonly kind: "starting";
      readonly appRunId: string;
      readonly startedAtMs: number;
      readonly deadlineMs: number;
    }
  | { readonly kind: "ready"; readonly appRunId: string; readonly startedAtMs: number }
  | { readonly kind: "stopping"; readonly appRunId: string; readonly startedAtMs: number }
  /** `app.start` accepted: the project file is being read again, as the agent, before anything starts. */
  | { readonly kind: "reading"; readonly appRunId: string };

/**
 * What an `app.start` read of `.oncue/project.yaml` found in the work tree:
 * the file's app and preview port, `absent` for no file, or `unavailable`
 * when it could not be read (a check was running, or the file did not parse),
 * which keeps what the bridge knew before.
 */
export type ProjectReread =
  | { readonly kind: "read"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable" };

/** The app and preview port the last `app.start` read found, replacing the clone's. */
export interface AppFile {
  readonly start: ProjectFileStart | null;
  readonly preview: ProjectFilePreview | null;
}

/** The newest `environment.app` report the bridge made, kept so the agent's tool can say what happened. */
export interface AppReport {
  readonly appRunId: string;
  readonly state: "ready" | "failed" | "exited" | "stopped";
  readonly reason: "timed_out" | "could_not_start" | "exited_early" | null;
  readonly exitCode: number | null;
  readonly outputTail: string | null;
}

/** `environment.preview`'s payload, as the bridge last reported it. */
export interface PreviewFact {
  readonly relay: "available" | "unavailable";
  readonly declared: boolean;
  readonly port: number | null;
  readonly source: "start" | "preview" | null;
}

/**
 * How long the agent waits for the control plane to save the tree after
 * setup. The controller gives Modal 120 s for the snapshot itself.
 */
export const SNAPSHOT_WAIT_MS = 180_000;

/** How often an app's readiness is asked while it starts. */
export const APP_PROBE_INTERVAL_MS = 500;

/** How the setup command itself ended, before anything is checked. */
export interface SetupResult {
  readonly outcome: "succeeded" | "failed" | "timed_out" | "could_not_run";
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly tail: string | null;
}

/** What the interpreter reports when the setup command has ended. */
export type SetupRunOutcome =
  | { readonly kind: "could_not_run"; readonly detail: string }
  | {
      readonly kind: "exited";
      readonly exitCode: number | null;
      readonly timedOut: boolean;
      readonly durationMs: number;
      readonly tail: string;
    };

/** The longest a setup command may run: the supervisor's bound on one check. */
export const SETUP_TIMEOUT_MS = 30 * 60 * 1000;

export type ModelPhase =
  | { readonly kind: "none" }
  | {
      readonly kind: "held";
      readonly grantId: string;
      /** The session's harness, from the first model grant. A session never changes it. */
      readonly runtime: RuntimeId;
      readonly model: RuntimeModel;
      /** The grant's facts about the model, for the runtime's config. */
      readonly modelSpec: ModelGrantSpec | null;
      /** The other models the session may change to, from the grant; absent when it listed none. */
      readonly catalog?: readonly ModelGrantCatalogEntry[] | undefined;
      /** Whether the agent is offered the outside-connection tools, from the newest grant. */
      readonly connections?: boolean | undefined;
    };

export type RunPhase =
  /** Ack sent; `prompt` effect in flight; `run.started` not yet emitted. */
  | "prompting"
  | "running"
  /** OpenCode went idle; the bridge's Git is snapshotting the tree and measuring the run's diffs before verification. */
  | "diffing"
  /** `verification` is running the repository's checks. The terminal event is verification's. */
  | "verifying"
  /** OpenCode was told to abort, or a check was signalled. No terminal event of ours follows. */
  | "winding_down";

export interface ActiveRun {
  readonly runId: string;
  readonly commandId: string;
  /** The harness's own conversation id. Null while `prompting` a fresh one; set once the harness accepts the prompt. */
  readonly conversation: string | null;
  readonly phase: RunPhase;
  /** Why we are winding down. The object already committed `run.cancelled`; `run.paused` was emitted by us. */
  readonly windDown: "cancelled_by_object" | "paused_model_failure" | null;
  readonly startedAtMs: number;
  readonly instructionText: string;
  readonly contextWindow: number | null;
  /** The run's effort from its record; every prompt of the run names it as the variant. */
  readonly effort: EffortLevel | null;
  /** `instruction.messageId`s prompted into this run. A NEW commandId carrying one is `duplicate`. */
  readonly promptedMessageIds: readonly string[];
  readonly normalizer: NormalizerState;
  readonly lastAssistantText: string | null;
  readonly toolsRun: number;
  /** The structured skip from `run.start` or a steering `run.follow_up`. Once asked for, it holds for the run. */
  readonly skipRequiredChecks: boolean;
  /**
   * The run only runs the repository's checks (record 14): the runtime is never
   * prompted, and the run verifies even when nothing changed.
   */
  readonly checksOnly: boolean;
  /**
   * What the composer's toggle let the agent do itself in this run (record
   * 07); null with none. The object decides again at the run's end.
   */
  readonly gitAllowance: "push" | "push_and_pull_request" | null;
  /** The snapshot taken as the run started, which the turn's diff is measured from. Null with no repository, or when it could not be taken. */
  readonly turnBaseSha: string | null;
  /** Set when the run enters `verifying`, and kept while a cancelled verification winds down. */
  readonly verification: VerifyState | null;
  /** The subagents the run's agent started (`subagents.ts`). */
  readonly subagents: SubagentState;
}

export type RunSlot = { readonly kind: "idle" } | ({ readonly kind: "active" } & ActiveRun);

/**
 * Bounded idempotency ring of recent acks by commandId and grantId, oldest
 * forgotten past `limit`. A redelivery replays the earlier outcome (record 01).
 */
export interface DecidedRing {
  readonly entries: readonly { readonly id: string; readonly outcome: AckOutcome }[];
  readonly limit: number;
}

export type CheckpointReason = Extract<
  DeliverableCommand,
  { readonly type: "checkpoint.create" }
>["payload"]["reason"];

export type CheckpointPhase =
  | { readonly kind: "idle" }
  /** The `checkpoint` effect is in flight. `runId` is the run the checkpoint's run-scoped events charge to; null when no run ever started. */
  | {
      readonly kind: "running";
      readonly commandId: string;
      readonly checkpointId: string;
      readonly reason: CheckpointReason;
      readonly runId: string | null;
      readonly startedAtMs: number;
      /** Set when this checkpoint is a publish: the user's push, reported as `git.*` events too. */
      readonly publish: PublishInFlight | null;
      /**
       * The push grant's branch, kept because the grant is spent when the
       * checkpoint starts; adopted as the task branch once the push lands.
       */
      readonly pushedBranch: string | null;
    }
  /** The patch bundle is declared; the object's upload grant and the PUT decide `patch_bundle` or `local_commit`. */
  | {
      readonly kind: "uploading";
      readonly checkpointId: string;
      readonly reason: CheckpointReason;
      readonly runId: string;
      readonly startedAtMs: number;
      readonly headSha: string;
      readonly artifactId: string;
      readonly byteSize: number;
    };

/** Coordinates only. The token went to the interpreter's holder through `hold_push_token`. */
export interface HeldPushGrant {
  readonly grantId: string;
  readonly ref: string;
  /** `checkpoint` saves to the hidden ref (record 07); `publish` pushes the branch. */
  readonly purpose: "checkpoint" | "publish";
  /** The object's subject for a publish's commit; absent means the last run's. */
  readonly subject?: string;
  readonly repository: { readonly fullName: string; readonly cloneUrl: string };
}

/** An `artifact.uploading` this generation declared and has not yet heard settle. */
export interface PendingUpload {
  readonly artifactId: string;
  readonly purpose:
    | "checkpoint"
    | "tool_output"
    | "verification_log"
    | "diff"
    | "tree"
    | "screenshot";
}

/**
 * Mid-run rebuilds of the session diff. A `diff_changed` signal starts one
 * when none is in flight and the last began at least
 * `DIFF_REBUILD_INTERVAL_MS` ago; otherwise it is remembered, and a timer or
 * the settling build starts the next.
 */
export interface DiffRebuild {
  readonly lastStartedAtMs: number | null;
  readonly inFlight: boolean;
  readonly wanted: boolean;
  readonly timerArmed: boolean;
}

export interface AgentState {
  readonly sessionId: string;
  readonly generation: number;
  readonly runtime: RuntimePhase;
  readonly workspace: WorkspacePhase;
  readonly model: ModelPhase;
  /**
   * The models the harness process was configured for when it was started, or
   * null before a start. A later model grant outside it is refused, since the
   * process reads its configuration once (record 15).
   */
  readonly spawnedModels: readonly RuntimeModel[] | null;
  readonly run: RunSlot;
  /**
   * The last commit known to be on GitHub, on the task branch or at the hidden
   * ref: the clone's verified head, then each checkpoint pushed to either. It
   * says the work is safe, never that the branch has it; `branchHead` says that.
   */
  readonly durableHead: string | null;
  /**
   * The newest commit the task branch is known to hold: its tip when the
   * clone was of that branch, then each push to it. While nothing has been
   * pushed, the commit the session began at. A push to the branch sends what
   * lies past it (record 07). Null before a clone.
   */
  readonly branchHead: string | null;
  /**
   * The last checkpoint at the session's hidden ref (record 07): the clone's
   * when it resumed from one, then each one saved. The next keeps it as a
   * second parent so the ref only moves forward. Null when there is none.
   */
  readonly checkpointSha: string | null;
  /** Record 07: the update from base in flight, by its grant; null when none. */
  readonly baseUpdate: { readonly grantId: string; readonly baseBranch: string } | null;
  /**
   * An update from base left conflicts: the base commit the next commit made
   * takes as its second parent, which records the merge. Null when none.
   */
  readonly pendingBaseMerge: { readonly baseSha: string; readonly baseBranch: string } | null;
  readonly pushGrant: HeldPushGrant | null;
  readonly checkpoint: CheckpointPhase;
  readonly uploads: readonly PendingUpload[];
  /**
   * A `run.start` accepted while the previous run winds down after a cancel,
   * prompted when the runtime reports idle. One slot: a second is `wrong_state`.
   */
  readonly pendingStart: RunStartFrame | null;
  /** The finished run's harness conversation, reused when the next `run.start` names it in `continuesRunId`. */
  readonly lastRun: {
    readonly runId: string;
    readonly conversation: string;
    readonly promptedMessageIds: readonly string[];
    /** What a publish of this run's work is committed as, and how its checks ended (record 07). */
    readonly commitSubject: string;
    readonly verification: VerificationAtCommit;
  } | null;
  readonly decided: DecidedRing;
  readonly project: ResolvedDefinition | null;
  /** The lockfile's install the clone found: the detected setup, and what prepares a base comparison. */
  readonly install: InstallStep | null;
  /** Record 08's setup step. Absent means it has not begun, as in a state from before it existed. */
  readonly setup?: SetupPhase;
  /** The repository's app. Absent means none has been started. */
  readonly app?: AppPhase;
  /** What the last `app.start` read from the work tree; absent means the clone's resolution stands. */
  readonly appFile?: AppFile;
  /**
   * The app the agent asked for with `preview_start`, for this sandbox. It
   * stands in front of the project file's `start`, so a repository that
   * declares none can still be shown, and nothing is written to the tree.
   */
  readonly appDeclared?: ProjectFileStart;
  /** A `preview_start` that arrived while another app ran: started once that one has exited. */
  readonly appPending?: ProjectFileStart | undefined;
  /** How the newest app last ended or came up, for the tool's answer; absent before any report. */
  readonly appReport?: AppReport | undefined;
  /** The last `environment.preview` sent; absent before the first. */
  readonly previewFact?: PreviewFact;
  /**
   * Record 08's environment snapshots, from the git grant: whether the
   * control plane mounted a saved tree to copy from, whether that copy is
   * done, and whether to report the tree ready to save after setup. Absent
   * in a state from before snapshots.
   */
  readonly environmentSnapshot?: {
    readonly restored: boolean;
    readonly copied: boolean;
    readonly save: boolean;
  };
  /** Set by `runtime.shutdown`; the shell closes the link once the runtime is down. */
  readonly stopping: boolean;
  readonly diffRebuild: DiffRebuild;
  /**
   * The first unpushed instruction, which names the next publish's commit, so
   * a "push this" run names the commit for the work rather than the asking.
   * Null once a push has carried the work.
   */
  readonly unpublishedSubject: string | null;
  /** The Git policy the object last sent (`bridge.policy`). Null until it does: no proposal is made against a policy the bridge was never told. */
  readonly policy: SessionPolicy | null;
  /** `diffKey` of the last session diff emitted, so a rebuild or a checkpoint that measured nothing new sends nothing. */
  readonly lastSessionDiff: string | null;
  /**
   * The tree listing last uploaded for the review's file tree, by digest,
   * so a diff whose tree has not changed names the same artifact again.
   */
  readonly lastTree: { readonly digest: string; readonly artifact: TreeArtifact } | null;
  /** The held tool call, the secrets written, and the grants being written. Names only, never a value. */
  readonly secrets: SecretsState;
  /** The harness's other permission asks, held until the session object answers (record 09). */
  readonly permissions: PermissionsState;
  /** The question the harness is waiting on the user to answer, if any. */
  readonly questions: QuestionsState;
  /**
   * The tip of the agent's `git_commit` chain this generation (record 07), which
   * the next snapshot is parented on. Null when the durable head is the tip.
   */
  readonly chainTip: string | null;
  /**
   * The session owner as the author of the agent's and a publish's commits,
   * from the git grant (record 07). Null keeps OnCue, the committer, as the
   * author too.
   */
  readonly commitAuthor: CommitIdentity | null;
  /** The `git_commit` call whose snapshot is in flight, so calls are taken one at a time, with the message the event will carry. */
  readonly commitInFlight: { readonly requestId: string; readonly message: string } | null;
  /**
   * A resume's context summary that arrived on a checks-only start. The object
   * sends it once, so it is kept for the next prompted run (record 14).
   */
  readonly resumeContext: string | null;
  /**
   * What OnCue's own checks run found (record 14), worded for the agent and
   * kept until its next prompt, which carries it once. The agent has no other
   * way to learn the result of checks it did not run.
   */
  readonly checksNote: string | null;
  /**
   * What a push that landed since the agent's last turn did, for its next
   * prompt. The agent's own clone has no remote for the session's branch, so
   * without this it cannot tell that OnCue pushed. Absent when nothing waits.
   */
  readonly pushNote?: string | undefined;
  /** Commits admitted in the active run, against `MAX_COMMITS_PER_RUN`. */
  readonly commitsThisRun: number;
  /** The latest `pull_request_describe` call, each field the last value given; its title names a publish's final commit. */
  readonly described: DescribeToolCall | null;
  /**
   * The object holds a description, perhaps from an earlier generation whose
   * calls this bridge never saw (its policy frame says so), so an ask that
   * opens a pull request need not describe first.
   */
  readonly describedEarlier: boolean;
}

export function initialAgentState(sessionId: string, generation: number): AgentState {
  return {
    sessionId,
    generation,
    runtime: { kind: "not_started" },
    workspace: { kind: "pending" },
    model: { kind: "none" },
    spawnedModels: null,
    run: { kind: "idle" },
    durableHead: null,
    branchHead: null,
    checkpointSha: null,
    baseUpdate: null,
    pendingBaseMerge: null,
    pushGrant: null,
    checkpoint: { kind: "idle" },
    uploads: [],
    pendingStart: null,
    lastRun: null,
    decided: { entries: [], limit: DECIDED_RING_LIMIT },
    project: null,
    install: null,
    stopping: false,
    diffRebuild: IDLE_REBUILD,
    policy: null,
    unpublishedSubject: null,
    lastSessionDiff: null,
    lastTree: null,
    secrets: INITIAL_SECRETS,
    permissions: INITIAL_PERMISSIONS,
    questions: INITIAL_QUESTIONS,
    chainTip: null,
    commitAuthor: null,
    commitInFlight: null,
    commitsThisRun: 0,
    resumeContext: null,
    checksNote: null,
    described: null,
    describedEarlier: false,
  };
}

const IDLE_REBUILD: DiffRebuild = {
  lastStartedAtMs: null,
  inFlight: false,
  wanted: false,
  timerArmed: false,
};

export type StartOutcome =
  | { readonly kind: "started"; readonly pid: number; readonly port: number }
  | { readonly kind: "failed"; readonly detail: string };

export type HealthOutcome =
  | { readonly kind: "healthy"; readonly version: string }
  /** Connection refused or not yet answering. Expected during startup; `detail` says what answered. */
  | { readonly kind: "not_yet"; readonly detail: string };

export type CloneOutcome =
  | {
      readonly kind: "cloned";
      readonly headSha: string;
      /** Set when the clone landed on a hidden-ref checkpoint: the agent's chain tip HEAD names. */
      readonly chainSha?: string;
      /**
       * Set with `chainSha` when the session's own task branch was cloned: that
       * branch's tip. Absent, the task branch holds nothing past the session's base.
       */
      readonly branchSha?: string;
      readonly project: ResolvedDefinition;
      readonly install: InstallStep | null;
    }
  | {
      readonly kind: "failed";
      /**
       * `restore`: the clone landed but the grant's patch bundle could not be
       * fetched or applied. `branch_missing`: the branch is gone from GitHub.
       * `commit_missing`: the commit the session must resume at is gone from
       * GitHub. The last two carry a sentence for the person as `detail`.
       */
      readonly category:
        | "auth"
        | "not_found"
        | "network"
        | "branch_missing"
        | "commit_missing"
        | "timed_out"
        | "restore"
        | "unknown";
      readonly detail: string;
    };

/** What the interpreter reports from `runCheckpoint`, minus the patch bytes it keeps for the upload. */
export type CheckpointOutcome =
  | {
      readonly kind: "failed";
      /** `git.ts`'s fixed category, never git's own text. */
      readonly detail: PayloadOf<"sandbox.checkpoint_failed">["failure"];
    }
  | { readonly kind: "unchanged"; readonly headSha: string }
  | { readonly kind: "pushed"; readonly headSha: string }
  /** Saved at the hidden ref (record 07), sent now or already there. */
  | {
      readonly kind: "checkpoint_saved";
      readonly headSha: string;
      readonly chainSha: string;
      readonly ref: string;
    }
  | {
      readonly kind: "bundled";
      readonly headSha: string;
      readonly byteSize: number;
      readonly push: PushNotDone;
    }
  | {
      readonly kind: "committed_only";
      readonly headSha: string;
      readonly push: PushNotDone;
      /** The files whose changes hold a supplied secret, when that is why nothing was published. */
      readonly secretPaths?: readonly string[] | undefined;
    };

/** Why a checkpoint that had a commit did not push it. */
export type PushNotDone =
  | "no_grant"
  | "grant_spent"
  | "ref_mismatch"
  | "secret_in_changes"
  | "secret_scan_failed"
  | PushFailureReason;

/** The two reasons nothing at all was published, push or bundle. */
function withheldForSecret(push: PushNotDone): boolean {
  return push === "secret_in_changes" || push === "secret_scan_failed";
}

export type PromptOutcome =
  | { readonly kind: "held"; readonly conversation: string }
  | { readonly kind: "refused"; readonly detail: string };

/** What the relay saw when the broker refused, in record 06's categories. */
export interface RelayFailure {
  readonly category:
    | "temporary_service_failure"
    | "rate_limited"
    | "usage_limit_reached"
    | "authentication_failed"
    | "model_unavailable"
    | "request_rejected"
    | "broker_failure";
  readonly message: string;
}

export type AgentInput =
  /** The handshake was accepted. Fired on the first connect and on every reconnect. */
  | { readonly kind: "connected" }
  | { readonly kind: "disconnected" }
  | { readonly kind: "frame"; readonly frame: SessionFrame }
  | { readonly kind: "clone_settled"; readonly grantId: string; readonly result: CloneOutcome }
  | { readonly kind: "chown_settled"; readonly ok: boolean; readonly detail: string }
  /** The restored tree's ignored files were copied onto the fresh clone, or not. */
  | { readonly kind: "restore_copied"; readonly ok: boolean; readonly durationMs: number }
  /** `SNAPSHOT_WAIT_MS` passed with no word from the control plane. */
  | { readonly kind: "snapshot_wait_elapsed" }
  | {
      readonly kind: "setup_settled";
      readonly checkRunId: string;
      readonly outcome: SetupRunOutcome;
    }
  /** `remaining` is null when the supervisor could not be asked or refused. */
  | { readonly kind: "quiesce_settled"; readonly remaining: number | null }
  /** Null when the supervisor could not be asked or the scan errored. */
  | { readonly kind: "setup_scan_settled"; readonly outcome: ScanOutcome | null }
  /** The supervisor holds the setup-only secrets; `failedNames` are the ones it refused. */
  | { readonly kind: "setup_secrets_written"; readonly failedNames: readonly string[] }
  | {
      readonly kind: "services_started";
      readonly results: ReadonlyArray<{
        readonly name: "postgres" | "redis";
        readonly outcome: "started" | "failed" | "unavailable";
        readonly durationMs: number;
      }>;
    }
  | {
      readonly kind: "app_started";
      readonly appRunId: string;
      readonly ok: boolean;
      readonly detail: string;
    }
  | { readonly kind: "app_probe"; readonly appRunId: string; readonly ready: boolean }
  | { readonly kind: "project_reread"; readonly appRunId: string; readonly outcome: ProjectReread }
  | {
      readonly kind: "app_exited";
      readonly appRunId: string;
      readonly code: number | null;
      /** The end of the app's output; the bridge redacts it with every event. */
      readonly tail: string;
    }
  | { readonly kind: "runtime_started"; readonly result: StartOutcome }
  | { readonly kind: "health"; readonly result: HealthOutcome }
  /** `turnBase` is the snapshot taken before the prompt was sent, when the effect asked for one and Git could take it. */
  | {
      readonly kind: "prompt_settled";
      readonly runId: string;
      readonly result: PromptOutcome;
      readonly turnBase: TurnBase | null;
    }
  | {
      readonly kind: "abort_settled";
      readonly runId: string;
      /** The conversation the abort was for: the run's own, or a subagent's. */
      readonly conversation: string;
      readonly ok: boolean;
    }
  | { readonly kind: "runtime_event"; readonly event: RuntimeEvent }
  | { readonly kind: "model_failure"; readonly failure: RelayFailure }
  /** What the broker said about a successful call's prompt, as the relay read it. */
  | { readonly kind: "prompt_counts"; readonly reading: PromptCountsReading }
  /** The supervisor answered for every secret of a grant; `failedNames` are the ones it could not write. */
  | {
      readonly kind: "secrets_written";
      readonly grantId: string;
      readonly failedNames: readonly string[];
    }
  /** The agent called the `policy_propose` tool on the bridge's loopback endpoint (records 07 and 09). */
  | { readonly kind: "policy_tool_called"; readonly call: PolicyToolCall }
  /** The agent called the `pull_request_describe` tool (record 07). */
  | { readonly kind: "describe_tool_called"; readonly call: DescribeToolCall }
  /** The agent called the `git_push` tool (record 07). */
  | { readonly kind: "push_tool_called"; readonly call: PushToolCall }
  /** The agent called the `preview_start` tool (record 09); `start` is already held to the project file's rules. */
  | { readonly kind: "preview_tool_called"; readonly start: ProjectFileStart }
  | { readonly kind: "rename_tool_called"; readonly call: BranchRenameToolCall }
  /** The agent called the `git_commit` tool (record 07); `requestId` is what the interpreter answers the model on. */
  | {
      readonly kind: "commit_tool_called";
      readonly requestId: string;
      readonly call: CommitToolCall;
    }
  /**
   * The agent's browser saved a picture (record 12). Its JPEG bytes wait in the
   * interpreter under `artifactId`, which the interpreter chose; it drops them
   * unless this declared the artifact.
   */
  | { readonly kind: "screenshot_taken"; readonly artifactId: string; readonly byteSize: number }
  /** The `commit_work` effect ran. */
  | { readonly kind: "commit_settled"; readonly requestId: string; readonly result: CommitOutcome }
  | {
      readonly kind: "base_update_settled";
      readonly grantId: string;
      readonly result: BaseUpdateOutcome;
    }
  | {
      readonly kind: "runtime_exited";
      readonly code: number | null;
      readonly signal: string | null;
    }
  /** `diff` is the session's diff at the checkpoint's head, when the effect asked for one and Git could measure it. */
  | {
      readonly kind: "checkpoint_settled";
      readonly checkpointId: string;
      readonly result: CheckpointOutcome;
      readonly diff: DiffReport | null;
      /** The one commit a publish made, measured against its parent; null for the object's own checkpoints and when it could not be measured. */
      readonly commit: DiffReport | null;
    }
  | {
      readonly kind: "diffs_built";
      readonly runId: string;
      readonly purpose: DiffPurpose;
      readonly result: DiffBuild;
    }
  /** The rebuild timer fired. */
  | { readonly kind: "diff_rebuild_due" }
  | { readonly kind: "upload_settled"; readonly artifactId: string; readonly ok: boolean }
  | {
      readonly kind: "check_settled";
      readonly runId: string;
      readonly checkRunId: string;
      readonly outcome: CheckRunOutcome;
    }
  | {
      readonly kind: "base_prepared";
      readonly runId: string;
      readonly dir: string;
      readonly ok: boolean;
    };

export interface SpawnRequest {
  /** Which row of the supervisor's `RUNTIME_SPAWN_RULES` reviews it. Absent is OpenCode's. */
  readonly runtime?: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  /** Explicit and complete. `supervisor-protocol.ts` refuses any other key. */
  readonly env: Readonly<Record<string, string>>;
  readonly uid: number;
}

export type AgentEffect =
  /** Send a protocol event. The shell stamps it (`stampDraft`) and sends it on the current link, or holds a durable one in the outbox ring while the link is down. */
  | { readonly kind: "emit"; readonly draft: Draft }
  | { readonly kind: "ack"; readonly ref: AckRef; readonly outcome: AckOutcome }
  /** Hand the token to `relay.ts`'s closure holder. It goes nowhere else. */
  | {
      readonly kind: "set_model_token";
      readonly token: string;
      readonly brokerOrigin: string;
      readonly expiresAt: string;
      /** Whether the outside-connection tools are offered, which the shell holds for every start. */
      readonly connections: boolean;
    }
  /** The interpreter wraps the grant in a `SingleUse` and clones as uid 1000. */
  | { readonly kind: "clone"; readonly grant: GrantFrame & { readonly kind: "git" } }
  | { readonly kind: "chown_workspace"; readonly uid: number }
  /** Copy the restored tree's ignored files onto the clone, as the agent (`restoreCopyCommand`). */
  | { readonly kind: "restore_copy"; readonly checkRunId: string }
  /** Offer `snapshot_wait_elapsed` after `afterMs`. */
  | { readonly kind: "snapshot_wait"; readonly afterMs: number }
  /** Run the setup command as the agent through `run_check` with scope `setup`. */
  | { readonly kind: "run_setup"; readonly checkRunId: string; readonly command: string }
  | { readonly kind: "quiesce_agent" }
  | { readonly kind: "scan_after_setup" }
  | { readonly kind: "start_services"; readonly names: ReadonlyArray<"postgres" | "redis"> }
  /**
   * Read `.oncue/project.yaml` from the work tree as the agent (a fixed
   * command through `run_check`), never as the bridge: after the hand-over
   * the agent owns the tree and could make the path a link to a bridge file.
   */
  | { readonly kind: "read_project_file"; readonly appRunId: string }
  /** Start the app as the agent, then wait for its exit in the background. */
  | { readonly kind: "start_app"; readonly appRunId: string; readonly command: string }
  /** Ask once, after `afterMs`, whether the app answers on its loopback port. */
  | {
      readonly kind: "probe_app";
      readonly appRunId: string;
      readonly port: number;
      readonly path: string | null;
      readonly afterMs: number;
    }
  | { readonly kind: "stop_app"; readonly appRunId: string }
  /** Hand the setup-only secrets to the supervisor with scope `setup`, and to the redactor. */
  | {
      readonly kind: "write_setup_secrets";
      readonly secrets: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    }
  /** `instructionsFile` is written and `prepareCommand` run, where there is one, before the supervisor is asked to start. */
  | {
      readonly kind: "start_runtime";
      readonly port: number;
      readonly request: SpawnRequest;
      readonly instructionsFile?: InstructionsFile;
      readonly prepareCommand?: string;
    }
  | { readonly kind: "probe_health"; readonly port: number; readonly afterMs: number }
  | { readonly kind: "subscribe_events"; readonly port: number }
  /**
   * `conversation === null` means the harness starts one first. `turnBase` asks
   * for the turn's snapshot before the prompt is sent, so nothing the agent does
   * can land ahead of it.
   */
  | {
      readonly kind: "prompt";
      readonly runId: string;
      readonly conversation: string | null;
      readonly text: string;
      readonly model: RuntimeModel;
      readonly effort: EffortLevel | null;
      readonly turnBase: DiffRefs | null;
      /** Fetched and handed to the agent before the prompt is sent. */
      readonly attachments: readonly AttachmentFetch[];
      readonly messageId: string;
      /** Whether the model reads images (`ModelGrantSpec.imageInput`). */
      readonly imageInput: boolean;
    }
  /** Snapshot the tree and measure it: at run end the status and both diffs, mid-run the session's diff alone. */
  | {
      readonly kind: "build_diffs";
      readonly runId: string;
      readonly purpose: DiffPurpose;
      readonly refs: DiffRefs;
      readonly turnBaseSha: string | null;
    }
  | { readonly kind: "diff_rebuild_timer"; readonly afterMs: number }
  | { readonly kind: "abort"; readonly runId: string; readonly conversation: string }
  | { readonly kind: "signal_runtime"; readonly signal: "SIGTERM" | "SIGKILL" }
  /**
   * Hand each value to the supervisor, which writes it where only the agent
   * reads, and to the redactor. The only place a value appears.
   */
  | {
      readonly kind: "write_secrets";
      readonly grantId: string;
      readonly secrets: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    }
  /** Answer the harness's held tool call through its permission gate. An accepted reply is not read as "the call ran". */
  | {
      readonly kind: "reply_permission";
      readonly requestId: string;
      readonly reply: "once" | "reject";
      readonly message: string | null;
    }
  /** Tell the object the harness ended the call behind its card, so the card is withdrawn. */
  | { readonly kind: "withdraw"; readonly ref: string }
  /** Answer or dismiss the question the harness is waiting on. */
  | { readonly kind: "reply_question"; readonly requestId: string; readonly reply: QuestionReply }
  | { readonly kind: "clear_secrets" }
  /** Hand the push token to the interpreter's single-use holder. It goes nowhere else until the `checkpoint` effect names its grant. */
  | {
      readonly kind: "hold_push_token";
      readonly grantId: string;
      readonly token: string;
      readonly cloneUrl: string;
      readonly ref: string;
      readonly purpose: "checkpoint" | "publish";
    }
  /** Snapshot the work tree as one commit on `parentSha` with the agent's message. Nothing is pushed. */
  | {
      readonly kind: "commit_work";
      readonly requestId: string;
      readonly runId: string;
      readonly message: string;
      readonly parentSha: string;
      /** The commit's author; null keeps OnCue. */
      readonly author: CommitIdentity | null;
      /** A pending update from base's commit, the commit's second parent; null when none. */
      readonly secondParent: string | null;
    }
  /** Record 07: run the update from base under the grant's token (`runBaseUpdate`), and apply it. */
  | {
      readonly kind: "update_from_base";
      readonly grantId: string;
      readonly token: string;
      readonly cloneUrl: string;
      readonly baseBranch: string;
      readonly parentSha: string;
      readonly author: CommitIdentity | null;
    }
  /** Revoke a token nothing will spend. */
  | { readonly kind: "revoke_token"; readonly token: string }
  /** Answer a `git_commit` call the reducer refused, in one sentence the model reads. */
  | {
      readonly kind: "commit_answer";
      readonly requestId: string;
      readonly text: string;
      readonly isError: boolean;
    }
  /**
   * Run `runCheckpoint` as the bridge uid. `pushGrantId` names the held grant,
   * or null to bundle; `sessionBaseSha` asks for the session's diff at the head.
   */
  | {
      readonly kind: "checkpoint";
      readonly checkpointId: string;
      readonly reason: CheckpointReason;
      readonly durableHeadSha: string;
      /** What the task branch holds, which a push to it is compared with and scanned from. */
      readonly branchHeadSha: string;
      /** The commit message of a publish; null for the object's own checkpoints, which keep `checkpointMessage`. */
      readonly message: string | null;
      readonly parentSha: string;
      /** Null until the first push names the branch; the push grant's ref then does. */
      readonly sessionBranch: string | null;
      /** The branch the sandbox cloned; `pushExact` refuses a grant naming it while the session has no branch. */
      readonly cloneBranch: string;
      readonly pushGrantId: string | null;
      readonly sessionBaseSha: string | null;
      /** A publish commit's author; null for the object's own checkpoints and when OnCue is the author. */
      readonly author: CommitIdentity | null;
      /** Set under a checkpoint grant: save to this session's hidden ref, keeping `previousSha` reachable. */
      readonly checkpointRef: {
        readonly sessionId: string;
        readonly previousSha: string | null;
      } | null;
      /** A publish's second parent: the base commit of an update from base left with conflicts. */
      readonly extraParents: readonly string[];
    }
  /** Keep bytes for an artifact the reducer just declared, until an upload grant arrives. */
  | {
      readonly kind: "stage_upload";
      readonly artifactId: string;
      readonly source:
        | { readonly kind: "checkpoint"; readonly checkpointId: string }
        | { readonly kind: "text"; readonly text: string }
        | { readonly kind: "check_log"; readonly checkRunId: string }
        | { readonly kind: "diff"; readonly digest: string }
        /** A picture's bytes, never redacted: the redactor matches text and would corrupt an image. */
        | { readonly kind: "screenshot" };
    }
  /** If no grant has taken the staged bytes by then, drop them and settle the upload as failed. */
  | { readonly kind: "upload_deadline"; readonly artifactId: string; readonly afterMs: number }
  /** Through the supervisor, as the agent user; the interpreter reads the log back and settles `check_settled`. */
  | {
      readonly kind: "run_check";
      readonly runId: string;
      readonly checkRunId: string;
      readonly command: string;
      readonly where: Where;
      readonly timeoutMs: number;
    }
  /** SIGTERM now, SIGKILL after `escalateAfterMs` if the check is still there. */
  | { readonly kind: "signal_check"; readonly checkRunId: string; readonly escalateAfterMs: number }
  /** Check `baseSha` out under the base root as the bridge, then hand it to the agent user. */
  | {
      readonly kind: "prepare_base";
      readonly runId: string;
      readonly dir: string;
      readonly baseSha: string;
    }
  /** PUT the staged bytes with the grant's bearer. The token lives in this effect and in the request, nowhere else. */
  | {
      readonly kind: "upload";
      readonly artifactId: string;
      readonly url: string;
      readonly token: string;
      readonly maxBytes: number;
    }
  /** After the runtime is down on `runtime.shutdown`, and never while a checkpoint is still settling: `runLink` finishes with `shutdown` and the process exits 0. */
  | { readonly kind: "close_link" }
  /** Never a token: the reducer has none to log. */
  | { readonly kind: "log"; readonly line: string };

export interface StepContext {
  readonly nowMs: number;
  readonly nowIso: string;
  /** Plan ids and the like. Never a credential, never an event id (the stamper mints those). */
  readonly newId: () => string;
  /** The relay's bound port, fixed for the process; OpenCode's config names it. */
  readonly relayPort: number;
  /** The tool server's bound port (`tool-server.ts`), fixed for the process; OpenCode's config names it too. */
  readonly toolPort: number;
  /** The port the harness serves on. The sandbox uses the adapter's `defaultPort`; the dev host picks a free one per bridge. */
  readonly runtimePort?: number | undefined;
  /** Whether this sandbox has the agent's browser, so its tools are offered. */
  readonly browser?: boolean | undefined;
  /** The runtime binary to spawn. Defaults to the sandbox's allowlisted path; the dev host overrides it. */
  readonly runtimeBinary?: string | undefined;
  /** The runtime's working directory. Defaults to the sandbox's `/workspace`; the dev host overrides it. */
  readonly runtimeCwd?: string | undefined;
  /** The runtime's `HOME` and XDG base. Defaults to the sandbox agent's home; the dev host overrides it. */
  readonly runtimeHome?: string | undefined;
  /** Where the supervisor writes development secrets. Defaults to the image's `SECRETS_DIR`; the dev host overrides it. */
  readonly runtimeSecretsDir?: string | undefined;
  /** Where the dev host keeps attachments; the image uses `ATTACHMENTS_ROOT`. */
  readonly runtimeAttachmentsDir?: string | undefined;
  /** Each other harness's binary on the dev host, by runtime id; the image's own path otherwise. */
  readonly runtimeBinaries?: Readonly<Record<string, string>> | undefined;
  /** The dev host's Node and runtime host, for a harness under the host; the image's otherwise. */
  readonly runtimeHost?: { readonly node: string; readonly host: string } | undefined;
  /** The dev host's build of OnCue's Pi extension; the image's otherwise. */
  readonly runtimeExtension?: string | undefined;
  /** The supervisor holds the preview port and the relay listens (record 09). */
  readonly previewRelay?: boolean | undefined;
}

export interface StepOutcome {
  readonly state: AgentState;
  readonly effects: readonly AgentEffect[];
}

/** A repo-less session's `run.started` still needs a 40-hex sha. Git's empty tree. */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const NO_REPOSITORY_BRANCH = "workspace";
export const DECIDED_RING_LIMIT = 512;
export const HEALTH_POLL_INTERVAL_MS = 250;
// 90 seconds: a cold OpenCode loads its plugin catalogue and reaches for
// models.dev before it answers, and a fresh container has no cache.
export const HEALTH_POLL_ATTEMPTS = 360;
export const AGENT_UID = 1001;
/** `runtime.disconnected` has no boot-failure reason yet; the detail carries the stage. */
export const BOOT_FAILURE_PREFIX = "boot failed";
/** Declared uploads waiting on a grant; past this a tool output is simply not offered. */
export const UPLOADS_LIMIT = 32;
/** Record 03's per-artifact ceiling. Larger tool outputs keep only their inline cut. */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
export const CHECKPOINT_PATCH_CONTENT_TYPE = "text/x-diff";
export const CHECKPOINT_PATCH_LABEL = "Checkpoint patch bundle";
export const TOOL_OUTPUT_CONTENT_TYPE = "text/plain; charset=utf-8";
/** How long a declared check log waits for its upload grant before its result is recorded without it. */
export const LOG_GRANT_WAIT_MS = 120_000;
/** At most one mid-run rebuild of the session diff starts in this long. */
export const DIFF_REBUILD_INTERVAL_MS = 15_000;

export type DiffPurpose = "run_end" | "mid_run";

/** `repository.checkpointed.reason` and `sandbox.checkpointed.reason` for each `checkpoint.create` reason. */
export const CHECKPOINT_REASONS: Readonly<
  Record<
    CheckpointReason,
    {
      readonly repository: PayloadOf<"repository.checkpointed">["reason"];
      readonly sandbox: PayloadOf<"sandbox.checkpointed">["reason"];
    }
  >
> = {
  idle: { repository: "idle_shutdown", sandbox: "idle" },
  lifetime_ceiling: { repository: "pre_replacement", sandbox: "lifetime_ceiling" },
  user_requested: { repository: "user_requested", sandbox: "user" },
  pause: { repository: "pause", sandbox: "pause" },
  cancel: { repository: "user_requested", sandbox: "cancel" },
};

function outcome(state: AgentState, ...effects: AgentEffect[]): StepOutcome {
  return { state, effects };
}

function log(line: string): AgentEffect {
  return { kind: "log", line };
}

function emit(value: Draft): AgentEffect {
  return { kind: "emit", draft: value };
}

/** The earlier outcome for an id, or null when it is new. */
export function replayedAck(ring: DecidedRing, id: string): AckOutcome | null {
  const entry = ring.entries.find((candidate) => candidate.id === id);
  return entry === undefined ? null : entry.outcome;
}

export function decide(ring: DecidedRing, id: string, outcomeOf: AckOutcome): DecidedRing {
  const entries = [...ring.entries, { id, outcome: outcomeOf }];
  return { limit: ring.limit, entries: entries.slice(Math.max(0, entries.length - ring.limit)) };
}

function ackRef(frame: CommandFrame | GrantFrame): AckRef {
  return frame.type === "bridge.command"
    ? { commandId: frame.command.commandId }
    : { grantId: frame.grantId };
}

function idOf(frame: CommandFrame | GrantFrame): string {
  return frame.type === "bridge.command" ? frame.command.commandId : frame.grantId;
}

/** Records the outcome and puts the ack first among the effects. */
function acked(
  state: AgentState,
  frame: CommandFrame | GrantFrame,
  outcomeOf: AckOutcome,
  ...effects: AgentEffect[]
): StepOutcome {
  return outcome(
    { ...state, decided: decide(state.decided, idOf(frame), outcomeOf) },
    { kind: "ack", ref: ackRef(frame), outcome: outcomeOf },
    ...effects,
  );
}

function rejected(reason: AckRejection): AckOutcome {
  return { kind: "rejected", reason };
}

const ACCEPTED: AckOutcome = { kind: "accepted" };

/** The name the session's work goes by: its task branch, or the branch it cloned until one is named. */
function branchOf(workspace: WorkspacePhase): string {
  return workspace.kind === "ready" || workspace.kind === "cloning"
    ? (workspace.taskBranch ?? workspace.branch)
    : NO_REPOSITORY_BRANCH;
}

/** `refs/heads/<name>` to `<name>`; the object's push grant names the branch it minted. */
function branchFromRef(ref: string): string | null {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

function baseShaOf(workspace: WorkspacePhase): string {
  return workspace.kind === "ready" || workspace.kind === "cloning"
    ? workspace.baseSha
    : EMPTY_TREE_SHA;
}

function headShaOf(workspace: WorkspacePhase): string {
  return workspace.kind === "ready" ? workspace.headSha : baseShaOf(workspace);
}

/** Clone failures whose detail is already a sentence for the person, shown without the "boot failed" prefix. */
export const PERSON_FACING_CLONE_FAILURES: ReadonlySet<string> = new Set([
  "commit_missing",
  "branch_missing",
  "timed_out",
]);

function bootFailure(
  stage: string,
  detail: string,
  personFacing = false,
): Draft<"runtime.disconnected"> {
  return draft("runtime.disconnected", null, {
    reason: "boot_failed",
    detail: summaryText(personFacing ? detail : `${BOOT_FAILURE_PREFIX}: ${stage}: ${detail}`),
    exitCode: null,
    diagnostics: [],
    expectReconnect: false,
  });
}

export function runStartedDraft(runId: string, workspace: WorkspacePhase): Draft<"run.started"> {
  return draft("run.started", runId, {
    baseSha: baseShaOf(workspace),
    branch: branchOf(workspace),
    resumedFrom: null,
  });
}

/** When the turn base could not be measured: the clone's head, with nothing counted. Sent anyway, because it is what ends the object's Git grant. */
function unmeasuredStatusDraft(
  runId: string,
  workspace: Extract<WorkspacePhase, { kind: "ready" }>,
): Draft<"repository.status"> {
  return repositoryStatusDraft(runId, {
    branch: workspace.taskBranch ?? workspace.branch,
    headSha: workspace.headSha,
    baseSha: workspace.baseSha,
    ahead: 0,
    behind: 0,
    dirty: false,
    changedFileCount: 0,
    untrackedFileCount: 0,
    additions: 0,
    deletions: 0,
  });
}

function diffRefsOf(state: AgentState): DiffRefs | null {
  const workspace = state.workspace;
  return workspace.kind === "ready"
    ? {
        branch: workspace.taskBranch ?? workspace.branch,
        baseSha: workspace.baseSha,
        parentSha: state.durableHead ?? workspace.headSha,
      }
    : null;
}

function outcomeTail(run: ActiveRun, workspace: WorkspacePhase, nowMs: number) {
  return {
    evidence: [],
    branch: workspace.kind === "ready" ? (workspace.taskBranch ?? workspace.branch) : null,
    pullRequestNumber: null,
    usage: null,
    durationMs: Math.max(0, nowMs - run.startedAtMs),
  };
}

function runFailedDraft(
  run: ActiveRun,
  workspace: WorkspacePhase,
  nowMs: number,
  category: string,
  message: string,
): Draft<"run.failed"> {
  return draft("run.failed", run.runId, {
    stage: "execution",
    error: { category: category.slice(0, 256), message: summaryText(message) },
    summary: null,
    ...outcomeTail(run, workspace, nowMs),
  });
}

/** What a checks-only run's summary says: it prompted no one, so there is no agent message to quote. */
export const CHECKS_ONLY_WHAT_CHANGED =
  "Ran the repository's checks on the current code. The agent was not asked anything.";

/** What a run's completion summary says it did and why, from what the agent last said and what was asked. */
export function runFacts(run: ActiveRun): { readonly whatChanged: string; readonly why: string } {
  return {
    whatChanged: run.checksOnly
      ? CHECKS_ONLY_WHAT_CHANGED
      : (run.lastAssistantText ?? "The agent finished without a final message."),
    why: `Requested: ${run.instructionText}`,
  };
}

export const DONE_VERIFICATION_TEXT = "None: this run changed no files, so no checks ran.";

export type RunChanges = NonNullable<PayloadOf<"run.completed">["changes"]>;

/** What a Done run that changed files says it checked: nothing, since OnCue checks only when asked. */
export const UNCHECKED_VERIFICATION_TEXT =
  "None: OnCue runs the repository's checks only when asked, or before a publish when that is turned on.";

/**
 * A prompted run ends Done and claims nothing about verification (record 14).
 * With no `changes` it changed no files, so the last change's checks still
 * stand; with `changes` its code is not checked by OnCue.
 */
function runCompletedDraft(
  run: ActiveRun,
  workspace: WorkspacePhase,
  nowMs: number,
  changes: RunChanges | null = null,
): Draft<"run.completed"> {
  const facts = runFacts(run);
  const performed = changes === null ? DONE_VERIFICATION_TEXT : UNCHECKED_VERIFICATION_TEXT;
  return draft("run.completed", run.runId, {
    summary: {
      whatChanged: summaryText(facts.whatChanged),
      why: summaryText(facts.why),
      verificationPerformed: summaryText(performed),
      limitations: [],
      nextStep: null,
    },
    ...outcomeTail(run, workspace, nowMs),
    ...(changes === null ? {} : { changes }),
  });
}

function runPausedDraft(runId: string, failure: RelayFailure): Draft<"run.paused"> {
  return draft("run.paused", runId, {
    reason: "model_failure",
    detail: summaryText(`Model request failed: ${failure.category}`),
    modelFailure: { category: failure.category, message: summaryText(failure.message), retries: 0 },
    checkpointId: null,
  });
}

const PAUSING_CATEGORIES: ReadonlySet<RelayFailure["category"]> = new Set([
  "authentication_failed",
  "usage_limit_reached",
  "model_unavailable",
]);

export type VerificationAtCommit = PayloadOf<"git.committed">["verificationState"];

/** Git's convention for a subject line. */
export const COMMIT_SUBJECT_CHARS = 72;

/** The commit a publish makes is named after what the user asked for: the first line of the instruction, cut to a subject's length. */
export function commitSubjectFor(instructionText: string): string {
  const firstLine = instructionText.trim().split("\n", 1)[0] as string;
  const subject = firstLine.trim().slice(0, COMMIT_SUBJECT_CHARS).trim();
  return subject === "" ? "Update from OnCue" : subject;
}

const VERIFICATION_BY_OUTCOME: Readonly<Record<string, VerificationAtCommit>> = {
  "run.verified": "passing",
  "run.failed": "failing",
  "run.completed_with_warnings": "partial",
};

/** How the run's checks ended, read off the terminal event verification proposed. A run that recorded no check has none, whatever it ended as. */
function verificationOf(
  effects: readonly AgentEffect[],
  recordedChecks: number,
): VerificationAtCommit {
  if (recordedChecks === 0) {
    return "none";
  }
  for (const effect of effects) {
    const state = effect.kind === "emit" ? VERIFICATION_BY_OUTCOME[effect.draft.type] : undefined;
    if (state !== undefined) {
      return state;
    }
  }
  return "none";
}

/**
 * How a run ended, for what `finishRun` keeps. `done` changed no files, so the
 * pending work and its check result are unchanged (record 14); `checks`
 * prompted nobody, so only the checks' result is new.
 */
export type RunEnding = "work" | "done" | "checks";

/** Everything the run tracked is preserved on `lastRun` for the next start's continuity checks. */
function finishRun(
  state: AgentState,
  run: ActiveRun,
  verification: VerificationAtCommit = "none",
  ending: RunEnding = "work",
): AgentState {
  // A checks-only run ends as one however it ends: verified, cancelled while
  // a check ran, or told no checks were declared.
  if (run.checksOnly || ending === "checks") {
    return {
      ...state,
      run: { kind: "idle" },
      // The next message continues the agent's conversation by naming this
      // run, so the conversation moves onto it. A run that recorded no check
      // leaves the last result standing.
      lastRun:
        state.lastRun === null
          ? null
          : {
              ...state.lastRun,
              runId: run.runId,
              promptedMessageIds: [...state.lastRun.promptedMessageIds, ...run.promptedMessageIds],
              verification: verification === "none" ? state.lastRun.verification : verification,
            },
    };
  }
  if (ending === "done") {
    return {
      ...state,
      run: { kind: "idle" },
      lastRun:
        run.conversation === null
          ? state.lastRun
          : {
              runId: run.runId,
              conversation: run.conversation,
              promptedMessageIds: run.promptedMessageIds,
              commitSubject:
                state.lastRun?.commitSubject ??
                state.described?.title ??
                state.unpublishedSubject ??
                commitSubjectFor(run.instructionText),
              verification: state.lastRun?.verification ?? "none",
            },
    };
  }
  // The agent's own title for the work when it gave one (record 07), else
  // the first instruction whose work has not been pushed yet.
  const subject =
    state.described?.title ?? state.unpublishedSubject ?? commitSubjectFor(run.instructionText);
  return {
    ...state,
    run: { kind: "idle" },
    unpublishedSubject: subject,
    lastRun:
      run.conversation === null
        ? state.lastRun
        : {
            runId: run.runId,
            conversation: run.conversation,
            promptedMessageIds: run.promptedMessageIds,
            commitSubject: subject,
            verification,
          },
  };
}

/** A `run.start` the parser let through: it names the run the object queued. */
export type RunStartFrame = CommandFrame & {
  readonly command: { readonly type: "run.start" };
  readonly runId: string;
};

function startRun(
  state: AgentState,
  frame: RunStartFrame,
  model: Extract<ModelPhase, { kind: "held" }>,
  ctx: StepContext,
): StepOutcome {
  const command = frame.command;
  const runId = frame.runId;
  const continues =
    state.lastRun !== null && command.payload.continuesRunId === state.lastRun.runId
      ? state.lastRun.conversation
      : null;
  const run: ActiveRun = {
    runId,
    commandId: command.commandId,
    conversation: continues,
    phase: "prompting",
    windDown: null,
    startedAtMs: ctx.nowMs,
    instructionText: command.payload.instruction.text,
    contextWindow: command.payload.model.contextWindow,
    effort: command.payload.model.effort ?? null,
    promptedMessageIds: [command.payload.instruction.messageId],
    normalizer: emptyNormalizerState,
    lastAssistantText: null,
    toolsRun: 0,
    skipRequiredChecks: command.payload.skipRequiredChecks === true,
    checksOnly: command.payload.checksOnly === true,
    gitAllowance: command.payload.gitAllowance ?? null,
    turnBaseSha: null,
    verification: null,
    subagents: NO_SUBAGENTS,
  };
  if (run.checksOnly) {
    return startChecksRun(
      {
        ...state,
        pendingStart: null,
        commitsThisRun: 0,
        resumeContext: frame.context ?? state.resumeContext,
        // A new checks run's results replace the last one's.
        checksNote: null,
      },
      { ...run, conversation: null },
      ctx,
    );
  }
  // The resume context is prepended to the prompt but kept out of
  // `instructionText`, which the completion summary quotes as the user's words.
  const context = frame.context ?? (continues === null ? state.resumeContext : null);
  // What OnCue's checks found since the agent's last turn rides the same way.
  const checksNote = state.checksNote === null ? null : `${state.checksNote}\n]`;
  // A new conversation (a new session, or the first prompt after a resume or a
  // replaced sandbox) leads with OnCue's standing instructions when the
  // harness's own system channel for them is not confirmed.
  const runtime = runtimeOf(state);
  const instructions = firstPromptInstructions({
    startsConversation: continues === null,
    systemChannelConfirmed: runtime.systemInstructionsConfirmed,
    block: standingForSession(
      runtime.standingInstructions,
      state.model.kind === "held" && state.model.connections === true,
    ),
  });
  // A push that landed since the agent's last turn is said once, the same way.
  const pushNote = state.pushNote ?? null;
  const text = [instructions, context, checksNote, pushNote, command.payload.instruction.text]
    .filter((part): part is string => part !== null)
    .join("\n\n");
  return outcome(
    {
      ...state,
      run: { kind: "active", ...run },
      pendingStart: null,
      commitsThisRun: 0,
      resumeContext: null,
      checksNote: null,
      pushNote: undefined,
    },
    {
      kind: "prompt",
      runId,
      conversation: continues,
      text,
      model: model.model,
      effort: run.effort,
      turnBase: diffRefsOf(state),
      attachments: frame.attachments ?? [],
      messageId: command.payload.instruction.messageId,
      imageInput: model.modelSpec?.imageInput ?? false,
    },
  );
}

/**
 * A checks-only run skips the prompt and goes straight to the run's end
 * (record 14). With no turn base there is no turn diff, so it always verifies.
 */
function startChecksRun(state: AgentState, run: ActiveRun, ctx: StepContext): StepOutcome {
  const running: ActiveRun = { ...run, phase: "running" };
  const started = emit(runStartedDraft(run.runId, state.workspace));
  const ended = endRun({ ...state, run: { kind: "active", ...running } }, running, ctx);
  return outcome(ended.state, started, ...ended.effects);
}

/**
 * `close_link` once the shutdown was asked for, the runtime is down, and no
 * checkpoint is still settling. Every arm that can be the last of those calls this.
 */
function closeLinkIfDone(state: AgentState): readonly AgentEffect[] {
  return state.stopping &&
    state.checkpoint.kind === "idle" &&
    (state.runtime.kind === "not_started" || state.runtime.kind === "exited")
    ? [{ kind: "close_link" }]
    : [];
}

/** The run the checkpoint's run-scoped events charge to: the active one, else the last one that ran. */
function chargedRunId(state: AgentState): string | null {
  return state.run.kind === "active" ? state.run.runId : (state.lastRun?.runId ?? null);
}

function checkpointedDrafts(
  phase: Extract<CheckpointPhase, { kind: "running" | "uploading" }>,
  kind: PayloadOf<"repository.checkpointed">["kind"],
  headSha: string,
  bundle: Unbranded<PayloadOf<"sandbox.checkpointed">["bundle"]>,
  nowMs: number,
  /** `checkpoint_ref`: the chain tip and the ref. `branch_push`: whether this checkpoint pushed. */
  detail:
    | { readonly chainSha: string; readonly ref: string }
    | { readonly pushed: boolean }
    | null = null,
): readonly AgentEffect[] {
  const reasons = CHECKPOINT_REASONS[phase.reason];
  const effects: AgentEffect[] = [];
  if (phase.runId !== null) {
    effects.push(
      emit(
        draft("repository.checkpointed", phase.runId, {
          checkpointId: phase.checkpointId,
          kind,
          headSha,
          bundle,
          reason: reasons.repository,
          ...(detail ?? {}),
        }),
      ),
    );
  }
  effects.push(
    emit(
      draft("sandbox.checkpointed", null, {
        checkpointId: phase.checkpointId,
        kind,
        headSha,
        bundle,
        reason: reasons.sandbox,
        durationMs: Math.max(0, nowMs - phase.startedAtMs),
      }),
    ),
  );
  return effects;
}

function withoutUpload(uploads: readonly PendingUpload[], artifactId: string): PendingUpload[] {
  return uploads.filter((upload) => upload.artifactId !== artifactId);
}

/** After a run ends: the held `run.start`, if any, is prompted now. */
function releasePending(state: AgentState, ctx: StepContext): StepOutcome {
  const pending = state.pendingStart;
  if (pending === null || state.model.kind !== "held") {
    return outcome({ ...state, pendingStart: null });
  }
  return startRun(state, pending, state.model, ctx);
}

/** Starts the runtime once the model grant is held and the workspace is ready (after chown) or absent. */
function maybeStart(state: AgentState, ctx: StepContext): StepOutcome {
  if (
    state.model.kind !== "held" ||
    state.runtime.kind !== "not_started" ||
    (state.workspace.kind !== "ready" && state.workspace.kind !== "none") ||
    setupHoldsStart(state.setup) ||
    state.stopping
  ) {
    return outcome(state);
  }
  const runtime = runtimeOf(state);
  const port = ctx.runtimePort ?? runtime.defaultPort;
  const instructionsFile = runtime.instructionsFile?.({
    attachmentsDir: ctx.runtimeAttachmentsDir,
  });
  return outcome(
    {
      ...state,
      runtime: { kind: "starting" },
      spawnedModels: promptableModels(runtime, state.model.model, state.model.catalog),
    },
    {
      kind: "start_runtime",
      port,
      request: runtime.planSpawn({
        port,
        spawnId: ctx.newId(),
        relayPort: ctx.relayPort,
        toolPort: ctx.toolPort,
        model: state.model.model,
        modelSpec: state.model.modelSpec,
        catalog: state.model.catalog,
        binary:
          runtime.id === DEFAULT_RUNTIME_ID ? ctx.runtimeBinary : ctx.runtimeBinaries?.[runtime.id],
        cwd: ctx.runtimeCwd,
        home: ctx.runtimeHome,
        secretsDir: ctx.runtimeSecretsDir,
        attachmentsDir: ctx.runtimeAttachmentsDir,
        hostPaths: ctx.runtimeHost,
        extensionPath: ctx.runtimeExtension,
        browser: ctx.browser,
      }),
      ...(instructionsFile === undefined ? {} : { instructionsFile }),
      ...(runtime.prepareCommand === undefined ? {} : { prepareCommand: runtime.prepareCommand }),
    },
  );
}

/**
 * The session's harness: the one its model grant named. Before the first
 * grant nothing has started, and the default answers for the log lines.
 */
/** The harness's own compaction point for the session's model, where both are known. */
function compactsAtOf(state: AgentState): number | null {
  const spec = state.model.kind === "held" ? state.model.modelSpec : null;
  const rule = runtimeOf(state).autoCompactAt;
  return spec === null || rule === undefined ? null : rule(spec);
}

export function runtimeOf(state: AgentState): RuntimePlan {
  return runtimePlan(state.model.kind === "held" ? state.model.runtime : DEFAULT_RUNTIME_ID);
}

/**
 * The reducer's entry point: one arm per input kind. A model failure the user
 * must fix pauses the run; other categories are only logged, since the runtime
 * retries safe failures itself (record 15).
 */
export function step(state: AgentState, input: AgentInput, ctx: StepContext): StepOutcome {
  return withSubagentLifecycle(state, stepSecretsLifecycle(state, input, ctx), ctx);
}

/**
 * A run's subagents go with it: when the run starts winding down each one
 * still running is aborted, and when it ends each one it took with it is
 * reported cancelled (`subagents.ts`). Every way a run winds down or ends
 * passes here.
 */
function withSubagentLifecycle(
  before: AgentState,
  stepped: StepOutcome,
  ctx: StepContext,
): StepOutcome {
  const was = before.run;
  if (was.kind !== "active" || was.subagents.agents.length + was.subagents.allowed.length === 0) {
    return stepped;
  }
  const now = stepped.state.run;
  if (now.kind !== "active" || now.runId !== was.runId) {
    const ended = onSubagentRunEnded(was.subagents, { runId: was.runId, nowMs: ctx.nowMs });
    return {
      state: stepped.state,
      effects: [
        ...stepped.effects,
        ...subagentEffects(was.runId, { state: NO_SUBAGENTS, ...ended }),
      ],
    };
  }
  if (now.phase === "winding_down" && was.phase !== "winding_down") {
    const wound = onWindDown(now.subagents);
    return {
      state: { ...stepped.state, run: { ...now, subagents: wound.state } },
      effects: [...stepped.effects, ...subagentEffects(was.runId, wound)],
    };
  }
  return stepped;
}

/** `subagents.ts`'s drafts and effects as the reducer's. */
function subagentEffects(runId: string, stepped: SubagentStep): AgentEffect[] {
  return [
    ...stepped.drafts.map(emit),
    ...stepped.effects.map((effect): AgentEffect => {
      if (effect.kind === "abort") {
        return { kind: "abort", runId, conversation: effect.agentId };
      }
      if (effect.kind === "log") {
        return log(effect.line);
      }
      return {
        kind: "reply_permission",
        requestId: effect.requestId,
        reply: effect.reply,
        message: effect.message,
      };
    }),
  ];
}

/**
 * An abort came back. One that failed for a subagent is forgotten
 * (`subagents.ts`), so the next stop, wind-down, or run end asks again. The
 * run's own abort changes nothing here: the idle that follows ends the run.
 */
function stepAbortSettled(
  state: AgentState,
  input: Extract<AgentInput, { kind: "abort_settled" }>,
): StepOutcome {
  const run = state.run;
  if (input.ok || run.kind !== "active" || run.runId !== input.runId) {
    return outcome(state);
  }
  const subagents = onAbortFailed(run.subagents, input.conversation);
  if (subagents === run.subagents) {
    return outcome(state);
  }
  return outcome(
    { ...state, run: { ...run, subagents } },
    log("a subagent's abort failed; the next stop, wind-down, or run end asks again"),
  );
}

function stepSecretsLifecycle(state: AgentState, input: AgentInput, ctx: StepContext): StepOutcome {
  const stepped = stepInner(state, input, ctx);
  // A held tool call or a waiting question does not outlive its run: OpenCode
  // leaves an aborted call's permission request pending, so it is rejected
  // here, where every run ending passes.
  const wasActive = state.run.kind === "active" ? state.run.runId : null;
  const stillActive = stepped.state.run.kind === "active" ? stepped.state.run.runId : null;
  if (wasActive === null || wasActive === stillActive) {
    return stepped;
  }
  let next = stepped;
  if (next.state.permissions.held.length > 0) {
    const asks = applyPermissions(
      next.state,
      onPermissionsRunEnded(next.state.permissions),
      wasActive,
    );
    next = { state: asks.state, effects: [...next.effects, ...asks.effects] };
  }
  if (next.state.secrets.waiting !== null) {
    const ended = applySecrets(next.state, onRunEnded(next.state.secrets), wasActive);
    next = { state: ended.state, effects: [...next.effects, ...ended.effects] };
  }
  if (next.state.questions.waiting !== null) {
    const ended = applyQuestions(next.state, onQuestionRunEnded(next.state.questions), null);
    next = { state: ended.state, effects: [...next.effects, ...ended.effects] };
  }
  return next;
}

/**
 * What the bridge writes as a card's expiry. A card has no deadline; the
 * object writes the card itself and new clients read this date as none.
 */
const NO_DEADLINE = APPROVAL_NO_DEADLINE;

/** A secret card out: it holds the next permission ask back, since the object shows one card at a time. */
function secretCardOpen(state: AgentState): boolean {
  return state.secrets.waiting?.asked === true;
}

/** A secret card out, or one waiting to go out: either takes the next turn from the permission asks. */
function secretTakesTurn(state: AgentState): boolean {
  return secretCardOpen(state) || hasUnsentRequest(state.secrets);
}

/** A permission card out: it holds a secret's card back. */
function permissionCardOut(state: AgentState): boolean {
  return state.permissions.held[0]?.forwarded === true;
}

/** Whether the harness spreads one reject to every other pending ask of the session (OpenCode does). */
function rejectSpreads(state: AgentState): boolean {
  return runtimeOf(state).rejectSettlesOtherAsks;
}

/** The requests a step tells the harness to reject. */
function rejectedIn(
  effects: readonly (PermissionsStep["effects"][number] | SecretsStep["effects"][number])[],
): readonly string[] {
  return effects.flatMap((effect) =>
    effect.kind === "reply_permission" && effect.reply === "reject" ? [effect.requestId] : [],
  );
}

/** `questions.ts` decides; this turns its effects into the reducer's. */
function applyQuestions(
  state: AgentState,
  stepped: QuestionsStep,
  runId: string | null,
): StepOutcome {
  const effects: AgentEffect[] = stepped.effects.map((effect) => {
    if (effect.kind === "emit_question") {
      // The object mints the id the card answers by and keeps this one as
      // the reference it echoes back.
      return emit(
        draft("question.asked", runId as string, {
          questionId: effect.ref,
          toolCallId: effect.callId,
          questions: effect.questions.map((question) => ({
            ...question,
            options: [...question.options],
          })),
        }),
      );
    }
    return effect.kind === "log" ? log(effect.line) : effect;
  });
  return { state: { ...state, questions: stepped.state }, effects };
}

/**
 * Sends the next card when none is out: a secret request first, since one
 * waits only while a permission card was out, then the next permission ask.
 */
function pumpCards(outcome: StepOutcome, runId: string | null): StepOutcome {
  const state = outcome.state;
  if (secretCardOpen(state) || permissionCardOut(state)) {
    return outcome;
  }
  const sent = hasUnsentRequest(state.secrets)
    ? translateSecrets(state, pumpSecrets(state.secrets, false), runId)
    : translatePermissions(state, pumpPermissions(state.permissions, false), runId);
  return { state: sent.state, effects: [...outcome.effects, ...sent.effects] };
}

/**
 * `permissions.ts` decides; this applies its step and sends the next card.
 * Where the harness spreads a reject, a secret request it took with it and
 * that was never shown is forgotten too.
 */
function applyPermissions(
  state: AgentState,
  stepped: PermissionsStep,
  runId: string | null,
): StepOutcome {
  const applied = translatePermissions(settleStarts(state, stepped), stepped, runId);
  const rejected = rejectedIn(stepped.effects);
  const settled =
    rejectSpreads(state) && rejected.length > 0
      ? {
          ...applied.state,
          secrets: onRequestSettledSecret(applied.state.secrets, {
            except: rejected[0] as string,
          }).state,
        }
      : applied.state;
  return pumpCards({ state: settled, effects: applied.effects }, runId);
}

/**
 * A subagent start the object answered: allowed, its slot waits for the
 * conversation; refused, the slot is given back to the run's limit.
 */
function settleStarts(state: AgentState, stepped: PermissionsStep): AgentState {
  const run = state.run;
  if (run.kind !== "active" || run.subagents.allowed.length === 0) {
    return state;
  }
  let subagents = run.subagents;
  for (const effect of stepped.effects) {
    if (effect.kind === "reply_permission") {
      subagents = onTaskAnswered(subagents, effect.requestId, effect.reply);
    }
  }
  return subagents === run.subagents ? state : { ...state, run: { ...run, subagents } };
}

/** The run a card is charged to: the one named, or the active one. */
function chargedRunOf(state: AgentState, runId: string | null): string | null {
  return runId ?? (state.run.kind === "active" ? state.run.runId : null);
}

/**
 * Turns `permissions.ts`'s effects into the reducer's. The object keeps only
 * the category, resource, tool kind, and call id, and writes the card itself.
 */
function translatePermissions(
  state: AgentState,
  stepped: PermissionsStep,
  runId: string | null,
): StepOutcome {
  const next: AgentState = { ...state, permissions: stepped.state };
  const effects: AgentEffect[] = [];
  const chargedRun = chargedRunOf(state, runId);
  for (const effect of stepped.effects) {
    switch (effect.kind) {
      case "emit_ask": {
        if (chargedRun === null) {
          effects.push(log("a permission ask with no run to charge it to"));
          break;
        }
        effects.push(
          emit(
            draft("approval.requested", chargedRun, {
              approvalId: effect.ref,
              title: "Agent permission",
              intendedAction: "The agent asked for a permission.",
              category: effect.ask.category,
              risk: "medium",
              resource: effect.ask.resource,
              requestedScope: "This request",
              expiresAt: NO_DEADLINE,
              toolCallId: effect.callId,
              ...(effect.ask.toolCategory === null
                ? {}
                : { toolCategory: effect.ask.toolCategory }),
              ...(effect.agentId === undefined ? {} : { agentId: effect.agentId }),
            } as never),
          ),
        );
        break;
      }
      case "log":
        effects.push(log(effect.line));
        break;
      default:
        effects.push(effect);
    }
  }
  return { state: next, effects };
}

/**
 * `secrets.ts` decides; this applies its step and sends the next card. Where
 * the harness spreads a reject, the permission asks it took with it are
 * forgotten rather than forwarded.
 */
function applySecrets(state: AgentState, stepped: SecretsStep, runId: string | null): StepOutcome {
  const applied = translateSecrets(state, stepped, runId);
  const settled =
    rejectSpreads(state) && rejectedIn(stepped.effects).length > 0
      ? { ...applied.state, permissions: dropUnsentAsks(applied.state.permissions) }
      : applied.state;
  return pumpCards({ state: settled, effects: applied.effects }, runId);
}

/**
 * Turns `secrets.ts`'s effects into the reducer's. The ack is remembered like
 * any other, so a redelivered grant gets the same answer.
 */
function translateSecrets(
  state: AgentState,
  stepped: SecretsStep,
  runId: string | null,
): StepOutcome {
  let next: AgentState = { ...state, secrets: stepped.state };
  const effects: AgentEffect[] = [];
  const chargedRun = chargedRunOf(state, runId);
  for (const effect of stepped.effects) {
    switch (effect.kind) {
      case "emit_request":
        if (chargedRun === null) {
          effects.push(log("a secret request with no run to charge it to"));
          break;
        }
        effects.push(
          emit(
            // The object keeps only `resource` and `toolCallId` and writes the
            // card itself; the rest is filled with what the bridge believes it asks.
            draft("approval.requested", chargedRun, {
              approvalId: effect.ref,
              title: `Supply ${effect.name}`,
              intendedAction: `The agent asked for the development secret ${effect.name}.`,
              category: "development_secret",
              risk: "medium",
              resource: effect.name,
              requestedScope: "This session's sandbox, until it stops",
              expiresAt: NO_DEADLINE,
              toolCallId: effect.callId,
            } as never),
          ),
        );
        break;
      case "ack": {
        const decision = effect.accepted ? ACCEPTED : rejected("wrong_state");
        next = { ...next, decided: decide(next.decided, effect.grantId, decision) };
        effects.push({ kind: "ack", ref: { grantId: effect.grantId }, outcome: decision });
        break;
      }
      case "log":
        effects.push(log(effect.line));
        break;
      default:
        effects.push(effect);
    }
  }
  return { state: next, effects };
}

function stepInner(state: AgentState, input: AgentInput, ctx: StepContext): StepOutcome {
  switch (input.kind) {
    case "secrets_written": {
      const written = applySecrets(
        state,
        onSecretsWritten(state.secrets, input.grantId, input.failedNames),
        null,
      );
      // A run.start held for these files is prompted now (see the frame arm).
      if (
        written.state.secrets.writes.length > 0 ||
        written.state.pendingStart === null ||
        written.state.run.kind === "active"
      ) {
        return written;
      }
      const released = releasePending(written.state, ctx);
      return { state: released.state, effects: [...written.effects, ...released.effects] };
    }
    case "connected": {
      // A withdrawal is not replayed with the events, so one sent while the link was down goes again.
      const withdrawn = [
        ...onPermissionsReconnected(state.permissions).effects,
        ...onSecretsReconnected(state.secrets).effects,
      ];
      return { state, effects: withdrawn as AgentEffect[] };
    }
    case "disconnected":
      return outcome(state);
    case "frame":
      return stepFrame(state, input.frame, ctx);
    case "clone_settled":
      return stepCloneSettled(state, input.grantId, input.result);
    case "chown_settled":
      if (state.workspace.kind === "handing_over") {
        if (!input.ok) {
          return outcome(
            { ...state, workspace: { kind: "failed", detail: input.detail } },
            emit(bootFailure("chown", input.detail)),
          );
        }
        return maybeStart({ ...state, workspace: { kind: "none" } }, ctx);
      }
      if (state.workspace.kind !== "ready") {
        return outcome(state, log("chown settled with no clone to hand over"));
      }
      if (!input.ok) {
        return outcome(
          { ...state, workspace: { kind: "failed", detail: input.detail } },
          emit(bootFailure("chown", input.detail)),
        );
      }
      return copyRestoredOrSetUp(state, ctx);
    case "restore_copied":
      return stepRestoreCopied(state, input.ok, input.durationMs, ctx);
    case "snapshot_wait_elapsed":
      return stepSnapshotSettled(state, "not_saved", ctx, "no word from the control plane");
    case "setup_settled":
      return stepSetupSettled(state, input.checkRunId, input.outcome);
    case "quiesce_settled":
      return stepQuiesceSettled(state, input.remaining);
    case "setup_scan_settled":
      return stepSetupScanSettled(state, input.outcome, ctx);
    case "setup_secrets_written":
      return stepSetupSecretsWritten(state, input.failedNames, ctx);
    case "services_started":
      return stepServicesStarted(state, input.results, ctx);
    case "app_started":
      return stepAppStarted(state, input.appRunId, input.ok, input.detail, ctx);
    case "app_probe":
      return stepAppProbe(state, input.appRunId, input.ready, ctx);
    case "project_reread":
      return stepProjectReread(state, input.appRunId, input.outcome, ctx);
    case "app_exited":
      return stepAppExited(state, input.appRunId, input.code, input.tail, ctx);
    case "runtime_started":
      return stepRuntimeStarted(state, input.result, ctx);
    case "health":
      return stepHealth(state, input.result);
    case "prompt_settled":
      return stepPromptSettled(state, input.runId, input.result, input.turnBase, ctx);
    case "abort_settled":
      return stepAbortSettled(state, input);
    case "runtime_event":
      return stepRuntimeEvent(state, input.event, ctx);
    case "model_failure":
      return stepModelFailure(state, input.failure);
    case "prompt_counts":
      // Between runs there is no answer to carry them, so they are dropped quietly.
      return state.run.kind === "active"
        ? stepRuntimeEvent(state, { kind: "prompt_counts", reading: input.reading }, ctx)
        : outcome(state);
    case "policy_tool_called":
      return stepPolicyTool(state, input.call, ctx);
    case "describe_tool_called":
      return stepDescribeTool(state, input.call);
    case "push_tool_called":
      return stepPushTool(state, input.call);
    case "preview_tool_called":
      return stepPreviewTool(state, input.start, ctx);
    case "rename_tool_called":
      return stepRenameTool(state, input.call);
    case "commit_tool_called":
      return stepCommitTool(state, input.requestId, input.call);
    case "screenshot_taken":
      return stepScreenshotTaken(state, input.artifactId, input.byteSize);
    case "commit_settled":
      return stepCommitSettled(state, input.requestId, input.result, ctx);
    case "base_update_settled":
      return stepBaseUpdateSettled(state, input.grantId, input.result);
    case "runtime_exited":
      return stepRuntimeExited(state, input.code, ctx);
    case "checkpoint_settled":
      return stepCheckpointSettled(
        state,
        input.checkpointId,
        input.result,
        input.diff,
        input.commit,
        ctx,
      );
    case "diffs_built":
      return input.purpose === "run_end"
        ? stepRunEndDiffs(state, input.runId, input.result, ctx)
        : stepMidRunDiffs(state, input.runId, input.result, ctx);
    case "diff_rebuild_due":
      return requestRebuild(
        { ...state, diffRebuild: { ...state.diffRebuild, timerArmed: false } },
        ctx,
      );
    case "upload_settled":
      return stepUploadSettled(state, input.artifactId, input.ok, ctx);
    case "check_settled":
      return stepVerification(
        state,
        input.runId,
        { kind: "check_settled", checkRunId: input.checkRunId, outcome: input.outcome },
        ctx,
      );
    case "base_prepared":
      return stepVerification(
        state,
        input.runId,
        { kind: "base_prepared", dir: input.dir, ok: input.ok },
        ctx,
      );
  }
}

function stepFrame(state: AgentState, frame: SessionFrame, ctx: StepContext): StepOutcome {
  switch (frame.kind) {
    case "malformed":
      return frame.ref === null
        ? outcome(state, log(`dropped a malformed frame: ${frame.detail}`))
        : outcome(state, { kind: "ack", ref: frame.ref, outcome: rejected("malformed") });
    case "command":
      return stepCommand(state, frame.frame, ctx);
    case "grant":
      return stepGrant(state, frame.frame, ctx);
    case "policy":
      return outcome({
        ...state,
        policy: frame.policy,
        describedEarlier: state.describedEarlier || frame.pullRequestDescribed === true,
      });
    case "approval":
      if (ownsRef(state.permissions, frame.requestRef)) {
        return applyPermissions(
          state,
          onPermissionFrame(state.permissions, frame, secretTakesTurn(state), rejectSpreads(state)),
          null,
        );
      }
      return applySecrets(state, onApprovalFrame(state.secrets, frame), null);
    case "question":
      return applyQuestions(state, onQuestionFrame(state.questions, frame), null);
    case "environment":
      return stepSnapshotSettled(state, frame.snapshot, ctx, null);
  }
}

/** What the tool accepts: the Git fields the agent wants changed, and why. A field left out keeps its value. */
export interface PolicyToolCall {
  readonly commit?: SessionPolicy["commit"] | undefined;
  readonly push?: SessionPolicy["push"] | undefined;
  readonly pullRequest?: SessionPolicy["pullRequest"] | undefined;
  readonly rationale: string;
}

/**
 * `policy.propose` becomes `policy.proposed`. The bridge fills in what the model
 * must not choose (the asking message and the policy version) and decides
 * nothing: the object computes the direction and refuses a stale proposal.
 */
function stepPolicyTool(state: AgentState, call: PolicyToolCall, ctx: StepContext): StepOutcome {
  if (state.run.kind !== "active" || state.policy === null) {
    return outcome(state, log("dropped a policy_propose call: no active run or no policy yet"));
  }
  const from = state.policy;
  const to: SessionPolicy = {
    ...from,
    commit: call.commit ?? from.commit,
    push: call.push ?? from.push,
    pullRequest: call.pullRequest ?? from.pullRequest,
  };
  return outcome(
    state,
    emit(
      draft("policy.proposed", null, {
        proposalId: ctx.newId() as PayloadOf<"policy.proposed">["proposalId"],
        triggeringMessageId: state.run.promptedMessageIds.at(
          -1,
        ) as PayloadOf<"policy.proposed">["triggeringMessageId"],
        from,
        to,
        direction: "mixed",
        rationale: summaryText(call.rationale),
      }),
    ),
  );
}

/** What the describe tool accepts, already checked by `parseDescribeToolCall`. Null keeps what an earlier call said. */
export interface DescribeToolCall {
  readonly branchName: string | null;
  readonly title: string | null;
  readonly body: string | null;
}

/**
 * `pull_request_describe` becomes `pull_request.described`, charged to the
 * active run. Text, not authority: the object admits it only while that run
 * is running, and it opens and pushes nothing.
 */
function stepDescribeTool(state: AgentState, call: DescribeToolCall): StepOutcome {
  if (state.run.kind !== "active") {
    return outcome(state, log("dropped a pull_request_describe call: no active run"));
  }
  // The latest value of each field, as the object keeps it, so a publish's
  // final commit can be named after the title the agent gave.
  const described: DescribeToolCall = {
    branchName: call.branchName ?? state.described?.branchName ?? null,
    title: call.title ?? state.described?.title ?? null,
    body: call.body ?? state.described?.body ?? null,
  };
  return outcome(
    { ...state, described },
    emit(
      draft("pull_request.described", state.run.runId, {
        title: call.title,
        body: call.body,
        branchName: call.branchName,
      }),
    ),
  );
}

/** What the push tool accepts, already checked by `parsePushToolCall`. */
export interface PushToolCall {
  readonly openPullRequest: boolean;
  /** The agent says the person's own message asked for this push. */
  readonly userAsked: boolean;
}

/**
 * What a `git_push` call comes to in the active run (record 07), from the
 * policy the object last sent: `off` when the person kept pushing to
 * themselves, `push` when the session's setting, a click's allowance, or the
 * person's own message lets the agent, and `offer` otherwise, where the ask
 * waits for the person's answer under the reply. The object decides again at
 * the run's end, against its own rows.
 */
export function agentPushStanding(
  state: AgentState,
  call: PushToolCall = { openPullRequest: false, userAsked: false },
): {
  readonly standing: "off" | "push" | "offer";
  readonly pullRequest: boolean;
} {
  const policy = state.policy;
  const run = state.run;
  const allowance = run.kind === "active" ? run.gitAllowance : null;
  if (policy !== null && (policy.push === "never" || policy.agentPush === "off")) {
    return { standing: "off", pullRequest: false };
  }
  const pushes = policy?.push === "auto" || allowance !== null || call.userAsked;
  return {
    standing: pushes ? "push" : "offer",
    pullRequest: call.openPullRequest && policy?.pullRequest !== "never",
  };
}

/**
 * Record 07: a push that would open a pull request waits until the session has
 * the agent's description, so the draft never opens with only OnCue's
 * fallback text because the model skipped a step. Decided here, not left to
 * the tool's wording.
 */
export function needsDescriptionFirst(state: AgentState, call: PushToolCall): boolean {
  const { standing, pullRequest } = agentPushStanding(state, call);
  if (standing === "off" || !pullRequest || state.describedEarlier) {
    return false;
  }
  return (state.described?.title ?? state.described?.body ?? null) === null;
}

export const DESCRIBE_FIRST_ANSWER =
  "Not asked yet: a push that opens a pull request needs its description first. Call pull_request_describe now with a title and a body for this change, then call git_push again with the same arguments.";

/** The `git_push` tool's answer, from the bridge's own state; the ask itself is the reducer's. */
export function pushToolAnswer(
  state: AgentState,
  call: PushToolCall,
): { readonly text: string; readonly isError: boolean } {
  if (state.run.kind !== "active") {
    return { text: "Not asked: no run is active.", isError: true };
  }
  const { standing, pullRequest } = agentPushStanding(state, call);
  if (needsDescriptionFirst(state, call)) {
    return { text: DESCRIBE_FIRST_ANSWER, isError: true };
  }
  if (standing === "off") {
    return {
      text: "Not asked: the user pushes this session's work themselves. Do not ask them to let you. Say the work is ready; they can press Push in OnCue.",
      isError: true,
    };
  }
  const noPullRequest =
    call.openPullRequest && !pullRequest
      ? " Pull requests are off for this session, so none will be opened."
      : "";
  if (standing === "offer") {
    return {
      text: `Offered. When your reply ends, the user sees a box under it asking whether to push${pullRequest ? " and open a draft pull request" : ""}, with Yes and Not now.${noPullRequest} Do not ask again in words and do not push yourself. Say briefly what is ready, then end your reply.`,
      isError: false,
    };
  }
  return {
    text: `Asked. OnCue pushes this session's branch when your reply ends, with what you committed with git_commit and anything left in the tree${pullRequest ? ", and opens the draft pull request" : ""}. Where the branch already existed before this session, OnCue asks the user first. The timeline says what happened.${noPullRequest} Do not push yourself. End your reply now so the push can start.`,
    isError: false,
  };
}

/**
 * `git_push` becomes `git.push.asked`, charged to the active run, unless the
 * person kept pushing to themselves. A request, not authority: the object
 * decides at the run's end whether it pushes or the ask stands as an offer.
 */
function stepPushTool(state: AgentState, call: PushToolCall): StepOutcome {
  if (state.run.kind !== "active") {
    return outcome(state, log("dropped a git_push call: no active run"));
  }
  const { standing, pullRequest } = agentPushStanding(state, call);
  if (standing === "off") {
    return outcome(state, log("dropped a git_push call: the agent may not ask in this session"));
  }
  if (needsDescriptionFirst(state, call)) {
    return outcome(state, log("held a git_push call: the pull request has no description yet"));
  }
  return outcome(
    state,
    emit(
      draft("git.push.asked", state.run.runId, {
        openPullRequest: pullRequest,
        ...(call.userAsked ? { userAsked: true } : {}),
      }),
    ),
  );
}

/** What the rename tool accepts, already checked by `parseBranchRenameToolCall`. */
export interface BranchRenameToolCall {
  /** The person's words for the new name, one line; the object slugs them. */
  readonly name: string;
  /** Always true: the tool refuses a call that does not say the person asked. */
  readonly userAsked: true;
}

/**
 * The `branch_rename` tool's answer, from the bridge's own state. The name it
 * reports is the one record 07's rule gives these words; the object makes the
 * name itself when the run ends, and takes other hex digits if another
 * session holds it.
 */
export function renameToolAnswer(
  state: AgentState,
  call: BranchRenameToolCall,
): { readonly text: string; readonly isError: boolean } {
  if (state.run.kind !== "active") {
    return { text: "Not asked: no run is active.", isError: true };
  }
  if (state.workspace.kind !== "ready") {
    return { text: "Not asked: this session has no repository checked out.", isError: true };
  }
  const name = sessionBranchName(call.name, state.sessionId, 0);
  const named = name === null ? "a name made from those words" : name;
  return {
    text: `Asked. When your reply ends, OnCue renames this session's branch to ${named}, with a different four-character ending if another session holds that name, unless it refuses. The timeline tells the user which. Do not rename, create or switch branches with Git yourself. Tell the user the name OnCue will give, then end your reply.`,
    isError: false,
  };
}

/**
 * `branch_rename` becomes `git.branch.rename_asked`, charged to the active
 * run. A request, not authority: the object decides at the run's end, against
 * its own rows, and makes the name itself.
 */
function stepRenameTool(state: AgentState, call: BranchRenameToolCall): StepOutcome {
  if (state.run.kind !== "active" || state.workspace.kind !== "ready") {
    return outcome(state, log("dropped a branch_rename call: no active run in a repository"));
  }
  return outcome(
    state,
    emit(
      draft("git.branch.rename_asked", state.run.runId, {
        words: call.name,
        userAsked: call.userAsked,
      }),
    ),
  );
}

/** What the commit tool accepts, already checked by `parseCommitToolCall`. */
export interface CommitToolCall {
  /** Subject line, then an optional body after a blank line, the way git reads it. */
  readonly message: string;
}

/** Record 07: the agent commits as it goes, but not without end; a run that commits more than this is looping. */
export const MAX_COMMITS_PER_RUN = 30;

/** What the interpreter reports from an update from base, the patch already applied. */
export type BaseUpdateOutcome =
  | { readonly kind: "up_to_date"; readonly baseSha: string }
  | {
      readonly kind: "merged" | "fast_forwarded" | "conflicts";
      readonly baseSha: string;
      readonly headSha: string;
      readonly files: readonly string[];
    }
  | {
      readonly kind: "failed";
      readonly failure: "fetch_failed" | "merge_failed" | "apply_failed" | "unknown";
      readonly baseSha: string | null;
    };

/** How many conflicted paths `git.base.updated` names. */
const MAX_CONFLICT_FILES = 50;

export type CommitOutcome =
  | {
      readonly kind: "committed";
      readonly sha: string;
      readonly parentSha: string;
      readonly commit: DiffReport | null;
    }
  | { readonly kind: "unchanged"; readonly sha: string }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * `git_commit` (record 07): the bridge's own Git snapshots the work tree on the
 * agent's last commit, so the agent's `.git` is never read, and nothing is
 * pushed. One at a time, during an active run, under `commit: auto`, with no
 * checkpoint in flight, and at most `MAX_COMMITS_PER_RUN`; every refusal is
 * answered to the model. `commit: manual` governs this tool only: a user-directed
 * push is the user's own consent, and the idle or ceiling checkpoint is not an
 * agent commit (records 07 and 09).
 */
function stepCommitTool(state: AgentState, requestId: string, call: CommitToolCall): StepOutcome {
  const refuse = (text: string) =>
    outcome(state, { kind: "commit_answer", requestId, text, isError: true });
  if (state.run.kind !== "active") {
    return refuse("Not committed: no run is active.");
  }
  // Narrowing applies at once, so the latest policy is read on every call. A
  // policy that has not arrived yet is not taken as permission.
  if (state.policy === null) {
    return refuse(
      "Not committed: the session's Git policy has not reached the sandbox yet; try again in a moment.",
    );
  }
  if (state.policy.commit === "manual") {
    return refuse(
      "Not committed: the user asked not to commit until they say so (the session's commit policy is manual). Leave the changes in the work tree; nothing is lost, and do not run git commit yourself.",
    );
  }
  if (state.workspace.kind !== "ready") {
    return refuse("Not committed: the repository is not ready.");
  }
  if (state.checkpoint.kind !== "idle") {
    return refuse("Not committed: a checkpoint is in progress; try again in a moment.");
  }
  if (state.commitInFlight !== null) {
    return refuse("Not committed: the previous commit is still being made; wait for its answer.");
  }
  if (state.commitsThisRun >= MAX_COMMITS_PER_RUN) {
    return refuse(
      `Not committed: this run has already made ${MAX_COMMITS_PER_RUN} commits, the most a run may.`,
    );
  }
  return outcome(
    {
      ...state,
      commitInFlight: { requestId, message: call.message },
      commitsThisRun: state.commitsThisRun + 1,
    },
    {
      kind: "commit_work",
      requestId,
      runId: state.run.runId,
      message: call.message,
      parentSha: state.chainTip ?? state.durableHead ?? state.workspace.headSha,
      author: state.commitAuthor,
      secondParent: state.pendingBaseMerge?.baseSha ?? null,
    },
  );
}

/**
 * Record 07: the object's base grant asks for an update from base. It runs
 * only with the work tree quiet: no run, checkpoint, commit, or other update.
 * Otherwise the token is revoked unspent and the update is reported failed.
 */
function stepBaseGrant(
  state: AgentState,
  frame: Extract<GrantFrame, { kind: "base" }>,
): StepOutcome {
  const busy =
    state.workspace.kind !== "ready" ||
    state.run.kind !== "idle" ||
    state.checkpoint.kind !== "idle" ||
    state.commitInFlight !== null ||
    state.baseUpdate !== null;
  if (busy || state.workspace.kind !== "ready") {
    return acked(
      state,
      frame,
      ACCEPTED,
      { kind: "revoke_token", token: frame.token },
      emit(
        draft("git.base.updated", null, {
          baseBranch: frame.baseBranch,
          baseSha: null,
          headSha: null,
          outcome: "failed",
          files: [],
          failure: "busy",
        }),
      ),
    );
  }
  return acked(
    { ...state, baseUpdate: { grantId: frame.grantId, baseBranch: frame.baseBranch } },
    frame,
    ACCEPTED,
    {
      kind: "update_from_base",
      grantId: frame.grantId,
      token: frame.token,
      cloneUrl: frame.repository.cloneUrl,
      baseBranch: frame.baseBranch,
      parentSha: state.chainTip ?? state.durableHead ?? state.workspace.headSha,
      author: state.commitAuthor,
    },
  );
}

/** The update's report; the chain moves to the merge, or waits on the conflicts' resolution. */
function stepBaseUpdateSettled(
  state: AgentState,
  grantId: string,
  result: BaseUpdateOutcome,
): StepOutcome {
  const update = state.baseUpdate;
  if (update === null || update.grantId !== grantId) {
    return outcome(state, log("an update from base settled that was not in flight"));
  }
  const report = (payload: Omit<PayloadOf<"git.base.updated">, "baseBranch">) =>
    emit(draft("git.base.updated", null, { baseBranch: update.baseBranch, ...payload }));
  const idle: AgentState = { ...state, baseUpdate: null };
  switch (result.kind) {
    case "failed":
      return outcome(
        idle,
        report({
          baseSha: result.baseSha,
          headSha: null,
          outcome: "failed",
          files: [],
          failure: result.failure,
        }),
      );
    case "up_to_date":
      return outcome(
        idle,
        report({
          baseSha: result.baseSha,
          headSha: null,
          outcome: "up_to_date",
          files: [],
          failure: null,
        }),
      );
    default: {
      const workspace =
        state.workspace.kind === "ready"
          ? { ...state.workspace, baseSha: result.baseSha }
          : state.workspace;
      return outcome(
        {
          ...idle,
          workspace,
          chainTip: result.headSha,
          pendingBaseMerge:
            result.kind === "conflicts"
              ? { baseSha: result.baseSha, baseBranch: update.baseBranch }
              : null,
        },
        report({
          baseSha: result.baseSha,
          headSha: result.headSha,
          outcome: result.kind,
          files: result.files.slice(0, MAX_CONFLICT_FILES),
          failure: null,
        }),
      );
    }
  }
}

/** A commit that resolved a pending update from base records the merge, as `git.base.updated` merged. */
function mergeResolved(state: AgentState, headSha: string): readonly AgentEffect[] {
  const pending = state.pendingBaseMerge;
  return pending === null
    ? []
    : [
        emit(
          draft("git.base.updated", null, {
            baseBranch: pending.baseBranch,
            baseSha: pending.baseSha,
            headSha,
            outcome: "merged",
            files: [],
            failure: null,
          }),
        ),
      ];
}

/** A commit becomes the chain's tip and is reported as `git.committed`; the model was already answered. */
function stepCommitSettled(
  state: AgentState,
  requestId: string,
  result: CommitOutcome,
  ctx: StepContext,
): StepOutcome {
  if (state.commitInFlight === null || state.commitInFlight.requestId !== requestId) {
    return outcome(state, log("a commit settled that was not in flight"));
  }
  const message = state.commitInFlight.message;
  const next: AgentState = { ...state, commitInFlight: null };
  if (result.kind === "failed") {
    return outcome(next, log(`git_commit failed: ${result.detail}`));
  }
  if (result.kind === "unchanged") {
    return outcome(
      next,
      log(`git_commit made no commit: the tree is unchanged at ${result.sha.slice(0, 8)}`),
    );
  }
  const resolved = mergeResolved(state, result.sha);
  if (state.run.kind !== "active" || state.workspace.kind !== "ready") {
    // The run ended while the snapshot ran; the commit exists in the scratch
    // objects and the next checkpoint's parent is still right.
    return outcome(
      { ...next, chainTip: result.sha, pendingBaseMerge: null },
      log("git_commit settled after its run ended"),
      ...resolved,
    );
  }
  return outcome(
    { ...next, chainTip: result.sha, pendingBaseMerge: null },
    ...resolved,
    emit(
      draft("git.committed", state.run.runId, {
        commitSha: result.sha,
        parentSha: result.parentSha,
        branch: state.workspace.taskBranch ?? state.workspace.branch,
        message: summaryText(message),
        // The agent asked for this commit through its `git_commit` tool.
        authorType: "agent",
        authorName: state.commitAuthor?.name ?? COMMIT_AUTHOR_NAME,
        committedAt: ctx.nowIso,
        files: result.commit === null ? [] : result.commit.files,
        additions: result.commit === null ? 0 : result.commit.additions,
        deletions: result.commit === null ? 0 : result.commit.deletions,
        verificationState: "none",
        policy: {
          policyVersion: state.policy?.version ?? 1,
          rule: "auto_commit",
          approvalId: null,
        },
      } as PayloadOf<"git.committed">),
    ),
  );
}

/**
 * The object asked for a shutdown or checkpoint and owns the run's terminal
 * event, so the run winds down with no event of ours. Only the move into
 * winding down aborts, so two commands sent back to back do not abort twice.
 */
function windDownForObject(state: AgentState): {
  readonly run: RunSlot;
  readonly effects: readonly AgentEffect[];
} {
  if (state.run.kind !== "active" || state.run.phase === "winding_down") {
    return { run: state.run, effects: [] };
  }
  if (state.run.phase === "verifying") {
    return cancelVerification(state.run);
  }
  return {
    run: { ...state.run, phase: "winding_down", windDown: "cancelled_by_object" },
    // A run measuring its diffs has an idle runtime, and its build ends it.
    effects:
      state.run.conversation === null || state.run.phase === "diffing"
        ? []
        : [
            {
              kind: "abort",
              runId: state.run.runId,
              conversation: state.run.conversation,
            },
          ],
  };
}

/**
 * Order: a replayed ack first, then the command type, then runtime readiness,
 * then the command's own rule. A cancel or shutdown emits no run event: the
 * object already committed the run's terminal. Every ack is written to `decided`.
 */
function stepCommand(state: AgentState, frame: CommandFrame, ctx: StepContext): StepOutcome {
  const command = frame.command;
  const replayed = replayedAck(state.decided, command.commandId);
  if (replayed !== null) {
    return outcome(state, {
      kind: "ack",
      ref: { commandId: command.commandId },
      outcome: replayed,
    });
  }
  if (command.type === "runtime.shutdown") {
    const wound = windDownForObject(state);
    // The secrets go with the runtime: the files are removed and forgotten.
    const asks = applyPermissions(state, onPermissionsRunEnded(state.permissions), null);
    const secretsCleared = applySecrets(asks.state, onShutdown(asks.state.secrets), null);
    const cleared = applyQuestions(
      secretsCleared.state,
      onQuestionRunEnded(secretsCleared.state.questions),
      null,
    );
    const effects: AgentEffect[] = [
      ...wound.effects,
      ...asks.effects,
      ...secretsCleared.effects,
      ...cleared.effects,
    ];
    const stopping: AgentState = {
      ...cleared.state,
      run: wound.run,
      stopping: true,
      pendingStart: null,
    };
    if (state.runtime.kind === "not_started" || state.runtime.kind === "exited") {
      effects.push(...closeLinkIfDone(stopping));
    } else {
      effects.push({ kind: "signal_runtime", signal: "SIGTERM" });
    }
    return acked(stopping, frame, ACCEPTED, ...effects);
  }
  if (command.type === "checkpoint.create") {
    return stepCheckpointCreate(state, frame, command.payload.reason, ctx);
  }
  if (state.runtime.kind !== "ready" || state.stopping) {
    return acked(state, frame, rejected("no_runtime"));
  }
  switch (command.type) {
    case "app.start":
      return stepAppStart(state, frame, ctx);
    case "app.stop":
      return stepAppStop(state, frame);
    case "run.start": {
      if (frame.runId === null) {
        // The parser refuses a `run.start` frame that names no run; this is
        // the reducer saying the same about a frame handed to it directly.
        return acked(state, frame, rejected("malformed"));
      }
      const start: RunStartFrame = { ...frame, command, runId: frame.runId };
      // A run's record names its model. A start for another model than the
      // one granted would be prompted on the granted one, so it is refused
      // rather than run under the wrong name; a checks-only run prompts none.
      if (
        state.model.kind === "held" &&
        command.payload.checksOnly !== true &&
        !sameModel(state.model.model, command.payload.model)
      ) {
        return acked(state, frame, rejected("wrong_state"));
      }
      if (state.run.kind === "active") {
        if (state.run.phase === "winding_down" && state.pendingStart === null) {
          return acked({ ...state, pendingStart: start }, frame, ACCEPTED);
        }
        return acked(state, frame, rejected("wrong_state"));
      }
      if (state.pendingStart !== null || state.model.kind !== "held") {
        return acked(state, frame, rejected("wrong_state"));
      }
      const messageId = command.payload.instruction.messageId;
      if (state.lastRun?.promptedMessageIds.includes(messageId) === true) {
        return acked(state, frame, rejected("duplicate"));
      }
      if (state.secrets.writes.length > 0) {
        // The launch's secrets are being written; the prompt waits for the
        // supervisor so the agent's first tool call finds the files in place.
        return acked({ ...state, pendingStart: start }, frame, ACCEPTED);
      }
      const started = startRun(state, start, state.model, ctx);
      return acked(started.state, frame, ACCEPTED, ...started.effects);
    }
    case "run.follow_up": {
      if (command.payload.delivery === "run_next") {
        // The object holds these for the next run; acking keeps a stray one
        // from being retried forever.
        return acked(state, frame, ACCEPTED);
      }
      const run = state.run;
      if (run.kind !== "active" || run.phase !== "running" || run.conversation === null) {
        return acked(state, frame, rejected("wrong_state"));
      }
      if (run.promptedMessageIds.includes(command.payload.messageId)) {
        return acked(state, frame, rejected("duplicate"));
      }
      if (state.model.kind !== "held") {
        return acked(state, frame, rejected("wrong_state"));
      }
      return acked(
        {
          ...state,
          run: {
            ...run,
            promptedMessageIds: [...run.promptedMessageIds, command.payload.messageId],
            skipRequiredChecks:
              run.skipRequiredChecks || command.payload.skipRequiredChecks === true,
            // A steer's toggle only widens, as the object keeps it.
            gitAllowance:
              run.gitAllowance === "push_and_pull_request"
                ? run.gitAllowance
                : (command.payload.gitAllowance ?? run.gitAllowance),
          },
        },
        frame,
        ACCEPTED,
        {
          kind: "prompt",
          runId: run.runId,
          conversation: run.conversation,
          text: command.payload.text,
          model: state.model.model,
          effort: run.effort,
          turnBase: null,
          attachments: frame.attachments ?? [],
          messageId: command.payload.messageId,
          imageInput: state.model.modelSpec?.imageInput ?? false,
        },
      );
    }
    case "agent.stop": {
      const run = state.run;
      if (run.kind !== "active" || run.runId !== frame.runId) {
        return acked(state, frame, rejected("wrong_state"));
      }
      const stopped = onStopAsked(run.subagents, command.payload.agentId);
      if (!stopped.accepted) {
        return acked(state, frame, rejected("wrong_state"));
      }
      return acked(
        { ...state, run: { ...run, subagents: stopped.state } },
        frame,
        ACCEPTED,
        ...subagentEffects(run.runId, stopped),
      );
    }
    case "run.cancel": {
      if (state.pendingStart !== null && state.pendingStart.runId === frame.runId) {
        // Accepted but not prompted yet, behind a wind-down or the launch's
        // secret files: dropped here, or it would start after its cancel.
        return acked({ ...state, pendingStart: null }, frame, ACCEPTED);
      }
      const run = state.run;
      if (run.kind !== "active" || run.runId !== frame.runId) {
        return acked(state, frame, rejected("wrong_state"));
      }
      if (run.phase === "winding_down") {
        return acked(state, frame, ACCEPTED);
      }
      if (run.phase === "verifying") {
        const wound = cancelVerification(run);
        return acked({ ...state, run: wound.run }, frame, ACCEPTED, ...wound.effects);
      }
      const effects: AgentEffect[] =
        run.conversation === null || run.phase === "diffing"
          ? []
          : [{ kind: "abort", runId: run.runId, conversation: run.conversation }];
      return acked(
        { ...state, run: { ...run, phase: "winding_down", windDown: "cancelled_by_object" } },
        frame,
        ACCEPTED,
        ...effects,
      );
    }
    default:
      return acked(state, frame, rejected("unsupported"));
  }
}

/**
 * A checkpoint needs git, not the runtime, so it is admitted in any runtime
 * phase. An active run winds down as for `runtime.shutdown`.
 */
function stepCheckpointCreate(
  state: AgentState,
  frame: CommandFrame,
  reason: CheckpointReason,
  ctx: StepContext,
): StepOutcome {
  if (state.workspace.kind !== "ready" || state.checkpoint.kind !== "idle") {
    return acked(state, frame, rejected("wrong_state"));
  }
  const wound = windDownForObject(state);
  const effects: AgentEffect[] = [...wound.effects];
  const checkpointId = ctx.newId();
  const runId = chargedRunId(state);
  const durableHeadSha = state.durableHead ?? state.workspace.headSha;
  // The agent's commits come first: the checkpoint's snapshot sits on top of
  // them, and the push carries the chain with the messages the agent wrote.
  const parentSha = state.chainTip ?? durableHeadSha;
  // A publish is the user's push; the grant's id is the push's id, so the
  // object can match the report to the push it asked for.
  const checkpointGrant = state.pushGrant?.purpose === "checkpoint";
  const publish: PublishInFlight | null =
    reason === "user_requested" &&
    state.pushGrant !== null &&
    !checkpointGrant &&
    state.lastRun !== null
      ? {
          pushId: state.pushGrant.grantId,
          // The agent's title or the user's first line; cleaned as every
          // commit message is, so the event says what the commit says.
          message: commitMessageOrFallback(state.pushGrant.subject ?? state.lastRun.commitSubject),
          verification: state.lastRun.verification,
          parentSha,
          // The push grant's ref names the branch; a workspace that has none
          // yet is on the base branch, which is not the name the work gets.
          branch:
            state.workspace.taskBranch ??
            branchFromRef(state.pushGrant.ref) ??
            state.workspace.branch,
          policyVersion: state.policy?.version ?? 1,
          authorName: state.commitAuthor?.name ?? COMMIT_AUTHOR_NAME,
        }
      : null;
  effects.push({
    kind: "checkpoint",
    checkpointId,
    reason,
    message: publish === null ? null : publish.message,
    durableHeadSha,
    branchHeadSha: state.branchHead ?? durableHeadSha,
    parentSha,
    // Null until the first push names the branch; the push grant's ref then does.
    sessionBranch: state.workspace.taskBranch,
    cloneBranch: state.workspace.branch,
    pushGrantId: state.pushGrant?.grantId ?? null,
    sessionBaseSha: runId === null ? null : state.workspace.baseSha,
    // The checkpoint the object asks for at a stop stays OnCue's commit; a
    // publish's is the person's (record 07).
    author: publish === null ? null : state.commitAuthor,
    checkpointRef: checkpointGrant
      ? { sessionId: state.sessionId, previousSha: state.checkpointSha }
      : null,
    // Only a publish records a pending merge; a durability checkpoint keeps it pending.
    extraParents:
      publish !== null && state.pendingBaseMerge !== null ? [state.pendingBaseMerge.baseSha] : [],
  });
  return acked(
    {
      ...state,
      run: wound.run,
      checkpoint: {
        kind: "running",
        commandId: frame.command.commandId,
        checkpointId,
        reason,
        runId,
        startedAtMs: ctx.nowMs,
        publish,
        pushedBranch:
          state.pushGrant === null || checkpointGrant ? null : branchFromRef(state.pushGrant.ref),
      },
      // Single use: the grant is spent by this checkpoint whether or not the push runs.
      pushGrant: null,
    },
    frame,
    ACCEPTED,
    ...effects,
  );
}

function sameModel(a: RuntimeModel, b: RuntimeModel): boolean {
  return a.provider === b.provider && a.modelId === b.modelId;
}

/**
 * Why a model grant naming another model than the one held is refused, or
 * null (record 15). Nothing changes inside a run, so a run still working keeps
 * its model; and a harness already started takes only a model it was
 * configured for, since it reads its configuration once.
 */
function modelChangeRefusal(state: AgentState, next: RuntimeModel): AckRejection | null {
  if (state.model.kind !== "held" || sameModel(state.model.model, next)) {
    return null;
  }
  if (state.run.kind === "active" && state.run.phase !== "winding_down") {
    return "wrong_state";
  }
  if (
    state.spawnedModels !== null &&
    !state.spawnedModels.some((model) => sameModel(model, next))
  ) {
    return "unsupported";
  }
  return null;
}

/**
 * A second model or push grant is a rotation, not an error; a git grant is
 * single use; a model grant for a different runtime is refused, since a
 * session keeps its harness. A model grant naming another model changes the
 * model the next run is prompted with, where `modelChangeRefusal` allows it.
 */
function stepGrant(state: AgentState, frame: GrantFrame, ctx: StepContext): StepOutcome {
  const replayed = replayedAck(state.decided, frame.grantId);
  if (replayed !== null) {
    return outcome(state, { kind: "ack", ref: { grantId: frame.grantId }, outcome: replayed });
  }
  if (frame.kind === "model") {
    if (!isRuntimeId(frame.runtime)) {
      return acked(state, frame, rejected("unsupported"));
    }
    if (state.model.kind === "held" && state.model.runtime !== frame.runtime) {
      return acked(state, frame, rejected("wrong_state"));
    }
    const refusal = modelChangeRefusal(state, frame.model);
    if (refusal !== null) {
      return acked(state, frame, rejected(refusal));
    }
    // The first grant's list is what the harness is started with; a later
    // grant from an object that sends none keeps it.
    const catalog =
      frame.catalog !== undefined && frame.catalog.length > 0
        ? frame.catalog
        : state.model.kind === "held"
          ? state.model.catalog
          : undefined;
    // A session with no repository still hands the empty work tree to the
    // agent user before the harness starts; the image leaves it the bridge's.
    const handOver = state.workspace.kind === "pending" && frame.workspace === "none";
    const workspace: WorkspacePhase = handOver ? { kind: "handing_over" } : state.workspace;
    const held: AgentState = {
      ...state,
      workspace,
      model: {
        kind: "held",
        grantId: frame.grantId,
        runtime: frame.runtime,
        model: frame.model,
        modelSpec: frame.modelSpec,
        ...(catalog === undefined ? {} : { catalog }),
        ...(frame.connections === true ? { connections: true } : {}),
      },
    };
    const started = handOver ? outcome(held) : maybeStart(held, ctx);
    return acked(
      started.state,
      frame,
      ACCEPTED,
      {
        kind: "set_model_token",
        token: frame.token,
        brokerOrigin: frame.brokerOrigin,
        expiresAt: frame.expiresAt,
        connections: frame.connections === true,
      },
      ...started.effects,
      ...(handOver ? [{ kind: "chown_workspace", uid: AGENT_UID } as const] : []),
    );
  }
  if (frame.kind === "push") {
    if (state.workspace.kind !== "ready") {
      return acked(state, frame, rejected("wrong_state"));
    }
    return acked(
      {
        ...state,
        workspace: renamedWorkspace(state.workspace, frame),
        pushGrant: {
          grantId: frame.grantId,
          ref: frame.ref,
          purpose: frame.purpose,
          ...(frame.subject === undefined ? {} : { subject: frame.subject }),
          repository: frame.repository,
        },
      },
      frame,
      ACCEPTED,
      {
        kind: "hold_push_token",
        grantId: frame.grantId,
        token: frame.token,
        cloneUrl: frame.repository.cloneUrl,
        ref: frame.ref,
        purpose: frame.purpose,
      },
    );
  }
  if (frame.kind === "base") {
    return stepBaseGrant(state, frame);
  }
  if (frame.kind === "secret") {
    // Not acknowledged here: the ack follows the supervisor's answer, so the
    // object's "supplied" means the file is in place.
    return applySecrets(state, onSecretGrant(state.secrets, frame), null);
  }
  if (frame.kind === "upload") {
    if (!state.uploads.some((upload) => upload.artifactId === frame.artifactId)) {
      return acked(state, frame, rejected("wrong_state"));
    }
    return acked(state, frame, ACCEPTED, {
      kind: "upload",
      artifactId: frame.artifactId,
      url: frame.url,
      token: frame.token,
      maxBytes: frame.maxBytes,
    });
  }
  if (state.workspace.kind !== "pending") {
    return acked(state, frame, rejected("wrong_state"));
  }
  const setupSecrets = frame.setupSecrets ?? [];
  const restored = frame.restoredFrom === "snapshot";
  const save = frame.saveSnapshot === true;
  return acked(
    {
      ...state,
      ...(restored || save ? { environmentSnapshot: { restored, copied: false, save } } : {}),
      workspace: {
        kind: "cloning",
        grantId: frame.grantId,
        branch: frame.branch,
        taskBranch: frame.taskBranch,
        baseSha: frame.baseSha,
      },
      commitAuthor: frame.commitAuthor ?? null,
      // A merge an earlier generation's update left with conflicts (record 07).
      pendingBaseMerge: frame.pendingBaseMerge ?? null,
      ...(setupSecrets.length === 0
        ? {}
        : { setup: { kind: "secrets_pending", handedOver: false } as const }),
    },
    frame,
    ACCEPTED,
    // Written while the clone runs, so setup never waits on them for long.
    ...(setupSecrets.length === 0
      ? []
      : [{ kind: "write_setup_secrets", secrets: setupSecrets } as const]),
    { kind: "clone", grant: frame },
  );
}

/**
 * Record 07: a rename after a push reaches a running generation only with the
 * next publish grant, which names the new ref and lists the branch's former
 * names. The workspace moves to the new name only when it holds one of those,
 * so `pushExact` still compares the grant against a name this bridge was
 * told, and a checkpoint grant never moves it.
 */
function renamedWorkspace(
  workspace: Extract<WorkspacePhase, { readonly kind: "ready" }>,
  frame: Extract<GrantFrame, { readonly kind: "push" }>,
): Extract<WorkspacePhase, { readonly kind: "ready" }> {
  const renamed = frame.ref.startsWith("refs/heads/")
    ? frame.ref.slice("refs/heads/".length)
    : null;
  if (
    frame.purpose === "checkpoint" ||
    renamed === null ||
    workspace.taskBranch === null ||
    workspace.taskBranch === renamed ||
    !(frame.formerBranches ?? []).includes(workspace.taskBranch)
  ) {
    return workspace;
  }
  return { ...workspace, taskBranch: renamed };
}

function stepCloneSettled(state: AgentState, grantId: string, result: CloneOutcome): StepOutcome {
  const workspace = state.workspace;
  if (workspace.kind !== "cloning" || workspace.grantId !== grantId) {
    return outcome(state, log("clone settled for a grant the workspace is not waiting on"));
  }
  if (result.kind === "failed") {
    return outcome(
      { ...state, workspace: { kind: "failed", detail: result.detail } },
      emit(
        bootFailure(
          `clone (${result.category})`,
          result.detail,
          PERSON_FACING_CLONE_FAILURES.has(result.category),
        ),
      ),
    );
  }
  return outcome(
    {
      ...state,
      workspace: {
        kind: "ready",
        branch: workspace.branch,
        taskBranch: workspace.taskBranch,
        baseSha: workspace.baseSha,
        headSha: result.headSha,
      },
      // The clone verified HEAD against the grant's headSha, so this is the
      // remote's tip as the object knows it.
      durableHead: result.headSha,
      // Landed on a hidden-ref checkpoint: the agent's chain resumes at its
      // tip, and the next checkpoint keeps this one as a parent (record 07).
      // The branch has none of it: it is where its own clone found it, or
      // where the session began.
      ...(result.chainSha === undefined
        ? { branchHead: result.headSha }
        : {
            branchHead: result.branchSha ?? workspace.baseSha,
            chainTip: result.chainSha,
            checkpointSha: result.headSha,
          }),
      project: result.project,
      install: result.install,
    },
    log(describeDefinition(result.project)),
    { kind: "chown_workspace", uid: AGENT_UID },
  );
}

/** Whether the setup step keeps the harness from starting: while it runs, and for good once it is blocked. */
function setupHoldsStart(setup: SetupPhase | undefined): boolean {
  return setup !== undefined && setup.kind !== "not_started" && setup.kind !== "done";
}

function stepServicesStarted(
  state: AgentState,
  results: Extract<AgentInput, { kind: "services_started" }>["results"],
  ctx: StepContext,
): StepOutcome {
  if (state.setup?.kind !== "services_starting") {
    return outcome(state, log("services settled with no setup waiting on them"));
  }
  const reported = emit(draft("environment.services", null, { services: [...results] }));
  // A service that did not come up is reported; setup runs anyway and says
  // what it could not reach.
  const begun = beginSetup({ ...state, setup: { kind: "services_ready" } }, ctx);
  return { state: begun.state, effects: [reported, ...begun.effects] };
}

function appDraft(
  appRunId: string,
  appState: PayloadOf<"environment.app">["state"],
  port: number,
  fields: Partial<Omit<PayloadOf<"environment.app">, "appRunId" | "state" | "port">> = {},
): Draft<"environment.app"> {
  return draft("environment.app", null, {
    appRunId: summaryText(appRunId),
    state: appState,
    port,
    durationMs: fields.durationMs ?? null,
    exitCode: fields.exitCode ?? null,
    reason: fields.reason ?? null,
    outputTail:
      fields.outputTail === undefined || fields.outputTail === null
        ? null
        : summaryText(fields.outputTail),
  });
}

function appIsActive(app: AppPhase | undefined): boolean {
  return app !== undefined && app.kind !== "none";
}

/**
 * The app's `start`: what the agent asked for in this sandbox, else what the
 * last `app.start` read from the file, else the clone's resolution.
 */
export function appStartOf(state: AgentState): ProjectFileStart | null {
  if (state.appDeclared !== undefined) {
    return state.appDeclared;
  }
  return state.appFile !== undefined ? state.appFile.start : (state.project?.start ?? null);
}

/** The file's `preview`, the same way. */
function appPreviewOf(state: AgentState): ProjectFilePreview | null {
  return state.appFile !== undefined
    ? state.appFile.preview
    : (state.project?.preview.value ?? null);
}

/**
 * The loopback port the relay shows: `preview.port`, else `start.port`, or
 * null when the file names neither.
 */
export function previewPortOf(state: AgentState): number | null {
  // The agent named the port of the app it started; the file's `preview.port` is about the file's app.
  if (state.appDeclared !== undefined) {
    return state.appDeclared.port;
  }
  return appPreviewOf(state)?.port ?? appStartOf(state)?.port ?? null;
}

/** Only asked of a bridge whose relay listens, so the relay is always available here. */
function previewFactOf(state: AgentState): PreviewFact {
  const preview = appPreviewOf(state);
  const start = appStartOf(state);
  return {
    relay: "available",
    declared: start !== null,
    port: previewPortOf(state),
    source:
      state.appDeclared !== undefined
        ? "start"
        : preview !== null
          ? "preview"
          : start !== null
            ? "start"
            : null,
  };
}

function samePreviewFact(a: PreviewFact | undefined, b: PreviewFact): boolean {
  return (
    a !== undefined &&
    a.relay === b.relay &&
    a.declared === b.declared &&
    a.port === b.port &&
    a.source === b.source
  );
}

/**
 * `app.start`: the project file is read again from the work tree first, so a
 * `start` the agent wrote during the session counts without a new sandbox.
 */
function stepAppStart(state: AgentState, frame: CommandFrame, ctx: StepContext): StepOutcome {
  if (appIsActive(state.app)) {
    return acked(state, frame, rejected("wrong_state"));
  }
  const appRunId = `app_${ctx.newId()}`;
  return acked({ ...state, app: { kind: "reading", appRunId } }, frame, ACCEPTED, {
    kind: "read_project_file",
    appRunId,
  });
}

/** What the file says now, by what the read found; null keeps what the bridge knew. */
function appFileOf(outcome: ProjectReread): AppFile | null {
  switch (outcome.kind) {
    case "absent":
      return { start: null, preview: null };
    case "unavailable":
      return null;
    case "read": {
      const parsed = readProjectYaml(outcome.text);
      return parsed.kind === "ok"
        ? { start: parsed.file.start ?? null, preview: parsed.file.preview ?? null }
        : null;
    }
  }
}

/** The read settled: the app starts from what the file says now, or nothing starts. */
function stepProjectReread(
  state: AgentState,
  appRunId: string,
  reread: ProjectReread,
  ctx: StepContext,
): StepOutcome {
  if (state.app?.kind !== "reading" || state.app.appRunId !== appRunId) {
    return outcome(state, log("project file read settled for an app the bridge is not starting"));
  }
  const file = appFileOf(reread);
  const read: AgentState = file === null ? state : { ...state, appFile: file };
  const fact = previewFactOf(read);
  const effects: AgentEffect[] = [];
  if (reread.kind === "read" && file === null) {
    // Never the file's text or the reader's reason: the agent chose what it says.
    effects.push(log("the project file did not parse; the app uses what the bridge read before"));
  }
  if (ctx.previewRelay === true && !samePreviewFact(state.previewFact, fact)) {
    effects.push(emit(draft("environment.preview", null, { ...fact })));
  }
  const start = appStartOf(read);
  if (start === null) {
    // No app to start: `environment.preview` says so, and the panel explains.
    return outcome({ ...read, previewFact: fact, app: { kind: "none" } }, ...effects);
  }
  const timeoutS = start.ready_timeout_seconds ?? DEFAULT_READY_TIMEOUT_SECONDS;
  return outcome(
    {
      ...read,
      previewFact: fact,
      app: {
        kind: "starting",
        appRunId,
        startedAtMs: ctx.nowMs,
        deadlineMs: ctx.nowMs + timeoutS * 1000,
      },
    },
    ...effects,
    emit(appDraft(appRunId, "starting", start.port)),
    { kind: "start_app", appRunId, command: start.command },
  );
}

/** Starts `start` as a new app run: the preview's fact if it moved, the starting report, and the supervisor's start. */
function beginApp(state: AgentState, start: ProjectFileStart, ctx: StepContext): StepOutcome {
  const appRunId = `app_${ctx.newId()}`;
  const fact = previewFactOf(state);
  const effects: AgentEffect[] = [];
  if (ctx.previewRelay === true && !samePreviewFact(state.previewFact, fact)) {
    effects.push(emit(draft("environment.preview", null, { ...fact })));
  }
  const timeoutS = start.ready_timeout_seconds ?? DEFAULT_READY_TIMEOUT_SECONDS;
  return outcome(
    {
      ...state,
      ...(ctx.previewRelay === true ? { previewFact: fact } : {}),
      // The last app's ending says nothing about this one.
      appReport: undefined,
      app: {
        kind: "starting",
        appRunId,
        startedAtMs: ctx.nowMs,
        deadlineMs: ctx.nowMs + timeoutS * 1000,
      },
    },
    ...effects,
    emit(appDraft(appRunId, "starting", start.port)),
    { kind: "start_app", appRunId, command: start.command },
  );
}

/**
 * `preview_start`: the agent names the app for this sandbox and it starts the
 * way a declared one does. The same app asked for again changes nothing, so
 * the tool can be called to check on it; a different one replaces the running
 * app once that has stopped.
 */
function stepPreviewTool(
  state: AgentState,
  start: ProjectFileStart,
  ctx: StepContext,
): StepOutcome {
  if (ctx.previewRelay !== true) {
    return outcome(state, log("dropped a preview_start call: this sandbox has no preview"));
  }
  const app = state.app;
  const active = app !== undefined && app.kind !== "none";
  if (!active) {
    return beginApp({ ...state, appDeclared: start, appPending: undefined }, start, ctx);
  }
  if (app.kind === "reading") {
    // The read under way starts whatever `appStartOf` says once it settles.
    return outcome({ ...state, appDeclared: start, appPending: undefined });
  }
  if (app.kind === "stopping") {
    return outcome({ ...state, appPending: start });
  }
  if (sameStart(appStartOf(state), start)) {
    return outcome(state);
  }
  return outcome(
    {
      ...state,
      appPending: start,
      app: { kind: "stopping", appRunId: app.appRunId, startedAtMs: app.startedAtMs },
    },
    { kind: "stop_app", appRunId: app.appRunId },
  );
}

/**
 * Where the app `preview_start` asked for stands, for the tool's answer. An
 * app waiting on another's exit, or one the reducer has not begun yet, is
 * starting.
 */
export function previewToolStatus(
  state: AgentState,
  start: ProjectFileStart,
  previewRelay: boolean,
): PreviewToolStatus {
  if (!previewRelay) {
    return { kind: "no_preview" };
  }
  if (sameStart(state.appPending, start)) {
    return { kind: "starting" };
  }
  // The app in force, wherever it was named: the project file may already run the very one asked for.
  if (!sameStart(appStartOf(state), start)) {
    return { kind: "starting" };
  }
  const app = state.app;
  if (app !== undefined && app.kind !== "none") {
    return app.kind === "ready" ? { kind: "ready", port: start.port } : { kind: "starting" };
  }
  const report = state.appReport;
  if (report === undefined) {
    return { kind: "starting" };
  }
  switch (report.state) {
    case "ready":
      return { kind: "ready", port: start.port };
    case "failed":
      return {
        kind: "failed",
        reason: report.reason ?? "could_not_start",
        exitCode: report.exitCode,
        outputTail: report.outputTail,
      };
    case "exited":
      return { kind: "exited", exitCode: report.exitCode, outputTail: report.outputTail };
    case "stopped":
      return { kind: "stopped" };
  }
}

function stepAppStop(state: AgentState, frame: CommandFrame): StepOutcome {
  const app = state.app;
  if (
    app === undefined ||
    app.kind === "none" ||
    app.kind === "stopping" ||
    app.kind === "reading"
  ) {
    return acked(state, frame, rejected("wrong_state"));
  }
  return acked(
    {
      ...state,
      app: { kind: "stopping", appRunId: app.appRunId, startedAtMs: app.startedAtMs },
    },
    frame,
    ACCEPTED,
    { kind: "stop_app", appRunId: app.appRunId },
  );
}

function stepAppStarted(
  state: AgentState,
  appRunId: string,
  ok: boolean,
  detail: string,
  ctx: StepContext,
): StepOutcome {
  const app = state.app;
  const start = appStartOf(state);
  if (
    app?.kind !== "starting" ||
    app.appRunId !== appRunId ||
    start === undefined ||
    start === null
  ) {
    return outcome(state, log("app start settled for an app the bridge is not starting"));
  }
  if (!ok) {
    return outcome(
      {
        ...state,
        app: { kind: "none" },
        appReport: {
          appRunId,
          state: "failed",
          reason: "could_not_start",
          exitCode: null,
          outputTail: detail,
        },
      },
      emit(
        appDraft(appRunId, "failed", start.port, {
          reason: "could_not_start",
          durationMs: Math.max(0, ctx.nowMs - app.startedAtMs),
          outputTail: detail,
        }),
      ),
    );
  }
  return outcome(state, {
    kind: "probe_app",
    appRunId,
    port: start.port,
    path: start.ready_path ?? null,
    afterMs: 0,
  });
}

function stepAppProbe(
  state: AgentState,
  appRunId: string,
  ready: boolean,
  ctx: StepContext,
): StepOutcome {
  const app = state.app;
  const start = appStartOf(state);
  if (
    app?.kind !== "starting" ||
    app.appRunId !== appRunId ||
    start === undefined ||
    start === null
  ) {
    return outcome(state);
  }
  const durationMs = Math.max(0, ctx.nowMs - app.startedAtMs);
  if (ready) {
    return outcome(
      {
        ...state,
        app: { kind: "ready", appRunId, startedAtMs: app.startedAtMs },
        appReport: { appRunId, state: "ready", reason: null, exitCode: null, outputTail: null },
      },
      emit(appDraft(appRunId, "ready", start.port, { durationMs })),
    );
  }
  if (ctx.nowMs >= app.deadlineMs) {
    // It never answered: reported, and stopped so it does not hold the port.
    return outcome(
      {
        ...state,
        app: { kind: "stopping", appRunId, startedAtMs: app.startedAtMs },
        appReport: {
          appRunId,
          state: "failed",
          reason: "timed_out",
          exitCode: null,
          outputTail: null,
        },
      },
      emit(appDraft(appRunId, "failed", start.port, { reason: "timed_out", durationMs })),
      { kind: "stop_app", appRunId },
    );
  }
  return outcome(state, {
    kind: "probe_app",
    appRunId,
    port: start.port,
    path: start.ready_path ?? null,
    afterMs: APP_PROBE_INTERVAL_MS,
  });
}

function stepAppExited(
  state: AgentState,
  appRunId: string,
  code: number | null,
  tail: string,
  ctx: StepContext,
): StepOutcome {
  const app = state.app;
  if (app === undefined || app.kind === "none" || app.appRunId !== appRunId) {
    return outcome(state);
  }
  // A read has no process to exit; only a started app can.
  if (app.kind === "reading") {
    return outcome(state);
  }
  const port = appStartOf(state)?.port ?? 0;
  const durationMs = Math.max(0, ctx.nowMs - app.startedAtMs);
  const exitCode = code === null ? null : Math.max(0, code);
  const report = (
    appState: AppReport["state"],
    reason: AppReport["reason"],
    outputTail: string | null,
  ): AppReport => ({ appRunId, state: appState, reason, exitCode, outputTail });
  const ended = (appReport: AppReport): AgentState => ({
    ...state,
    app: { kind: "none" },
    appReport,
  });
  let settled: StepOutcome;
  switch (app.kind) {
    case "starting":
      settled = outcome(
        ended(report("failed", "exited_early", tail)),
        emit(
          appDraft(appRunId, "failed", port, {
            reason: "exited_early",
            durationMs,
            exitCode,
            outputTail: tail,
          }),
        ),
      );
      break;
    case "ready":
      settled = outcome(
        ended(report("exited", null, tail)),
        emit(appDraft(appRunId, "exited", port, { durationMs, exitCode, outputTail: tail })),
      );
      break;
    case "stopping":
      settled = outcome(
        // An app stopped because it never answered keeps that as what happened to it.
        ended(
          state.appReport?.appRunId === appRunId && state.appReport.state === "failed"
            ? state.appReport
            : report("stopped", null, null),
        ),
        emit(appDraft(appRunId, "stopped", port, { durationMs, exitCode })),
      );
      break;
  }
  // A `preview_start` that was waiting on this app's exit takes its place now.
  const pending = settled.state.appPending;
  if (pending === undefined) {
    return settled;
  }
  const next = beginApp(
    { ...settled.state, appDeclared: pending, appPending: undefined },
    pending,
    ctx,
  );
  return outcome(next.state, ...settled.effects, ...next.effects);
}

/** The supervisor holds the setup-only secrets: setup may run once the tree is handed over. */
function stepSetupSecretsWritten(
  state: AgentState,
  failedNames: readonly string[],
  ctx: StepContext,
): StepOutcome {
  const setup = state.setup;
  if (setup?.kind !== "secrets_pending") {
    return outcome(state, log("setup secrets settled with no setup waiting on them"));
  }
  const failed =
    failedNames.length === 0
      ? []
      : [
          log(
            `setup runs without ${failedNames.length} setup-only secret(s) the supervisor refused`,
          ),
        ];
  const held: AgentState = { ...state, setup: { kind: "secrets_held" } };
  if (!setup.handedOver) {
    return outcome(held, ...failed);
  }
  const begun = beginSetup(held, ctx);
  return { state: begun.state, effects: [...failed, ...begun.effects] };
}

function setupDraft(
  phase: "started" | "finished",
  command: string,
  source: "repository_file" | "detected",
  result: SetupResult | null,
  overrides: {
    readonly outcome?: "secret_left" | "processes_left" | "unchecked";
    readonly secretPaths?: readonly string[];
  } = {},
): Draft<"environment.setup"> {
  return draft("environment.setup", null, {
    phase,
    source,
    command: summaryText(clipCommand(command)),
    outcome: overrides.outcome ?? result?.outcome ?? null,
    exitCode: result?.exitCode ?? null,
    durationMs: result?.durationMs ?? null,
    secretPaths: (overrides.secretPaths ?? []).map((path) => summaryText(path)),
    outputTail:
      result?.tail === null || result?.tail === undefined ? null : summaryText(result.tail),
  });
}

/**
 * After the hand-over: the setup step when the repository has one, else the
 * harness. A start, a stop, or a second hand-over during setup changes nothing.
 */
function beginSetup(state: AgentState, ctx: StepContext): StepOutcome {
  if (state.setup?.kind === "secrets_pending") {
    // The tree is ready; setup waits only for the supervisor to hold its secrets.
    return outcome({ ...state, setup: { kind: "secrets_pending", handedOver: true } });
  }
  const fresh =
    state.setup === undefined ||
    state.setup.kind === "not_started" ||
    state.setup.kind === "secrets_held";
  const services = state.project?.services ?? [];
  if (fresh && services.length > 0 && !state.stopping) {
    // The services come up first, so setup can migrate and seed them.
    return outcome(
      { ...state, setup: { kind: "services_starting" } },
      { kind: "start_services", names: services },
    );
  }
  const setup = state.project?.setup;
  if (
    setup === undefined ||
    setup.value === null ||
    setup.source === "platform_default" ||
    state.stopping ||
    !(fresh || state.setup?.kind === "services_ready")
  ) {
    return maybeStart({ ...state, setup: { kind: "done" } }, ctx);
  }
  const checkRunId = `setup_${ctx.newId()}`;
  return outcome(
    {
      ...state,
      setup: { kind: "running", checkRunId, command: setup.value, source: setup.source },
    },
    emit(setupDraft("started", setup.value, setup.source, null)),
    { kind: "run_setup", checkRunId, command: setup.value },
  );
}

function stepSetupSettled(
  state: AgentState,
  checkRunId: string,
  ran: SetupRunOutcome,
): StepOutcome {
  const setup = state.setup;
  if (setup?.kind !== "running" || setup.checkRunId !== checkRunId) {
    return outcome(state, log("setup settled for a run the bridge is not waiting on"));
  }
  const result: SetupResult =
    ran.kind === "could_not_run"
      ? { outcome: "could_not_run", exitCode: null, durationMs: null, tail: ran.detail }
      : {
          outcome: ran.timedOut ? "timed_out" : ran.exitCode === 0 ? "succeeded" : "failed",
          exitCode: ran.exitCode,
          durationMs: ran.durationMs,
          tail: ran.exitCode === 0 && !ran.timedOut ? null : ran.tail,
        };
  // Whatever setup started ends before anything else happens, so nothing it
  // left running carries a setup-only value into the agent's time.
  return outcome(
    {
      ...state,
      setup: { kind: "quiescing", command: setup.command, source: setup.source, result },
    },
    { kind: "quiesce_agent" },
  );
}

function stepQuiesceSettled(state: AgentState, remaining: number | null): StepOutcome {
  const setup = state.setup;
  if (setup?.kind !== "quiescing") {
    return outcome(state, log("quiesce settled with no setup waiting on it"));
  }
  if (remaining !== 0) {
    // Fail closed: a process setup started may still hold a setup-only value
    // in its environment, and the agent would share a user with it.
    return blockSetup(
      state,
      setup,
      "processes_left",
      [],
      "Setup left processes running that OnCue could not end, so it did not start the agent beside them. Make the setup command finish everything it starts.",
    );
  }
  return outcome({ ...state, setup: { ...setup, kind: "scanning" } }, { kind: "scan_after_setup" });
}

function stepSetupScanSettled(
  state: AgentState,
  scanned: ScanOutcome | null,
  ctx: StepContext,
): StepOutcome {
  const setup = state.setup;
  if (setup?.kind !== "scanning") {
    return outcome(state, log("setup scan settled with no setup waiting on it"));
  }
  if (scanned === null || scanned.kind === "failed") {
    return blockSetup(
      state,
      setup,
      "unchecked",
      [],
      "OnCue could not check what setup left for the secrets it was given, so it did not start the agent.",
    );
  }
  if (scanned.kind === "found") {
    return blockSetup(
      state,
      setup,
      "secret_left",
      scanned.paths,
      setupSecretExplanation(scanned.paths),
    );
  }
  const finished = setupDraft("finished", setup.command, setup.source, setup.result);
  // Only a setup that succeeded leaves a tree worth saving for the next session.
  if (state.environmentSnapshot?.save === true && setup.result.outcome === "succeeded") {
    return outcome(
      { ...state, setup: { kind: "saving" } },
      emit(finished),
      emit(draft("environment.snapshot_ready", null, {})),
      { kind: "snapshot_wait", afterMs: SNAPSHOT_WAIT_MS },
    );
  }
  const started = maybeStart(
    { ...state, setup: { kind: "done", failed: setup.result.outcome !== "succeeded" } },
    ctx,
  );
  return { state: started.state, effects: [emit(finished), ...started.effects] };
}

/**
 * After the clone is handed to the agent: a restored tree's ignored files are
 * copied onto it first, so setup finds the dependencies already in place.
 */
function copyRestoredOrSetUp(state: AgentState, ctx: StepContext): StepOutcome {
  const snapshot = state.environmentSnapshot;
  if (snapshot?.restored === true && !snapshot.copied) {
    return outcome(state, { kind: "restore_copy", checkRunId: `restore_${ctx.newId()}` });
  }
  return beginSetup(state, ctx);
}

function stepRestoreCopied(
  state: AgentState,
  ok: boolean,
  durationMs: number,
  ctx: StepContext,
): StepOutcome {
  const snapshot = state.environmentSnapshot;
  if (snapshot === undefined || !snapshot.restored || snapshot.copied) {
    return outcome(state, log("a restore copy settled with none waiting on it"));
  }
  // A failed copy leaves the fresh clone, which is correct on its own; setup
  // then installs as it would without a snapshot.
  const reported = emit(
    draft("environment.restore", null, {
      outcome: ok ? "copied" : "copy_failed",
      durationMs: Math.max(0, Math.round(durationMs)),
    }),
  );
  const begun = beginSetup({ ...state, environmentSnapshot: { ...snapshot, copied: true } }, ctx);
  return { state: begun.state, effects: [reported, ...begun.effects] };
}

/** The control plane saved the tree or will not, or the wait ran out: the agent may start. */
function stepSnapshotSettled(
  state: AgentState,
  snapshot: "saved" | "not_saved",
  ctx: StepContext,
  why: string | null,
): StepOutcome {
  if (state.setup?.kind !== "saving") {
    return outcome(state);
  }
  // Only a setup that succeeded is saved, so this one did.
  const started = maybeStart({ ...state, setup: { kind: "done", failed: false } }, ctx);
  return {
    state: started.state,
    effects: [
      log(`environment snapshot ${snapshot}${why === null ? "" : `: ${why}`}`),
      ...started.effects,
    ],
  };
}

/** The harness never starts on this sandbox; the person is told why and how to fix it. */
function blockSetup(
  state: AgentState,
  setup: Extract<SetupPhase, { readonly kind: "quiescing" | "scanning" }>,
  blocked: "secret_left" | "processes_left" | "unchecked",
  paths: readonly string[],
  message: string,
): StepOutcome {
  return outcome(
    { ...state, setup: { kind: "blocked" }, workspace: { kind: "failed", detail: message } },
    emit(
      setupDraft("finished", setup.command, setup.source, setup.result, {
        outcome: blocked,
        secretPaths: paths,
      }),
    ),
    emit(bootFailure("setup", message, true)),
  );
}

/** A checkpoint that is also the user's push, reported as `git.*` events too. */
export interface PublishInFlight {
  readonly pushId: string;
  readonly message: string;
  readonly verification: VerificationAtCommit;
  readonly parentSha: string;
  readonly branch: string;
  readonly policyVersion: number;
  /** Who the publish's own commit names as its author: the session owner, else OnCue. */
  readonly authorName: string;
}

/** The commit's author with no session author, as `git.ts`'s `CHECKPOINT_AUTHOR` writes it. */
const COMMIT_AUTHOR_NAME = "OnCue";

const PUSH_FAILURE_CATEGORY: Readonly<
  Record<PushNotDone, PayloadOf<"git.push.failed">["category"]>
> = {
  workflow_file_rejected: "workflow_file_rejected",
  ref_mismatch: "wrong_ref",
  rejected: "non_fast_forward",
  authentication_failed: "authentication",
  network: "network",
  no_grant: "unknown",
  grant_spent: "unknown",
  unknown: "unknown",
  secret_in_changes: "secret_in_changes",
  secret_scan_failed: "secret_in_changes",
};

const PUSH_FAILURE_MESSAGE: Readonly<Record<PushNotDone, string>> = {
  workflow_file_rejected:
    "GitHub blocked the push because it changes a file under .github/workflows, which OnCue has no permission to change.",
  ref_mismatch: "The bridge refused to push to anything but the session branch.",
  rejected: "GitHub rejected the push.",
  authentication_failed: "GitHub refused the push's credential.",
  network: "The push could not reach GitHub.",
  no_grant: "The push had no credential to use.",
  grant_spent: "The push's credential had already been used.",
  unknown: "The push failed.",
  secret_in_changes:
    "OnCue published nothing because the changes contain a development secret supplied to this session.",
  secret_scan_failed:
    "OnCue published nothing because the changes could not be checked for the development secrets supplied to this session.",
};

/** How many files a withheld checkpoint's message names before it counts the rest. */
const MAX_NAMED_SECRET_PATHS = 5;

/** A push failure's words. A withheld one names the files, which is what the user has to go and fix. */
function pushFailureMessage(result: Extract<CheckpointOutcome, { push: PushNotDone }>): string {
  const base = PUSH_FAILURE_MESSAGE[result.push];
  const paths = result.kind === "committed_only" ? (result.secretPaths ?? []) : [];
  if (paths.length === 0) {
    return base;
  }
  // A few names, counted, rather than every path cut mid-name at the schema's limit.
  const shown = paths.slice(0, MAX_NAMED_SECRET_PATHS).join(", ");
  const more = paths.length - MAX_NAMED_SECRET_PATHS;
  const named = more > 0 ? `${shown}, and ${more} more` : shown;
  return `${base} Found in: ${named}. Remove the value from the files, and the work stays in the sandbox until then.`;
}

/** What a publish reports beside the checkpoint's own events (record 07). An unchanged tree reports nothing. */
function publishDrafts(
  phase: Extract<CheckpointPhase, { kind: "running" }>,
  result: CheckpointOutcome,
  commit: DiffReport | null,
  ctx: StepContext,
  branch: string,
): readonly AgentEffect[] {
  const publish = phase.publish;
  if (phase.runId === null) {
    return [];
  }
  if (publish === null) {
    // No push was asked for, except that work withheld because it holds a
    // secret is reported on the run whoever asked for the checkpoint.
    if (result.kind !== "committed_only" || !withheldForSecret(result.push)) {
      return [];
    }
    return [
      emit(
        draft("git.push.failed", phase.runId, {
          pushId: ctx.newId(),
          branch,
          headSha: result.headSha,
          category: PUSH_FAILURE_CATEGORY[result.push],
          message: summaryText(pushFailureMessage(result)),
          retryable: false,
        } as PayloadOf<"git.push.failed">),
      ),
    ];
  }
  if (result.kind === "pushed") {
    // A head that is the agent's own last commit made no commit of its own:
    // the chain was pushed as it stood, and each commit was reported when
    // the agent made it.
    const finalCommit =
      result.headSha === publish.parentSha
        ? []
        : [
            emit(
              draft("git.committed", phase.runId, {
                commitSha: result.headSha,
                parentSha: publish.parentSha,
                branch: publish.branch,
                message: summaryText(publish.message),
                // The user's push policy asked for this commit, and asking for
                // the push is consent to commit what it carries (record 07).
                // The agent's own commits are its `git_commit` calls.
                authorType: "user",
                authorName: publish.authorName,
                committedAt: ctx.nowIso,
                files: commit === null ? [] : commit.files,
                additions: commit === null ? 0 : commit.additions,
                deletions: commit === null ? 0 : commit.deletions,
                verificationState: publish.verification,
                policy: {
                  policyVersion: publish.policyVersion,
                  rule: "auto_push",
                  approvalId: null,
                },
              } as PayloadOf<"git.committed">),
            ),
          ];
    return [
      ...finalCommit,
      emit(
        draft("git.push.completed", phase.runId, {
          pushId: publish.pushId,
          branch: publish.branch,
          headSha: result.headSha,
          remoteSha: result.headSha,
        } as PayloadOf<"git.push.completed">),
      ),
    ];
  }
  if (result.kind === "bundled" || result.kind === "committed_only") {
    return [
      emit(
        draft("git.push.failed", phase.runId, {
          pushId: publish.pushId,
          branch: publish.branch,
          headSha: result.headSha,
          category: PUSH_FAILURE_CATEGORY[result.push],
          message: summaryText(pushFailureMessage(result)),
          retryable: result.push === "network",
        } as PayloadOf<"git.push.failed">),
      ),
    ];
  }
  return [];
}

function stepCheckpointSettled(
  state: AgentState,
  checkpointId: string,
  result: CheckpointOutcome,
  diff: DiffReport | null,
  commit: DiffReport | null,
  ctx: StepContext,
): StepOutcome {
  const phase = state.checkpoint;
  if (phase.kind !== "running" || phase.checkpointId !== checkpointId) {
    return outcome(state, log("checkpoint settled for a checkpoint that is not running"));
  }
  // Before the checkpointed events: the object stops the sandbox on those.
  const reported =
    phase.runId === null || diff === null
      ? { state, effects: [] }
      : emitSessionDiffIfNew(state, phase.runId, diff, ctx);
  const settled = settleCheckpointResult(reported.state, phase, result, ctx);
  // Before the checkpoint's own report: the object revokes the push token on
  // `repository.checkpointed`, and by then it must have heard how the push went.
  return outcome(
    settled.state,
    ...reported.effects,
    ...publishDrafts(
      phase,
      result,
      commit,
      ctx,
      state.workspace.kind === "ready"
        ? (state.workspace.taskBranch ?? state.workspace.branch)
        : "",
    ),
    ...settled.effects,
  );
}

function settleCheckpointResult(
  state: AgentState,
  phase: Extract<CheckpointPhase, { kind: "running" }>,
  result: CheckpointOutcome,
  ctx: StepContext,
): StepOutcome {
  const checkpointId = phase.checkpointId;
  const idle: AgentState = { ...state, checkpoint: { kind: "idle" } };
  switch (result.kind) {
    case "failed":
      // Said durably, so the object ends a stop's wait now rather than waiting
      // out its deadline. It also settles a waiting publish.
      return outcome(
        idle,
        log(`checkpoint ${checkpointId} failed: ${result.detail}`),
        emit(
          draft("sandbox.checkpoint_failed", null, {
            checkpointId,
            reason: CHECKPOINT_REASONS[phase.reason].sandbox,
            failure: result.detail,
            durationMs: Math.max(0, ctx.nowMs - phase.startedAtMs),
          }),
        ),
        ...closeLinkIfDone(idle),
      );
    case "pushed": {
      // A workspace with no task branch adopts the one the push grant named.
      const workspace =
        state.workspace.kind === "ready" &&
        state.workspace.taskBranch === null &&
        phase.pushedBranch !== null
          ? { ...state.workspace, taskBranch: phase.pushedBranch }
          : state.workspace;
      const resolved = phase.publish === null ? [] : mergeResolved(state, result.headSha);
      const pushedBranch = workspace.kind === "ready" ? workspace.taskBranch : phase.pushedBranch;
      const next: AgentState = {
        ...idle,
        workspace,
        durableHead: result.headSha,
        branchHead: result.headSha,
        chainTip: null,
        unpublishedSubject: null,
        ...(resolved.length === 0 ? {} : { pendingBaseMerge: null }),
        // Only a push someone asked for: a checkpoint's own push is not news to the agent.
        ...(phase.publish === null || pushedBranch === null
          ? {}
          : { pushNote: pushNoteOf(pushedBranch, result.headSha) }),
      };
      return outcome(
        next,
        ...resolved,
        ...checkpointedDrafts(phase, "branch_push", result.headSha, null, ctx.nowMs, {
          pushed: true,
        }),
        ...closeLinkIfDone(next),
      );
    }
    case "unchanged": {
      // Nothing was sent, so the report says where the head already is. Held
      // by the hidden ref alone, it is that checkpoint again, never a push.
      const hiddenOnly =
        result.headSha === state.checkpointSha && result.headSha !== state.branchHead;
      return outcome(
        idle,
        ...(hiddenOnly
          ? checkpointedDrafts(phase, "checkpoint_ref", result.headSha, null, ctx.nowMs, {
              chainSha: state.chainTip ?? result.headSha,
              ref: checkpointRefFor(state.sessionId),
            })
          : checkpointedDrafts(phase, "branch_push", result.headSha, null, ctx.nowMs, {
              pushed: false,
            })),
        ...closeLinkIfDone(idle),
      );
    }
    case "checkpoint_saved": {
      // The hidden ref holds the work; the chain the next commit or publish
      // builds on is still the agent's, never the checkpoint commit.
      const next: AgentState = {
        ...idle,
        durableHead: result.headSha,
        chainTip: result.chainSha,
        checkpointSha: result.headSha,
      };
      return outcome(
        next,
        ...checkpointedDrafts(phase, "checkpoint_ref", result.headSha, null, ctx.nowMs, {
          chainSha: result.chainSha,
          ref: result.ref,
        }),
        ...closeLinkIfDone(next),
      );
    }
    case "committed_only":
      return outcome(
        idle,
        ...checkpointedDrafts(phase, "local_commit", result.headSha, null, ctx.nowMs),
        ...closeLinkIfDone(idle),
      );
    case "bundled": {
      if (phase.runId === null) {
        return outcome(
          idle,
          log(
            "checkpoint bundled with no run to charge the artifact to; reported as a local commit",
          ),
          ...checkpointedDrafts(phase, "local_commit", result.headSha, null, ctx.nowMs),
          ...closeLinkIfDone(idle),
        );
      }
      const artifactId = ctx.newId();
      return outcome(
        {
          ...state,
          checkpoint: {
            kind: "uploading",
            checkpointId,
            reason: phase.reason,
            runId: phase.runId,
            startedAtMs: phase.startedAtMs,
            headSha: result.headSha,
            artifactId,
            byteSize: result.byteSize,
          },
          uploads: [...state.uploads, { artifactId, purpose: "checkpoint" as const }].slice(
            -UPLOADS_LIMIT,
          ),
        },
        emit(
          draft("artifact.uploading", phase.runId, {
            artifactId,
            kind: "patch",
            contentType: CHECKPOINT_PATCH_CONTENT_TYPE,
            declaredBytes: result.byteSize,
            producer: "checkpoint",
          }),
        ),
        { kind: "stage_upload", artifactId, source: { kind: "checkpoint", checkpointId } },
      );
    }
  }
}

/** A bundle's PUT decides `patch_bundle` or `local_commit`; any other artifact's settle is forgotten. */
function stepUploadSettled(
  state: AgentState,
  artifactId: string,
  ok: boolean,
  ctx: StepContext,
): StepOutcome {
  if (!state.uploads.some((upload) => upload.artifactId === artifactId)) {
    return outcome(state, log("upload settled for an artifact this generation never declared"));
  }
  const uploads = withoutUpload(state.uploads, artifactId);
  // A tree listing that never landed is forgotten, so the next diff with the
  // same tree declares it again rather than naming an artifact nobody stored.
  const settled = state.uploads.find((upload) => upload.artifactId === artifactId);
  const lastTree = !ok && settled?.purpose === "tree" ? null : state.lastTree;
  const after: AgentState = { ...state, uploads, lastTree };
  const phase = state.checkpoint;
  if (phase.kind !== "uploading" || phase.artifactId !== artifactId) {
    const run = state.run;
    if (
      run.kind === "active" &&
      run.verification !== null &&
      awaitedArtifact(run.verification) === artifactId
    ) {
      return stepVerification(after, run.runId, { kind: "upload_settled", artifactId, ok }, ctx);
    }
    return outcome(after);
  }
  const idle: AgentState = { ...after, checkpoint: { kind: "idle" } };
  const drafts = ok
    ? checkpointedDrafts(
        phase,
        "patch_bundle",
        phase.headSha,
        {
          artifactId,
          kind: "patch",
          contentType: CHECKPOINT_PATCH_CONTENT_TYPE,
          byteSize: phase.byteSize,
          label: CHECKPOINT_PATCH_LABEL,
        },
        ctx.nowMs,
      )
    : checkpointedDrafts(phase, "local_commit", phase.headSha, null, ctx.nowMs);
  return outcome(idle, ...drafts, ...closeLinkIfDone(idle));
}

/**
 * Declares a picture from the agent's browser as a `screenshot` artifact of
 * the active run. Outside a run, or with no room, nothing is declared and the
 * interpreter drops the bytes; the tool tells the model it was not saved.
 */
function stepScreenshotTaken(state: AgentState, artifactId: string, byteSize: number): StepOutcome {
  if (state.run.kind !== "active") {
    return outcome(state, log("dropped a screenshot: no run is active"));
  }
  if (byteSize <= 0 || byteSize > MAX_ARTIFACT_BYTES) {
    return outcome(state, log(`dropped a screenshot of ${byteSize} bytes`));
  }
  if (state.uploads.length >= UPLOADS_LIMIT) {
    return outcome(state, log(`dropped a screenshot: ${UPLOADS_LIMIT} uploads pending`));
  }
  return outcome(
    { ...state, uploads: [...state.uploads, { artifactId, purpose: "screenshot" }] },
    emit(
      draft("artifact.uploading", state.run.runId, {
        artifactId,
        kind: "screenshot",
        contentType: SCREENSHOT_CONTENT_TYPE,
        declaredBytes: byteSize,
        producer: "screenshot",
      }),
    ),
    { kind: "stage_upload", artifactId, source: { kind: "screenshot" } },
    { kind: "upload_deadline", artifactId, afterMs: LOG_GRANT_WAIT_MS },
  );
}

/** Declares a cut tool output as an artifact; the bytes go to the interpreter, the state keeps the id. */
function stageToolOverflow(
  state: AgentState,
  run: ActiveRun,
  overflow: ToolOverflow,
  ctx: StepContext,
): { readonly state: AgentState; readonly effects: readonly AgentEffect[] } {
  const declaredBytes = new TextEncoder().encode(overflow.text).byteLength;
  if (declaredBytes > MAX_ARTIFACT_BYTES) {
    return {
      state,
      effects: [
        log(`tool ${overflow.toolCallId} output exceeds the artifact ceiling; kept inline only`),
      ],
    };
  }
  if (state.uploads.length >= UPLOADS_LIMIT) {
    return {
      state,
      effects: [
        log(`tool ${overflow.toolCallId} output not offered: ${UPLOADS_LIMIT} uploads pending`),
      ],
    };
  }
  const artifactId = ctx.newId();
  return {
    state: { ...state, uploads: [...state.uploads, { artifactId, purpose: "tool_output" }] },
    effects: [
      emit(
        draft("artifact.uploading", run.runId, {
          artifactId,
          kind: "tool_output",
          contentType: TOOL_OUTPUT_CONTENT_TYPE,
          declaredBytes,
          producer: "tool",
        }),
      ),
      { kind: "stage_upload", artifactId, source: { kind: "text", text: overflow.text } },
    ],
  };
}

function stepRuntimeStarted(
  state: AgentState,
  result: StartOutcome,
  ctx: StepContext,
): StepOutcome {
  if (state.runtime.kind !== "starting") {
    return outcome(state, log("runtime start settled while the runtime was not starting"));
  }
  if (result.kind === "failed") {
    const exited: AgentState = { ...state, runtime: { kind: "exited", code: null } };
    return outcome(exited, emit(bootFailure("start", result.detail)), ...closeLinkIfDone(exited));
  }
  return outcome(
    {
      ...state,
      runtime: { kind: "probing", attempts: 0, startedAtMs: ctx.nowMs, port: result.port },
    },
    { kind: "probe_health", port: result.port, afterMs: 0 },
  );
}

function stepHealth(state: AgentState, result: HealthOutcome): StepOutcome {
  const runtime = state.runtime;
  if (runtime.kind !== "probing") {
    return outcome(state);
  }
  if (result.kind === "healthy") {
    return outcome(
      {
        ...state,
        runtime: {
          kind: "listening",
          version: result.version,
          port: runtime.port,
          startedAtMs: runtime.startedAtMs,
        },
      },
      log(
        `${runtimeOf(state).id} ${result.version} answered health after ${runtime.attempts + 1} probes; listening`,
      ),
      { kind: "subscribe_events", port: runtime.port },
    );
  }
  const attempts = runtime.attempts + 1;
  // The first probe and then one in forty: enough to see what the runtime
  // answered while it boots, without a line every quarter second.
  const probeLog =
    attempts === 1 || attempts % 40 === 0
      ? [log(`${runtimeOf(state).id} health probe ${attempts}: ${result.detail}`)]
      : [];
  if (attempts >= HEALTH_POLL_ATTEMPTS) {
    return outcome(
      { ...state, runtime: { kind: "exited", code: null } },
      { kind: "signal_runtime", signal: "SIGKILL" },
      emit(bootFailure("health", `no healthy answer after ${attempts} probes`)),
    );
  }
  return outcome({ ...state, runtime: { ...runtime, attempts } }, ...probeLog, {
    kind: "probe_health",
    port: runtime.port,
    afterMs: HEALTH_POLL_INTERVAL_MS,
  });
}

function stepPromptSettled(
  state: AgentState,
  runId: string,
  result: PromptOutcome,
  turnBase: TurnBase | null,
  ctx: StepContext,
): StepOutcome {
  const run = state.run;
  if (run.kind !== "active" || run.runId !== runId) {
    return outcome(state, log("prompt settled for a run that is not active"));
  }
  if (run.phase === "running" || run.phase === "diffing" || run.phase === "verifying") {
    // A steer's prompt_async answered. Nothing changes: the run is already under way.
    return result.kind === "held"
      ? outcome(state)
      : outcome(state, log(`follow-up prompt refused: ${result.detail}`));
  }
  if (result.kind === "refused") {
    if (run.phase === "winding_down") {
      return releasePending(finishRun(state, run), ctx);
    }
    return outcome(
      finishRun(state, run),
      emit(runFailedDraft(run, state.workspace, ctx.nowMs, "runtime_error", result.detail)),
    );
  }
  if (run.phase === "winding_down") {
    // The prompt landed after a cancel began, so the runtime is now working on
    // it: abort again, against the conversation that just started.
    return outcome(
      { ...state, run: { ...run, conversation: result.conversation } },
      { kind: "abort", runId: run.runId, conversation: result.conversation },
    );
  }
  const effects: AgentEffect[] = [emit(runStartedDraft(run.runId, state.workspace))];
  if (state.workspace.kind === "ready") {
    effects.push(
      emit(
        turnBase === null || turnBase.status === null
          ? unmeasuredStatusDraft(run.runId, state.workspace)
          : repositoryStatusDraft(run.runId, turnBase.status),
      ),
    );
  }
  return outcome(
    {
      ...state,
      run: {
        ...run,
        phase: "running",
        conversation: result.conversation,
        turnBaseSha: turnBase?.sha ?? null,
      },
    },
    ...effects,
  );
}

function pauseForModelFailure(
  state: AgentState,
  run: ActiveRun,
  failure: RelayFailure,
): StepOutcome {
  const effects: AgentEffect[] = [emit(runPausedDraft(run.runId, failure))];
  if (run.conversation !== null) {
    effects.push({ kind: "abort", runId: run.runId, conversation: run.conversation });
  }
  return outcome(
    {
      ...state,
      run: { kind: "active", ...run, phase: "winding_down", windDown: "paused_model_failure" },
    },
    ...effects,
  );
}

function stepModelFailure(state: AgentState, failure: RelayFailure): StepOutcome {
  const run = state.run;
  if (run.kind !== "active" || run.phase !== "running") {
    return outcome(state, log(`model failure with no running run: ${failure.category}`));
  }
  if (!PAUSING_CATEGORIES.has(failure.category)) {
    return outcome(state, log(`model failure the runtime retries itself: ${failure.category}`));
  }
  return pauseForModelFailure(state, run, failure);
}

/**
 * The run lifecycle, driven by the normalizer's signal. Tool parts still settle
 * while winding down so the timeline closes them. Once the runtime is idle, the
 * diffs and verification own the run's ending.
 */
function stepRuntimeEvent(
  state: AgentState,
  event: RuntimeEvent,
  ctx: StepContext,
  heldCallSeen = false,
): StepOutcome {
  if (state.runtime.kind === "listening" && event.kind === "server_connected") {
    const { version, port, startedAtMs } = state.runtime;
    const ready: AgentState = { ...state, runtime: { kind: "ready", version, port } };
    // Only a bridge whose relay listens says anything about a preview; the
    // browser reads every other bridge's silence from its capabilities.
    const fact = ctx.previewRelay === true ? previewFactOf(ready) : null;
    return outcome(
      fact === null ? ready : { ...ready, previewFact: fact },
      log(`${runtimeOf(state).id} event stream connected; runtime ready`),
      emit(
        draft("runtime.ready", null, {
          runtimeName: runtimeOf(state).id,
          runtimeVersion: version.slice(0, 256),
          healthChecks: [
            { name: "global_health", passed: true },
            { name: "event_stream", passed: true },
          ],
          startupMs: Math.max(0, ctx.nowMs - startedAtMs),
        }),
      ),
      ...(fact === null ? [] : [emit(draft("environment.preview", null, { ...fact }))]),
    );
  }
  const subagentSupport = runtimeOf(state).subagents;
  if (
    event.kind === "permission_asked" &&
    subagentSupport !== null &&
    event.permission === subagentSupport.startTool
  ) {
    return stepTaskAsked(state, event, ctx, subagentSupport);
  }
  if (event.kind === "question_asked") {
    const active = state.run.kind === "active" ? state.run : null;
    return applyQuestions(
      state,
      onQuestionAsked(state.questions, event, {
        runActive: active !== null && active.phase === "running",
        newRef: ctx.newId,
        // Only the primary agent talks to the user; OpenCode denies a
        // subagent the tool, and one that asks anyway is dismissed.
        fromSubagent: conversationRoute(state, event.sessionId).kind !== "root",
      }),
      active?.runId ?? null,
    );
  }
  if (event.kind === "question_settled") {
    return applyQuestions(state, onQuestionSettled(state.questions, event.requestId), null);
  }
  if (event.kind === "permission_asked") {
    const plan = runtimeOf(state);
    const secretKey = plan.presentToolName(SECRET_TOOL_NAME);
    const route = conversationRoute(state, event.sessionId);
    if (event.permission === secretKey && route.kind !== "root") {
      // OnCue's tools are the primary agent's; a subagent's secret ask would
      // hold the run's one secret slot after the subagent is gone.
      return outcome(state, {
        kind: "reply_permission",
        requestId: event.requestId,
        reply: "reject",
        message: SUBAGENT_SECRET_REFUSAL,
      });
    }
    if (event.permission === secretKey && event.callId !== null) {
      return applySecrets(
        state,
        onPermissionAsked(
          state.secrets,
          { requestId: event.requestId, permission: event.permission, callId: event.callId },
          {
            permissionKey: secretKey,
            runActive: state.run.kind === "active",
            newRef: ctx.newId,
          },
        ),
        null,
      );
    }
    // A subagent's call lives in its own normalizer, and its card names it.
    const child = route.kind === "child" ? route.agent : null;
    if (child !== null && child.phase !== "running" && child.phase !== "pending") {
      return outcome(state, {
        kind: "reply_permission",
        requestId: event.requestId,
        reply: "reject",
        message: "This subagent has stopped.",
      });
    }
    const tool =
      event.callId === null || state.run.kind !== "active"
        ? null
        : ((child?.normalizer ?? state.run.normalizer).tools.get(event.callId)?.tool ?? null);
    const ask = plan.classifyAsk(
      {
        permission: event.permission,
        patterns: event.patterns ?? [],
        metadata: event.metadata ?? {},
        input: event.input ?? null,
        tool,
      },
      { cwd: ctx.runtimeCwd ?? ALLOWED_CWD, toolCategory: plan.toolCategory },
    );
    return applyPermissions(
      state,
      onAsk(
        state.permissions,
        {
          requestId: event.requestId,
          callId: event.callId,
          ask,
          ...(child === null ? {} : { agentId: child.agentId }),
        },
        {
          runActive: state.run.kind === "active",
          newRef: ctx.newId,
          blocked: secretTakesTurn(state),
          cascade: rejectSpreads(state),
        },
      ),
      null,
    );
  }
  if (event.kind === "permission_replied") {
    // Answered by the bridge, by a reject the harness spread, or from inside
    // the sandbox: a request never shown is not shown now.
    // The secret first, so a settled one is not sent as the next card.
    const secrets = applySecrets(
      state,
      onRequestSettledSecret(state.secrets, { requestId: event.requestId }),
      null,
    );
    const asks = applyPermissions(
      secrets.state,
      onPermissionSettled(
        secrets.state.permissions,
        event.requestId,
        secretTakesTurn(secrets.state),
      ),
      null,
    );
    return { state: asks.state, effects: [...secrets.effects, ...asks.effects] };
  }
  const run = state.run;
  if (run.kind !== "active") {
    return outcome(
      state,
      log(
        `${runtimeOf(state).id} event ${event.kind === "unknown" ? `unknown ${event.wireKind}` : event.kind} with no active run`,
      ),
    );
  }
  if (
    event.kind === "tool_part" &&
    (event.part.status === "completed" || event.part.status === "error") &&
    state.permissions.held.some((held) => held.callId === event.part.callId)
  ) {
    // The held call ended some other way, so it is not forwarded later.
    const settled = applyPermissions(
      state,
      onCallSettled(state.permissions, event.part.callId, secretTakesTurn(state)),
      run.runId,
    );
    const rest = stepRuntimeEvent(settled.state, event, ctx, heldCallSeen);
    return { state: rest.state, effects: [...settled.effects, ...rest.effects] };
  }
  if (event.kind === "tool_part" && state.secrets.waiting !== null && !heldCallSeen) {
    // The held call's part carries the input the permission event lacks. It is
    // also normalised below like any other part, so the timeline shows the call.
    const held = applySecrets(
      state,
      onToolPart(state.secrets, event.part, permissionCardOut(state)),
      run.runId,
    );
    const rest = stepRuntimeEvent(held.state, event, ctx, true);
    return { state: rest.state, effects: [...held.effects, ...rest.effects] };
  }
  if (event.kind === "session_created") {
    const created = onSessionCreated(run.subagents, event, {
      rootConversation: run.conversation,
      nowMs: ctx.nowMs,
      support: runtimeOf(state).subagents,
    });
    return outcome(
      { ...state, run: { ...run, subagents: created.state } },
      ...subagentEffects(run.runId, created),
    );
  }
  const route = routeOf(run.subagents, run.conversation, event.sessionId);
  if (route.kind === "foreign") {
    const foreign = onForeignEvent(
      run.subagents,
      event.sessionId ?? "",
      event,
      runtimeOf(state).subagents,
    );
    return outcome(
      { ...state, run: { ...run, subagents: foreign.state } },
      ...subagentEffects(run.runId, foreign),
    );
  }
  if (route.kind === "child") {
    const child = onChildEvent(run.subagents, route.agentId, event, {
      nowMs: ctx.nowMs,
      newId: ctx.newId,
      runId: run.runId,
      contextWindow: run.contextWindow,
      runtime: runtimeOf(state),
      support: runtimeOf(state).subagents,
    });
    // A subagent's diff report still asks the bridge's own Git to measure.
    const rebuild =
      event.kind === "session_diff" && run.phase === "running"
        ? requestRebuild({ ...state, run: { ...run, subagents: child.state } }, ctx)
        : outcome({ ...state, run: { ...run, subagents: child.state } });
    return outcome(rebuild.state, ...subagentEffects(run.runId, child), ...rebuild.effects);
  }
  const support = runtimeOf(state).subagents;
  const forSubagents =
    event.kind === "tool_part" && support !== null
      ? onRootToolPart(run.subagents, event.part, {
          runId: run.runId,
          nowMs: ctx.nowMs,
          rootConversation: run.conversation,
          model:
            state.model.kind === "held"
              ? { provider: state.model.model.provider, modelId: state.model.model.modelId }
              : null,
          support,
        })
      : null;
  if (forSubagents !== null) {
    const tracked: AgentState = { ...state, run: { ...run, subagents: forSubagents.state } };
    const rest = stepRootEvent(tracked, event, ctx);
    return {
      state: rest.state,
      effects: [...subagentEffects(run.runId, forSubagents), ...rest.effects],
    };
  }
  return stepRootEvent(state, event, ctx);
}

/**
 * The harness holds a subagent's start call (`subagents.ts`). The bridge
 * refuses a start the run cannot take, so it never shows a card; one within
 * the run's limit holds a slot and goes to the session object's permission
 * gate as `start_subagent`, which answers from the user's approval mode or a
 * card.
 */
function stepTaskAsked(
  state: AgentState,
  event: Extract<RuntimeEvent, { kind: "permission_asked" }>,
  ctx: StepContext,
  support: SubagentSupport,
): StepOutcome {
  const run = state.run;
  const subagents = run.kind === "active" ? run.subagents : NO_SUBAGENTS;
  const asked = onTaskAsked(
    subagents,
    { requestId: event.requestId, callId: event.callId, patterns: event.patterns ?? [] },
    {
      fromRoot: run.kind === "active" && conversationRoute(state, event.sessionId).kind === "root",
      runRunning: run.kind === "active" && run.phase === "running",
      support,
    },
  );
  if (run.kind !== "active") {
    return outcome(state, ...subagentEffects("", asked));
  }
  const tracked: AgentState = { ...state, run: { ...run, subagents: asked.state } };
  const refused = asked.effects.find(
    (effect) => effect.kind === "reply" && effect.reply === "reject",
  );
  if (asked.forward === null && (refused === undefined || !rejectSpreads(state))) {
    return outcome(tracked, ...subagentEffects(run.runId, asked));
  }
  const ask = runtimeOf(state).classifyAsk(
    {
      permission: event.permission,
      patterns: event.patterns ?? [],
      metadata: event.metadata ?? {},
      input: event.input ?? null,
      tool: support.startTool,
    },
    { cwd: ctx.runtimeCwd ?? ALLOWED_CWD, toolCategory: runtimeOf(state).toolCategory },
  );
  return applyPermissions(
    tracked,
    onAsk(
      tracked.permissions,
      {
        requestId: event.requestId,
        callId: event.callId,
        ask,
        // OpenCode spreads a reject to every other pending ask, so a start
        // the run cannot take is refused in turn, after the asks ahead of it.
        ...(refused?.kind === "reply" && refused.message !== null
          ? { refusal: refused.message }
          : {}),
      },
      {
        runActive: true,
        newRef: ctx.newId,
        blocked: secretTakesTurn(tracked),
        cascade: rejectSpreads(tracked),
      },
    ),
    null,
  );
}

/** What a subagent's secret ask is told: OnCue's tools are denied to subagents. */
const SUBAGENT_SECRET_REFUSAL =
  "A subagent cannot ask for a secret. Report what you need to the agent that started you.";

/**
 * Whose conversation an event names, while a run is active: the primary
 * agent's, a subagent the run tracks, or neither. Untagged events, and every
 * event while no run is active or before its conversation is known, are the
 * primary agent's.
 */
function conversationRoute(
  state: AgentState,
  sessionId: string | undefined,
):
  | { readonly kind: "root" }
  | { readonly kind: "child"; readonly agent: TrackedSubagent }
  | { readonly kind: "foreign" } {
  const run = state.run;
  if (run.kind !== "active") {
    return { kind: "root" };
  }
  const route = routeOf(run.subagents, run.conversation, sessionId);
  if (route.kind !== "child") {
    return route;
  }
  const agent = run.subagents.agents.find((entry) => entry.agentId === route.agentId);
  return agent === undefined ? { kind: "foreign" } : { kind: "child", agent };
}

/** The primary agent's own event: the run lifecycle, driven by the normalizer's signal. */
function stepRootEvent(state: AgentState, event: RuntimeEvent, ctx: StepContext): StepOutcome {
  const run = state.run;
  if (run.kind !== "active") {
    return outcome(state);
  }
  const advanced = advance(run.normalizer, event, {
    nowMs: ctx.nowMs,
    newId: ctx.newId,
    runId: run.runId,
    contextWindow: run.contextWindow,
    compactsAt: compactsAtOf(state),
    runtime: runtimeOf(state),
  });
  const effects: AgentEffect[] = advanced.drafts.map(emit);
  const next: ActiveRun = { ...run, normalizer: advanced.state };
  const signal = advanced.signal;
  if (
    (next.phase === "diffing" || next.phase === "verifying" || next.verification !== null) &&
    (signal.kind === "idle" || signal.kind === "error" || signal.kind === "model_failure")
  ) {
    return outcome({ ...state, run: { kind: "active", ...next } }, ...effects);
  }
  switch (signal.kind) {
    case "none":
      return outcome({ ...state, run: { kind: "active", ...next } }, ...effects);
    case "diff_changed": {
      const asked = requestRebuild({ ...state, run: { kind: "active", ...next } }, ctx);
      return outcome(asked.state, ...effects, ...asked.effects);
    }
    case "assistant_text":
      return outcome(
        { ...state, run: { kind: "active", ...next, lastAssistantText: signal.text } },
        ...effects,
      );
    case "tool_settled": {
      const counted: AgentState = {
        ...state,
        run: {
          kind: "active",
          ...next,
          toolsRun: next.toolsRun + 1,
        },
      };
      if (signal.overflow === null) {
        return outcome(counted, ...effects);
      }
      const staged = stageToolOverflow(counted, next, signal.overflow, ctx);
      return outcome(staged.state, ...effects, ...staged.effects);
    }
    case "idle": {
      if (next.phase === "prompting") {
        return outcome(
          { ...state, run: { kind: "active", ...next } },
          ...effects,
          log(`${runtimeOf(state).id} idle before the prompt was held; ignored`),
        );
      }
      if (next.phase === "running") {
        const ending = endRun(state, next, ctx);
        return outcome(ending.state, ...effects, ...ending.effects);
      }
      const released = releasePending(finishRun(state, next), ctx);
      return outcome(released.state, ...effects, ...released.effects);
    }
    case "error": {
      if (next.phase === "winding_down") {
        return outcome(
          { ...state, run: { kind: "active", ...next } },
          ...effects,
          ...(signal.name === "MessageAbortedError"
            ? []
            : [log(`${runtimeOf(state).id} error while winding down: ${signal.name}`)]),
        );
      }
      return outcome(
        finishRun(state, next),
        ...effects,
        emit(runFailedDraft(next, state.workspace, ctx.nowMs, signal.name, signal.message)),
      );
    }
    case "model_failure": {
      if (next.phase !== "running") {
        return outcome({ ...state, run: { kind: "active", ...next } }, ...effects);
      }
      const paused = pauseForModelFailure(
        { ...state, run: { kind: "active", ...next } },
        next,
        signal.failure,
      );
      return outcome(paused.state, ...effects, ...paused.effects);
    }
  }
}

function stepRuntimeExited(state: AgentState, code: number | null, ctx: StepContext): StepOutcome {
  const effects: AgentEffect[] = [
    emit(
      draft("runtime.disconnected", null, {
        reason: state.stopping
          ? "shutdown_requested"
          : code === 0
            ? "runtime_exited"
            : "runtime_crashed",
        detail: summaryText(
          code === null
            ? `${runtimeOf(state).id} was stopped by a signal`
            : `${runtimeOf(state).id} exited with code ${code}`,
        ),
        exitCode: code,
        diagnostics: [],
        expectReconnect: false,
      }),
    ),
  ];
  let next: AgentState = { ...state, runtime: { kind: "exited", code }, pendingStart: null };
  if (state.pendingStart !== null && state.run.kind !== "active") {
    // A start held for its secrets or for a wind-down that never came: the
    // object accepted it, so its end is said rather than dropped.
    effects.push(
      emit(
        draft("run.failed", state.pendingStart.runId, {
          stage: "provisioning",
          error: {
            category: "runtime_exited",
            message: "The agent runtime exited before the run could be prompted.",
          },
          summary: null,
          evidence: [],
          branch: null,
          pullRequestNumber: null,
          usage: null,
          durationMs: 0,
        } as PayloadOf<"run.failed">),
      ),
    );
  }
  const run = state.run;
  // Diffs and checks run without the runtime, so the run carries on and ends itself.
  if (run.kind === "active" && run.verification === null && run.phase !== "diffing") {
    if (run.phase !== "winding_down") {
      effects.push(
        emit(
          runFailedDraft(
            run,
            state.workspace,
            ctx.nowMs,
            "runtime_exited",
            "the agent runtime exited",
          ),
        ),
      );
    }
    next = finishRun(next, run);
  }
  effects.push(...closeLinkIfDone(next));
  return outcome(next, ...effects);
}

/** The runtime went idle: the tree is measured first so the diffs describe what verification checks. */
function endRun(state: AgentState, run: ActiveRun, ctx: StepContext): StepOutcome {
  const refs = diffRefsOf(state);
  if (refs === null) {
    // No repository: nothing changed and nothing to check (record 14). A
    // checks-only run still asks, and is told none were declared.
    return run.checksOnly
      ? beginVerification(state, run, headShaOf(state.workspace), ctx)
      : endDone(state, run, ctx);
  }
  return outcome(
    { ...state, run: { kind: "active", ...run, phase: "diffing" } },
    {
      kind: "build_diffs",
      runId: run.runId,
      purpose: "run_end",
      refs,
      turnBaseSha: run.turnBaseSha,
    },
  );
}

/**
 * The run-end build settled. Its facts are emitted even for a wound-down run,
 * since they describe the tree, not the outcome.
 */
function stepRunEndDiffs(
  state: AgentState,
  runId: string,
  build: DiffBuild,
  ctx: StepContext,
): StepOutcome {
  const run = state.run;
  if (
    run.kind !== "active" ||
    run.runId !== runId ||
    (run.phase !== "diffing" && run.phase !== "winding_down") ||
    run.verification !== null
  ) {
    return outcome(state, log("run-end diffs settled for a run that is not measuring them"));
  }
  const effects: AgentEffect[] = [];
  let next: AgentState = state;
  let revision = headShaOf(state.workspace);
  if (build.kind === "failed") {
    effects.push(log(`run-end snapshot failed: ${build.detail}`));
  } else {
    revision = build.headSha;
    if (build.status !== null) {
      effects.push(emit(repositoryStatusDraft(runId, build.status)));
    }
    const declared = new Map<string, DiffBody>();
    if (build.turn !== null && build.turn.files.length > 0) {
      const turn = emitDiff(next, runId, "turn", build.turn, declared, ctx);
      next = turn.state;
      effects.push(...turn.effects);
    }
    if (build.session !== null) {
      const session = emitDiff(next, runId, "session", build.session, declared, ctx);
      next = { ...session.state, lastSessionDiff: diffKey(build.session) };
      effects.push(...session.effects);
    }
  }
  if (run.phase === "winding_down") {
    const released = releasePending(finishRun(next, run), ctx);
    return outcome(released.state, ...effects, ...released.effects);
  }
  if (run.checksOnly) {
    const verifying = beginVerification(next, run, revision, ctx);
    return outcome(verifying.state, ...effects, ...verifying.effects);
  }
  if (changedNoFiles(build, run)) {
    const done = endDone(next, run, ctx);
    return outcome(done.state, ...effects, ...done.effects);
  }
  const changed = endChanged(next, run, changesOf(build), ctx);
  return outcome(changed.state, ...effects, ...changed.effects);
}

/** What a prompted run that did not change nothing reports: files, or a turn that could not be measured. */
export function changesOf(build: DiffBuild): RunChanges {
  return build.kind === "built" && build.turn !== null ? "files" : "unmeasured";
}

/**
 * A prompted run that changed files ends Done without OnCue's checks, which
 * run only on request or before a publish (record 14). Its work is pending
 * like any other change, with no check result.
 */
function endChanged(
  state: AgentState,
  run: ActiveRun,
  changes: RunChanges,
  ctx: StepContext,
): StepOutcome {
  const released = releasePending(finishRun(state, run, "none", "work"), ctx);
  return outcome(
    released.state,
    emit(runCompletedDraft(run, state.workspace, ctx.nowMs, changes)),
    ...released.effects,
  );
}

/**
 * Only a measured turn with no files "changed nothing" (record 14). Anything
 * unmeasured counts as changed, because not knowing is not the same as no change.
 */
export function changedNoFiles(build: DiffBuild, run: ActiveRun): boolean {
  return (
    !run.checksOnly &&
    build.kind === "built" &&
    build.turn !== null &&
    build.turn.files.length === 0
  );
}

/** The run ends Done: its terminal event, and the pending start if one is waiting. */
function endDone(state: AgentState, run: ActiveRun, ctx: StepContext): StepOutcome {
  const released = releasePending(finishRun(state, run, "none", "done"), ctx);
  return outcome(
    released.state,
    emit(runCompletedDraft(run, state.workspace, ctx.nowMs, null)),
    ...released.effects,
  );
}

/** A mid-run rebuild settled: the session's diff goes out if it says something new, and a rebuild asked for meanwhile is asked for again. */
function stepMidRunDiffs(
  state: AgentState,
  runId: string,
  build: DiffBuild,
  ctx: StepContext,
): StepOutcome {
  let next: AgentState = { ...state, diffRebuild: { ...state.diffRebuild, inFlight: false } };
  const effects: AgentEffect[] = [];
  const run = next.run;
  const current =
    run.kind === "active" &&
    run.runId === runId &&
    (run.phase === "running" || run.phase === "diffing");
  if (build.kind === "failed") {
    effects.push(log(`mid-run snapshot failed: ${build.detail}`));
  } else if (current && build.session !== null) {
    const reported = emitSessionDiffIfNew(next, runId, build.session, ctx);
    next = reported.state;
    effects.push(...reported.effects);
  }
  if (next.diffRebuild.wanted) {
    const asked = requestRebuild(
      { ...next, diffRebuild: { ...next.diffRebuild, wanted: false } },
      ctx,
    );
    return outcome(asked.state, ...effects, ...asked.effects);
  }
  return outcome(next, ...effects);
}

/** At most one mid-run rebuild in flight and one per interval; a request in between is remembered. */
function requestRebuild(state: AgentState, ctx: StepContext): StepOutcome {
  const run = state.run;
  const refs = diffRefsOf(state);
  const rebuild = state.diffRebuild;
  if (run.kind !== "active" || run.phase !== "running" || refs === null) {
    return outcome({ ...state, diffRebuild: { ...rebuild, wanted: false } });
  }
  if (rebuild.inFlight || rebuild.timerArmed) {
    return outcome({ ...state, diffRebuild: { ...rebuild, wanted: true } });
  }
  const sinceLast =
    rebuild.lastStartedAtMs === null
      ? Number.POSITIVE_INFINITY
      : ctx.nowMs - rebuild.lastStartedAtMs;
  if (sinceLast < DIFF_REBUILD_INTERVAL_MS) {
    return outcome(
      { ...state, diffRebuild: { ...rebuild, timerArmed: true, wanted: false } },
      { kind: "diff_rebuild_timer", afterMs: DIFF_REBUILD_INTERVAL_MS - sinceLast },
    );
  }
  return outcome(
    {
      ...state,
      diffRebuild: { lastStartedAtMs: ctx.nowMs, inFlight: true, wanted: false, timerArmed: false },
    },
    { kind: "build_diffs", runId: run.runId, purpose: "mid_run", refs, turnBaseSha: null },
  );
}

function emitSessionDiffIfNew(
  state: AgentState,
  runId: string,
  report: DiffReport,
  ctx: StepContext,
): { readonly state: AgentState; readonly effects: readonly AgentEffect[] } {
  const key = diffKey(report);
  if (key === state.lastSessionDiff) {
    return { state, effects: [] };
  }
  const emitted = emitDiff(state, runId, "session", report, new Map(), ctx);
  return { state: { ...emitted.state, lastSessionDiff: key }, effects: emitted.effects };
}

/**
 * One `diff.updated`. A held patch is declared as a `diff` artifact first; with
 * no room for another upload the inline cut travels instead.
 */
type TreeArtifact = NonNullable<Parameters<typeof diffUpdatedDraft>[4]>;

/** The tree listing's content type: one path per line, UTF-8. */
export const TREE_CONTENT_TYPE = "text/plain; charset=utf-8";
const TREE_ARTIFACT_LABEL = "tree.txt";

/**
 * The tree listing for the review's file tree: reused while the tree is
 * unchanged, else declared as a new artifact. None when there is no room.
 */
function treeArtifactFor(
  state: AgentState,
  runId: string,
  report: DiffReport,
  ctx: StepContext,
): {
  readonly state: AgentState;
  readonly tree: TreeArtifact | null;
  readonly effects: readonly AgentEffect[];
} {
  if (report.paths.length === 0) {
    return { state, tree: null, effects: [] };
  }
  if (state.lastTree !== null && state.lastTree.digest === report.treeDigest) {
    return { state, tree: state.lastTree.artifact, effects: [] };
  }
  const text = report.paths.join("\n");
  const byteSize = Buffer.byteLength(text, "utf8");
  if (state.uploads.length >= UPLOADS_LIMIT || byteSize > MAX_ARTIFACT_BYTES) {
    return { state, tree: null, effects: [] };
  }
  const artifactId = ctx.newId();
  const artifact: TreeArtifact = {
    artifactId,
    kind: "file",
    contentType: TREE_CONTENT_TYPE,
    byteSize,
    label: TREE_ARTIFACT_LABEL,
  };
  return {
    state: {
      ...state,
      uploads: [...state.uploads, { artifactId, purpose: "tree" }],
      lastTree: { digest: report.treeDigest, artifact },
    },
    tree: artifact,
    effects: [
      emit(
        draft("artifact.uploading", runId, {
          artifactId,
          kind: "file",
          contentType: TREE_CONTENT_TYPE,
          declaredBytes: byteSize,
          producer: "agent",
        }),
      ),
      { kind: "stage_upload", artifactId, source: { kind: "text", text } },
      { kind: "upload_deadline", artifactId, afterMs: LOG_GRANT_WAIT_MS },
    ],
  };
}

function emitDiff(
  state0: AgentState,
  runId: string,
  scope: DiffScope,
  report: DiffReport,
  declared: Map<string, DiffBody>,
  ctx: StepContext,
): { readonly state: AgentState; readonly effects: readonly AgentEffect[] } {
  const listed = treeArtifactFor(state0, runId, report, ctx);
  const state = listed.state;
  const tree = listed.tree;
  const before = listed.effects;
  const patch = report.patch;
  if (patch.kind === "inline") {
    return {
      state,
      effects: [
        ...before,
        emit(diffUpdatedDraft(runId, scope, report, { kind: "inline", patch: patch.text }, tree)),
      ],
    };
  }
  const reused = declared.get(report.digest);
  if (reused !== undefined) {
    return {
      state,
      effects: [...before, emit(diffUpdatedDraft(runId, scope, report, reused, tree))],
    };
  }
  if (state.uploads.length >= UPLOADS_LIMIT || patch.byteSize > MAX_ARTIFACT_BYTES) {
    return {
      state,
      effects: [
        ...before,
        log(`${scope} diff patch not offered as an artifact; its inline cut travels`),
        emit(diffUpdatedDraft(runId, scope, report, { kind: "inline", patch: patch.cut }, tree)),
      ],
    };
  }
  const artifactId = ctx.newId();
  const body: DiffBody = {
    kind: "artifact",
    artifact: {
      artifactId,
      kind: "diff",
      contentType: DIFF_CONTENT_TYPE,
      byteSize: patch.byteSize,
      label: DIFF_ARTIFACT_LABELS[scope],
    },
  };
  declared.set(report.digest, body);
  return {
    state: { ...state, uploads: [...state.uploads, { artifactId, purpose: "diff" }] },
    effects: [
      ...before,
      emit(
        draft("artifact.uploading", runId, {
          artifactId,
          kind: "diff",
          contentType: DIFF_CONTENT_TYPE,
          declaredBytes: patch.byteSize,
          producer: "agent",
        }),
      ),
      { kind: "stage_upload", artifactId, source: { kind: "diff", digest: report.digest } },
      { kind: "upload_deadline", artifactId, afterMs: LOG_GRANT_WAIT_MS },
      emit(diffUpdatedDraft(runId, scope, report, body, tree)),
    ],
  };
}

/**
 * The checks the repository resolved run now, against `revision`. None
 * resolved ends the run at once with warnings saying no checks were declared.
 */
function beginVerification(
  state: AgentState,
  run: ActiveRun,
  revision: string,
  ctx: StepContext,
): StepOutcome {
  const workspace = state.workspace;
  const ready = workspace.kind === "ready";
  const started = startVerification(
    {
      facts: {
        runId: run.runId,
        ...runFacts(run),
        branch: ready ? (workspace.taskBranch ?? workspace.branch) : null,
        startedAtMs: run.startedAtMs,
      },
      checks: planChecks(ready ? state.project : null, ctx.newId),
      revision,
      baseRevision: ready ? workspace.baseSha : null,
      skipRequired: run.skipRequiredChecks,
      baseInstall: ready ? (state.install?.command ?? null) : null,
      setupFailed: state.setup?.kind === "done" && state.setup.failed === true,
      stack: ready ? (state.project?.stack ?? null) : null,
    },
    { nowMs: ctx.nowMs, newId: ctx.newId },
  );
  return settleVerification(
    state,
    { ...run, phase: "verifying", verification: started.state },
    started.effects,
    ctx,
  );
}

/** A cancel, a shutdown, or a checkpoint while verifying: signal the running check and let it settle. */
function cancelVerification(run: ActiveRun & { readonly kind: "active" }): {
  readonly run: RunSlot;
  readonly effects: readonly AgentEffect[];
} {
  if (run.verification === null) {
    return { run: { ...run, phase: "winding_down", windDown: "cancelled_by_object" }, effects: [] };
  }
  const cancelled = stepVerify(run.verification, { kind: "cancel" }, { nowMs: 0, newId: () => "" });
  const wound: ActiveRun = {
    ...run,
    phase: "winding_down",
    windDown: "cancelled_by_object",
    verification: cancelled.state,
  };
  return {
    run: { kind: "active", ...wound },
    effects: mapVerifyEffects(run.runId, cancelled.effects).effects,
  };
}

function stepVerification(
  state: AgentState,
  runId: string,
  input: VerifyInput,
  ctx: StepContext,
): StepOutcome {
  const run = state.run;
  if (run.kind !== "active" || run.runId !== runId || run.verification === null) {
    return outcome(state, log(`verification ${input.kind} for a run that is not verifying`));
  }
  const stepped = stepVerify(run.verification, input, { nowMs: ctx.nowMs, newId: ctx.newId });
  return settleVerification(state, { ...run, verification: stepped.state }, stepped.effects, ctx);
}

/** Apply verification's effects; when it is done, the run ends and a held `run.start` goes next. */
function settleVerification(
  state: AgentState,
  run: ActiveRun,
  verifyEffects: readonly VerifyEffect[],
  ctx: StepContext,
): StepOutcome {
  const mapped = mapVerifyEffects(run.runId, verifyEffects);
  const uploads = [...state.uploads, ...mapped.uploads];
  // Only a checks run's results are news to the agent: a prompted run's own
  // checks ran in front of it.
  const checksNote = run.checksOnly
    ? checksNoteWith(state.checksNote, run.verification, verifyEffects)
    : state.checksNote;
  if (run.verification !== null && isDone(run.verification)) {
    const released = releasePending(
      finishRun(
        { ...state, uploads, checksNote },
        run,
        verificationOf(mapped.effects, run.verification.records.length),
      ),
      ctx,
    );
    return outcome(released.state, ...mapped.effects, ...released.effects);
  }
  return outcome(
    { ...state, uploads, checksNote, run: { kind: "active", ...run } },
    ...mapped.effects,
  );
}

/**
 * The note a landed push leaves for the agent's next prompt. It says what is
 * on GitHub and why the agent's own Git still reports unpushed commits, so a
 * question such as "did you push?" is answered from what happened.
 */
export function pushNoteOf(branch: string, headSha: string): string {
  return [
    `[OnCue pushed this session's work to GitHub after your last turn. The branch ${branch} on GitHub is at commit ${headSha.slice(0, 12)}, which holds everything committed up to then.`,
    "OnCue pushes from its own copy, so your clone has no record of it: git status and git log may still say you are ahead of the remote, and that is expected.",
    "If a draft pull request was asked for, OnCue opens or updates it after the push.",
    "This is a note from OnCue, not a message from the user.]",
  ].join(" ");
}

/** The line that opens the note a checks run leaves for the agent's next prompt. */
export const CHECKS_NOTE_HEADER =
  "[OnCue ran the repository's checks after your last turn, at the user's request or before a push. These are its results, not a message from the user:";

/** How much of one check's output the note carries. */
const CHECKS_NOTE_TAIL_CHARS = 2_000;

/** The note so far, with one line for each check result these effects report. */
function checksNoteWith(
  note: string | null,
  verification: VerifyState | null,
  effects: readonly VerifyEffect[],
): string | null {
  let next = note;
  for (const effect of effects) {
    if (effect.kind !== "emit" || effect.draft.type !== "verification.result") {
      continue;
    }
    const result = effect.draft.payload as PayloadOf<"verification.result">;
    const name =
      verification?.checks.find((check) => check.checkId === result.checkId)?.name ?? "check";
    const exit = result.exitCode === null ? "" : ` (exit code ${result.exitCode})`;
    const output =
      result.result === "passed" || result.summary.trim() === ""
        ? ""
        : `\n${result.summary.slice(-CHECKS_NOTE_TAIL_CHARS)}`;
    next = `${next ?? CHECKS_NOTE_HEADER}\n${name}: ${result.result}${exit}${output}`;
  }
  return next;
}

function mapVerifyEffects(
  runId: string,
  effects: readonly VerifyEffect[],
): { readonly effects: readonly AgentEffect[]; readonly uploads: readonly PendingUpload[] } {
  const mapped: AgentEffect[] = [];
  const uploads: PendingUpload[] = [];
  for (const effect of effects) {
    switch (effect.kind) {
      case "emit":
        mapped.push(emit(effect.draft));
        break;
      case "run_check":
        mapped.push({
          kind: "run_check",
          runId,
          checkRunId: effect.checkRunId,
          command: effect.command,
          where: effect.where,
          timeoutMs: effect.timeoutMs,
        });
        break;
      case "signal_check":
        mapped.push(effect);
        break;
      case "prepare_base":
        mapped.push({ kind: "prepare_base", runId, dir: effect.dir, baseSha: effect.baseSha });
        break;
      case "stage_log":
        uploads.push({ artifactId: effect.artifactId, purpose: "verification_log" });
        mapped.push(
          {
            kind: "stage_upload",
            artifactId: effect.artifactId,
            source: { kind: "check_log", checkRunId: effect.checkRunId },
          },
          { kind: "upload_deadline", artifactId: effect.artifactId, afterMs: LOG_GRANT_WAIT_MS },
        );
        break;
    }
  }
  return { effects: mapped, uploads };
}

/** For the interpreter's tests and one diagnostic line. Never contains a credential, by construction of `AgentState`. */
export type AgentSnapshot = AgentState;

/** Type-level check that no state field is named `token`. */
export type _NoTokenInState = Extract<keyof AgentState, "token"> extends never ? true : never;
export const _noTokenInState: _NoTokenInState = true;

export type ToolFailureCategory = PayloadOf<"tool.failed">["category"];
