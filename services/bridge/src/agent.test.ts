import { parseEventJson } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  type ActiveRun,
  AGENT_UID,
  type AgentEffect,
  type AgentInput,
  type AgentState,
  APP_PROBE_INTERVAL_MS,
  agentPushStanding,
  appStartOf,
  CHECKPOINT_REASONS,
  CHECKS_NOTE_HEADER,
  CHECKS_ONLY_WHAT_CHANGED,
  type CheckpointOutcome,
  type CheckpointReason,
  type CloneOutcome,
  COMMIT_SUBJECT_CHARS,
  commitSubjectFor,
  DECIDED_RING_LIMIT,
  DESCRIBE_FIRST_ANSWER,
  type DecidedRing,
  DONE_VERIFICATION_TEXT,
  decide,
  EMPTY_TREE_SHA,
  HEALTH_POLL_ATTEMPTS,
  HEALTH_POLL_INTERVAL_MS,
  initialAgentState,
  LOG_GRANT_WAIT_MS,
  MAX_ARTIFACT_BYTES,
  MAX_COMMITS_PER_RUN,
  NO_REPOSITORY_BRANCH,
  type ProjectReread,
  previewPortOf,
  previewToolStatus,
  pushNoteOf,
  pushToolAnswer,
  renameToolAnswer,
  replayedAck,
  runStartedDraft,
  runtimeOf,
  SNAPSHOT_WAIT_MS,
  type StepContext,
  type StepOutcome,
  step,
  UNCHECKED_VERIFICATION_TEXT,
  UPLOADS_LIMIT,
} from "./agent";
import { CONNECTIONS_PARAGRAPH_LEAD, standingForSession } from "./connection-offer";
import { type DiffBuild, type DiffReport, diffKey } from "./diff-report";
import {
  buildCommandFrame,
  buildGrantFrame,
  type CommandFrame,
  type DeliverableCommand,
  type GitGrantFrame,
  type GrantFrame,
  type ModelGrantFrame,
  type PushGrantFrame,
  type UploadGrantFrame,
} from "./frames";
import { emptyNormalizerState, type RuntimeEvent, type ToolPart } from "./normalize";
import {
  OPENCODE_PORT,
  OPENCODE_PREPARE_COMMAND,
  opencodeInstructionsFile,
  plannedRuntimeSpawn,
} from "./opencode";
import { bridgeConfig, type SequenceCursor, stampDraft } from "./protocol";
import {
  DEFAULT_READY_TIMEOUT_SECONDS,
  type ProjectFileStart,
  type ResolvedDefinition,
} from "./repo-config";
import { runtimePlan } from "./runtimes";
import {
  INSTRUCTIONS_MARKER_CLOSE,
  INSTRUCTIONS_MARKER_OPEN,
  markedInstructions,
} from "./standing-instructions";
import { CANCEL_GRACE_MS, CHECK_TIMEOUT_MS } from "./verify";

const IDENTITY = { sessionId: "sess_1", generation: 3 };
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-5" };
const BASE_SHA = "3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
const HEAD_SHA = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807";
const CREDENTIAL = "bootstrap-credential-9f8e7d";
const CONFIG = bridgeConfig(
  { ...IDENTITY, bootstrapCredential: CREDENTIAL },
  "wss://oncue.example",
);

function ctx(overrides: Partial<StepContext> = {}): StepContext {
  let issued = 0;
  return {
    nowMs: 50_000,
    nowIso: "2026-09-11T00:00:50.000Z",
    newId: () => `id_${++issued}`,
    relayPort: 5001,
    toolPort: 5002,
    ...overrides,
  };
}

/** Every emitted draft must survive the real parser as the object would run it. */
function run(state: AgentState, input: AgentInput, context = ctx()): StepOutcome {
  const result = step(state, input, context);
  const cursor: SequenceCursor = { next: 0 };
  let issued = 0;
  const io = { newEventId: () => `evt_${++issued}`, now: () => "2026-09-11T00:00:00.000Z" };
  for (const effect of result.effects) {
    if (effect.kind === "emit") {
      const parsed = parseEventJson(
        JSON.stringify(stampDraft(CONFIG, cursor, io, effect.draft)),
        "sandbox",
      );
      expect(parsed.ok, `${effect.draft.type}: ${parsed.ok ? "" : parsed.detail}`).toBe(true);
    }
    // Each token may ride exactly one effect kind, the one that carries it to
    // its holder or its request; nothing may carry the bootstrap credential.
    const text = JSON.stringify(effect);
    expect(text).not.toContain(CREDENTIAL);
    for (const [secret, carrier] of SECRET_CARRIERS) {
      if (effect.kind !== carrier) {
        expect(text, `${effect.kind} must not carry the ${carrier} secret`).not.toContain(secret);
      }
    }
  }
  const stateText = JSON.stringify(result.state);
  expect(stateText).not.toContain(CREDENTIAL);
  for (const [secret] of SECRET_CARRIERS) {
    expect(stateText).not.toContain(secret);
  }
  return result;
}

const kinds = (effects: readonly AgentEffect[]): string[] => effects.map((effect) => effect.kind);
const emitted = (effects: readonly AgentEffect[]): string[] =>
  effects.flatMap((effect) => (effect.kind === "emit" ? [effect.draft.type] : []));

const TOKEN = "ot1.secret.token.value";
const GIT_TOKEN = "ghs_secret_git_token";
const PUSH_TOKEN = "ghs_secret_push_token";
const UPLOAD_TOKEN = "up_secret_upload_token";
const RESTORE_TOKEN = "dl_secret_restore_token";
const SECRET_CARRIERS: readonly (readonly [string, AgentEffect["kind"]])[] = [
  [TOKEN, "set_model_token"],
  [GIT_TOKEN, "clone"],
  [RESTORE_TOKEN, "clone"],
  [PUSH_TOKEN, "hold_push_token"],
  [UPLOAD_TOKEN, "upload"],
];

function command(
  type: DeliverableCommand["type"],
  payload: Record<string, unknown>,
  overrides: Partial<{ commandId: string; runId: string | null; context: string | null }> = {},
): CommandFrame {
  const runId = overrides.runId === undefined ? "run_1" : overrides.runId;
  return buildCommandFrame(
    IDENTITY,
    {
      commandId: overrides.commandId ?? "cmd_1",
      sessionId: "sess_1",
      // What the protocol command carries: a `run.start` names no run of its own.
      runId: type === "run.start" ? null : runId,
      issuedAt: "2026-09-11T00:00:00.000Z",
      issuedByUserId: "usr_1",
      expected: { scope: "session", state: "active" },
      type,
      payload,
    } as unknown as DeliverableCommand,
    runId,
    overrides.context ?? null,
  );
}

function runStart(
  overrides: Partial<{
    commandId: string;
    runId: string;
    messageId: string;
    continuesRunId: string | null;
    text: string;
    context: string | null;
    checksOnly: boolean;
    skipRequiredChecks: boolean;
    model: { readonly provider: string; readonly modelId: string };
  }> = {},
): CommandFrame {
  return command(
    "run.start",
    {
      ...(overrides.checksOnly === undefined ? {} : { checksOnly: overrides.checksOnly }),
      ...(overrides.skipRequiredChecks === undefined
        ? {}
        : { skipRequiredChecks: overrides.skipRequiredChecks }),
      instruction: {
        messageId: overrides.messageId ?? "msg_1",
        text: overrides.text ?? "Add a README section.",
        attachments: [],
      },
      model: {
        provider: overrides.model?.provider ?? "anthropic",
        modelId: overrides.model?.modelId ?? "claude-sonnet-5",
        modelConnectionId: "conn_1",
        authenticationType: "api_key",
        contextWindow: 200_000,
        effort: null,
      },
      continuesRunId: overrides.continuesRunId ?? null,
    },
    {
      commandId: overrides.commandId ?? "cmd_start",
      runId: overrides.runId ?? "run_1",
      context: overrides.context ?? null,
    },
  );
}

function followUp(
  delivery: "steer_current_run" | "run_next",
  messageId = "msg_2",
  commandId = "cmd_follow",
): CommandFrame {
  return command(
    "run.follow_up",
    { messageId, text: "Also update the changelog.", attachments: [], delivery },
    { commandId },
  );
}

function cancel(commandId = "cmd_cancel", runId = "run_1"): CommandFrame {
  return command(
    "run.cancel",
    { reason: "user changed their mind", checkpointFirst: false },
    { commandId, runId },
  );
}

function shutdown(commandId = "cmd_shutdown"): CommandFrame {
  return command("runtime.shutdown", { reason: "idle", graceMs: 1000 }, { commandId, runId: null });
}

/**
 * A first model grant on a session with no repository: the grant hands the
 * empty work tree to the agent user, and the harness starts once that settles.
 * The effects of both steps, without the hand-over itself.
 */
function runFirstGrant(frame: AgentInput, context = ctx()): StepOutcome {
  const granted = run(initial(), frame, context);
  if (!granted.effects.some((effect) => effect.kind === "chown_workspace")) {
    return granted;
  }
  const settled = run(granted.state, { kind: "chown_settled", ok: true, detail: "ok" }, context);
  return {
    state: settled.state,
    effects: [
      ...granted.effects.filter((effect) => effect.kind !== "chown_workspace"),
      ...settled.effects,
    ],
  };
}

function modelGrant(overrides: Partial<ModelGrantFrame> = {}): ModelGrantFrame {
  return buildGrantFrame(IDENTITY, {
    kind: "model",
    grantId: "grant_model",
    expiresAt: "2026-09-11T00:10:00.000Z",
    token: TOKEN,
    effort: null,
    modelSpec: null,
    brokerOrigin: "https://oncue.example",
    model: MODEL,
    runtime: "opencode",
    workspace: "none",
    ...overrides,
  }) as ModelGrantFrame;
}

function gitGrant(overrides: Partial<GitGrantFrame> = {}): GitGrantFrame {
  return buildGrantFrame(IDENTITY, {
    kind: "git",
    grantId: "grant_git",
    expiresAt: "2026-09-11T01:00:00.000Z",
    token: GIT_TOKEN,
    repository: {
      fullName: "acme/test-repo",
      cloneUrl: "https://github.com/acme/test-repo.git",
    },
    branch: "oncue/readme-1a2b",
    taskBranch: "oncue/readme-1a2b",
    baseSha: BASE_SHA,
    headSha: BASE_SHA,
    restore: null,
    ...overrides,
  }) as GitGrantFrame;
}

const PROJECT: ResolvedDefinition = {
  commands: {
    dev: { value: null, source: "platform_default" },
    test: { value: "pnpm test", source: "detected" },
    lint: { value: null, source: "platform_default" },
    typecheck: { value: null, source: "platform_default" },
    build: { value: null, source: "platform_default" },
  },
  preview: { value: null, source: "platform_default" },
};

const NO_CHECKS_PROJECT: ResolvedDefinition = {
  ...PROJECT,
  commands: { ...PROJECT.commands, test: { value: null, source: "platform_default" } },
};

const frame = (value: CommandFrame): AgentInput => ({
  kind: "frame",
  frame: { kind: "command", frame: value },
});
const grant = (value: GrantFrame): AgentInput => ({
  kind: "frame",
  frame: { kind: "grant", frame: value },
});
const event = (value: RuntimeEvent): AgentInput => ({ kind: "runtime_event", event: value });

const initial = () => initialAgentState("sess_1", 3);

/** Model held, no repository, OpenCode probed healthy: the state the object sends `run.start` into. */
function ready(): AgentState {
  let state = runFirstGrant(grant(modelGrant())).state;
  state = run(state, {
    kind: "runtime_started",
    result: { kind: "started", pid: 42, port: OPENCODE_PORT },
  }).state;
  state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
  state = run(state, { kind: "runtime_event", event: { kind: "server_connected" } }).state;
  return state;
}

/** A run OpenCode holds: prompt_async answered 204. */
function running(): AgentState {
  const started = run(ready(), frame(runStart())).state;
  return run(started, {
    kind: "prompt_settled",
    turnBase: null,
    runId: "run_1",
    result: { kind: "held", conversation: "ses_1" },
  }).state;
}

function activeRun(state: AgentState): ActiveRun {
  if (state.run.kind !== "active") {
    throw new Error("expected an active run");
  }
  return state.run;
}

function pushGrant(overrides: Partial<PushGrantFrame> = {}): PushGrantFrame {
  return buildGrantFrame(IDENTITY, {
    kind: "push",
    grantId: "grant_push",
    expiresAt: "2026-09-11T00:02:00.000Z",
    token: PUSH_TOKEN,
    repository: {
      fullName: "acme/test-repo",
      cloneUrl: "https://github.com/acme/test-repo.git",
    },
    ref: "refs/heads/oncue/readme-1a2b",
    parentSha: HEAD_SHA,
    purpose: "publish",
    ...overrides,
  }) as PushGrantFrame;
}

function uploadGrant(overrides: Partial<UploadGrantFrame> = {}): UploadGrantFrame {
  return buildGrantFrame(IDENTITY, {
    kind: "upload",
    grantId: "grant_upload",
    expiresAt: "2026-09-11T00:10:00.000Z",
    token: UPLOAD_TOKEN,
    artifactId: "art_1",
    url: "https://oncue.example/artifacts/art_1",
    maxBytes: 25 * 1024 * 1024,
    ...overrides,
  }) as UploadGrantFrame;
}

function checkpointCreate(
  reason: CheckpointReason = "idle",
  commandId = "cmd_checkpoint",
): CommandFrame {
  return command("checkpoint.create", { reason }, { commandId, runId: null });
}

/** The clone settled and the tree handed over, the model held: OpenCode is starting but not ready. */
function workspaceReady(): AgentState {
  let state = run(initial(), grant(gitGrant())).state;
  state = run(state, {
    kind: "clone_settled",
    grantId: "grant_git",
    result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
  }).state;
  state = run(state, { kind: "chown_settled", ok: true, detail: "ok" }).state;
  return run(state, grant(modelGrant({ workspace: "repository" }))).state;
}

/** `workspaceReady` plus OpenCode healthy and its stream connected. */
function repositoryReady(): AgentState {
  let state = run(workspaceReady(), {
    kind: "runtime_started",
    result: { kind: "started", pid: 42, port: OPENCODE_PORT },
  }).state;
  state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
  return run(state, { kind: "runtime_event", event: { kind: "server_connected" } }).state;
}

/** `repositoryReady` with a run OpenCode holds. */
function repositoryRunning(): AgentState {
  const started = run(repositoryReady(), frame(runStart())).state;
  return run(started, {
    kind: "prompt_settled",
    turnBase: null,
    runId: "run_1",
    result: { kind: "held", conversation: "ses_1" },
  }).state;
}

const END_SHA = "5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b";

/** The run-end build settles with nothing to report beyond its snapshot, as a test that is about what follows needs it to. */
function measured(state: AgentState, context = ctx()): StepOutcome {
  return run(
    state,
    {
      kind: "diffs_built",
      runId: "run_1",
      purpose: "run_end",
      result: { kind: "built", headSha: END_SHA, status: null, turn: null, session: null },
    },
    context,
  );
}

function checkpointId(state: AgentState): string {
  if (state.checkpoint.kind === "idle") {
    throw new Error("expected a checkpoint in flight");
  }
  return state.checkpoint.checkpointId;
}

const settled = (state: AgentState, result: CheckpointOutcome): AgentInput => ({
  kind: "checkpoint_settled",
  diff: null,
  commit: null,
  checkpointId: checkpointId(state),
  result,
});

describe("initialAgentState", () => {
  it("starts with nothing held, nothing started, and an empty ring", () => {
    expect(initial()).toEqual({
      sessionId: "sess_1",
      generation: 3,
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
      diffRebuild: { lastStartedAtMs: null, inFlight: false, wanted: false, timerArmed: false },
      lastTree: null,
      policy: null,
      unpublishedSubject: null,
      lastSessionDiff: null,
      secrets: { supplied: [], waiting: null, writes: [] },
      permissions: { held: [] },
      questions: { waiting: null },
      chainTip: null,
      commitAuthor: null,
      commitInFlight: null,
      commitsThisRun: 0,
      resumeContext: null,
      checksNote: null,
      described: null,
      describedEarlier: false,
    });
  });
});

describe("connected and disconnected", () => {
  it("change nothing: the object sends grants next, and the shell parks emits itself", () => {
    expect(run(initial(), { kind: "connected" })).toEqual({ state: initial(), effects: [] });
    expect(run(ready(), { kind: "disconnected" })).toEqual({ state: ready(), effects: [] });
  });
});

describe("malformed frames", () => {
  it("rejects a run.start frame that names no run, as the parser would", () => {
    const result = run(ready(), frame({ ...runStart(), runId: null }));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_start" },
        outcome: { kind: "rejected", reason: "malformed" },
      },
    ]);
    expect(result.state.run).toEqual(ready().run);
  });

  it("acks malformed when the frame carried an id to name", () => {
    const result = run(initial(), {
      kind: "frame",
      frame: { kind: "malformed", ref: { commandId: "cmd_x" }, detail: "bad" },
    });
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_x" },
        outcome: { kind: "rejected", reason: "malformed" },
      },
    ]);
    expect(result.state.decided.entries).toEqual([]);
  });

  it("logs when there is nothing to name", () => {
    const result = run(initial(), {
      kind: "frame",
      frame: { kind: "malformed", ref: null, detail: "bad" },
    });
    expect(kinds(result.effects)).toEqual(["log"]);
  });
});

describe("boot: grants, clone, chown, start, health", () => {
  it("a model grant with workspace none hands the empty work tree to the agent before the harness starts", () => {
    const granted = run(initial(), grant(modelGrant()));
    expect(kinds(granted.effects)).toEqual(["ack", "set_model_token", "chown_workspace"]);
    expect(granted.effects).toContainEqual({ kind: "chown_workspace", uid: AGENT_UID });
    expect(granted.state.workspace).toEqual({ kind: "handing_over" });
    expect(granted.state.runtime).toEqual({ kind: "not_started" });

    const settled = run(granted.state, { kind: "chown_settled", ok: true, detail: "ok" });
    expect(kinds(settled.effects)).toEqual(["start_runtime"]);
    expect(settled.state.workspace).toEqual({ kind: "none" });
  });

  it("a hand-over of the empty work tree that fails is a boot failure, and nothing starts", () => {
    const granted = run(initial(), grant(modelGrant()));
    const failed = run(granted.state, {
      kind: "chown_settled",
      ok: false,
      detail: "refused: not_permitted",
    });
    expect(failed.state.workspace).toEqual({ kind: "failed", detail: "refused: not_permitted" });
    expect(kinds(failed.effects)).toEqual(["emit"]);
    expect(failed.effects.some((effect) => effect.kind === "start_runtime")).toBe(false);
  });

  it("a model grant with workspace none hands the token to the relay and starts OpenCode", () => {
    const result = runFirstGrant(grant(modelGrant()));

    expect(result.effects).toEqual([
      { kind: "ack", ref: { grantId: "grant_model" }, outcome: { kind: "accepted" } },
      {
        kind: "set_model_token",
        token: TOKEN,
        brokerOrigin: "https://oncue.example",
        expiresAt: "2026-09-11T00:10:00.000Z",
        connections: false,
      },
      {
        kind: "start_runtime",
        port: OPENCODE_PORT,
        request: plannedRuntimeSpawn({
          port: OPENCODE_PORT,
          spawnId: "unused by OpenCode",
          relayPort: 5001,
          toolPort: 5002,
          model: MODEL,
          modelSpec: null,
        }),
        instructionsFile: opencodeInstructionsFile({}),
        prepareCommand: OPENCODE_PREPARE_COMMAND,
      },
    ]);
    expect(result.state).toMatchObject({
      workspace: { kind: "none" },
      model: { kind: "held", grantId: "grant_model", model: MODEL, modelSpec: null },
      runtime: { kind: "starting" },
    });
    expect(result.state.decided.entries).toEqual([
      { id: "grant_model", outcome: { kind: "accepted" } },
    ]);
  });

  it("a model grant with workspace repository waits for the clone before starting", () => {
    const result = run(initial(), grant(modelGrant({ workspace: "repository" })));
    expect(kinds(result.effects)).toEqual(["ack", "set_model_token"]);
    expect(result.state).toMatchObject({
      workspace: { kind: "pending" },
      runtime: { kind: "not_started" },
    });
  });

  it("a second model grant is a rotation: token replaced, OpenCode not restarted", () => {
    const state = ready();
    const result = run(
      state,
      grant(modelGrant({ grantId: "grant_model_2", token: "ot1.rotated" })),
    );
    expect(kinds(result.effects)).toEqual(["ack", "set_model_token"]);
    expect(result.state.model).toEqual({
      kind: "held",
      grantId: "grant_model_2",
      runtime: "opencode",
      model: MODEL,
      modelSpec: null,
    });
    expect(result.state.runtime).toEqual(state.runtime);
  });

  it("refuses a model grant naming a runtime this image does not carry, and holds nothing", () => {
    const result = run(initial(), grant(modelGrant({ runtime: "cursor" })));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_model" },
        outcome: { kind: "rejected", reason: "unsupported" },
      },
    ]);
    expect(result.state.model).toEqual({ kind: "none" });
  });

  it("refuses a rotation naming a different runtime: a session keeps its harness", () => {
    const state = runFirstGrant(grant(modelGrant())).state;
    const held = state.model as Extract<typeof state.model, { kind: "held" }>;
    // A different harness held first, written in by hand.
    const other = { ...held, runtime: "another" as typeof held.runtime };
    const result = run({ ...state, model: other }, grant(modelGrant({ grantId: "grant_model_2" })));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_model_2" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(result.state.model).toBe(other);
  });

  it("a git grant while the workspace is pending starts the clone and remembers the branch, never the token", () => {
    const result = run(initial(), grant(gitGrant()));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { grantId: "grant_git" }, outcome: { kind: "accepted" } },
      { kind: "clone", grant: gitGrant() },
    ]);
    expect(result.state.workspace).toEqual({
      kind: "cloning",
      grantId: "grant_git",
      branch: "oncue/readme-1a2b",
      taskBranch: "oncue/readme-1a2b",
      baseSha: BASE_SHA,
    });
    expect(JSON.stringify(result.state)).not.toContain("ghs_secret");
  });

  it("a git grant after the first is wrong_state: single use", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    const result = run(cloning, grant(gitGrant({ grantId: "grant_git_2" })));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_git_2" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(result.state.workspace).toEqual(cloning.workspace);
  });

  it("a git grant for a session that said workspace none is wrong_state", () => {
    const none = runFirstGrant(grant(modelGrant())).state;
    expect(run(none, grant(gitGrant())).effects[0]).toEqual({
      kind: "ack",
      ref: { grantId: "grant_git" },
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
  });

  it("a push grant before the workspace is ready is wrong_state, and an upload grant for nothing declared too", () => {
    expect(run(initial(), grant(pushGrant())).effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_push" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(run(initial(), grant(uploadGrant())).effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_upload" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
  });

  it("a redelivered grant replays its ack and does nothing else", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    const result = run(cloning, grant(gitGrant()));
    expect(result).toEqual({
      state: cloning,
      effects: [{ kind: "ack", ref: { grantId: "grant_git" }, outcome: { kind: "accepted" } }],
    });
  });

  it("clone settled: workspace ready with the clone's head, project recorded, chown requested", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    const result = run(cloning, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
    });
    expect(result.effects).toEqual([
      { kind: "log", line: "environment definition: test = pnpm test (detected)" },
      { kind: "chown_workspace", uid: 1001 },
    ]);
    expect(result.state.workspace).toEqual({
      kind: "ready",
      branch: "oncue/readme-1a2b",
      taskBranch: "oncue/readme-1a2b",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
    expect(result.state.project).toBe(PROJECT);
  });

  it("clone failed: workspace failed and a boot failure reported as runtime.disconnected", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    const result = run(cloning, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "failed", category: "auth", detail: "401" },
    });
    expect(result.state.workspace).toEqual({ kind: "failed", detail: "401" });
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "runtime.disconnected",
          runId: null,
          payload: {
            reason: "boot_failed",
            detail: "boot failed: clone (auth): 401",
            exitCode: null,
            diagnostics: [],
            expectReconnect: false,
          },
        },
      },
    ]);
  });

  it("a clone settling for another grant is logged and ignored", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    const result = run(cloning, {
      kind: "clone_settled",
      grantId: "grant_other",
      result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
    });
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state).toEqual(cloning);
  });

  it("chown ok with the model held starts OpenCode; chown ok before the model grant waits", () => {
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
    }).state;
    const waiting = run(state, { kind: "chown_settled", ok: true, detail: "ok" });
    expect(waiting.effects).toEqual([]);
    expect(waiting.state.runtime).toEqual({ kind: "not_started" });

    const held = run(waiting.state, grant(modelGrant({ workspace: "repository" })));
    expect(kinds(held.effects)).toEqual(["ack", "set_model_token", "start_runtime"]);
    expect(held.state.runtime).toEqual({ kind: "starting" });
  });

  it.each(["opencode", "codex", "pi"] as const)(
    "the clone decides the boot the same way whatever the harness (%s)",
    (runtime) => {
      // The clone lands before any harness starts (record 07), so its outcome
      // cannot depend on which harness the session runs.
      const detail =
        "The commit this session started from (3f2a9c1e) is no longer on GitHub: the history of main was rewritten. Start a new session to continue from main as it is now.";
      const cloning = run(
        run(initial(), grant(gitGrant())).state,
        grant(modelGrant({ workspace: "repository", runtime })),
      ).state;
      const failed = run(cloning, {
        kind: "clone_settled",
        grantId: "grant_git",
        result: { kind: "failed", category: "commit_missing", detail },
      });
      expect(kinds(failed.effects)).not.toContain("start_runtime");
      expect(failed.effects).toContainEqual(
        expect.objectContaining({
          kind: "emit",
          draft: expect.objectContaining({
            type: "runtime.disconnected",
            payload: expect.objectContaining({ reason: "boot_failed", detail }),
          }),
        }),
      );

      let started = run(cloning, {
        kind: "clone_settled",
        grantId: "grant_git",
        result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
      }).state;
      const chowned = run(started, { kind: "chown_settled", ok: true, detail: "ok" });
      started = chowned.state;
      const start = chowned.effects.find((effect) => effect.kind === "start_runtime");
      expect(start).toMatchObject({ port: runtimePlan(runtime).defaultPort });
      expect(runtimeOf(started).id).toBe(runtime);
    },
  );

  it.each(["opencode", "codex", "pi", "claude"] as const)(
    "a dev host's picked port replaces the image's fixed port whatever the harness (%s)",
    (runtime) => {
      // Several bridges share a developer machine, so each one's harness
      // serves on the port its controller picked, never the image's.
      const picked = ctx({ runtimePort: 51_234 });
      const cloning = run(
        run(initial(), grant(gitGrant()), picked).state,
        grant(modelGrant({ workspace: "repository", runtime })),
        picked,
      ).state;
      const cloned = run(
        cloning,
        {
          kind: "clone_settled",
          grantId: "grant_git",
          result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
        },
        picked,
      ).state;
      const chowned = run(cloned, { kind: "chown_settled", ok: true, detail: "ok" }, picked);
      const start = chowned.effects.find((effect) => effect.kind === "start_runtime");
      expect(runtimePlan(runtime).defaultPort).not.toBe(51_234);
      expect(start).toMatchObject({ port: 51_234 });
      expect(JSON.stringify(start)).toContain("51234");
    },
  );

  it("chown failed is a boot failure", () => {
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
    }).state;
    const result = run(state, {
      kind: "chown_settled",
      ok: false,
      detail: "refused: uid_not_allowed",
    });
    expect(result.state.workspace).toEqual({ kind: "failed", detail: "refused: uid_not_allowed" });
    expect(emitted(result.effects)).toEqual(["runtime.disconnected"]);
  });

  it("chown settling with no clone is logged", () => {
    expect(
      kinds(run(initial(), { kind: "chown_settled", ok: true, detail: "ok" }).effects),
    ).toEqual(["log"]);
  });

  it("runtime started: probing, with an immediate health probe and the event subscription", () => {
    const starting = runFirstGrant(grant(modelGrant())).state;
    const result = run(
      starting,
      { kind: "runtime_started", result: { kind: "started", pid: 42, port: OPENCODE_PORT } },
      ctx({ nowMs: 1_000 }),
    );
    expect(result.effects).toEqual([{ kind: "probe_health", port: OPENCODE_PORT, afterMs: 0 }]);
    expect(result.state.runtime).toEqual({
      kind: "probing",
      attempts: 0,
      startedAtMs: 1_000,
      port: OPENCODE_PORT,
    });
  });

  it("runtime failed to start: exited and a boot failure", () => {
    const starting = runFirstGrant(grant(modelGrant())).state;
    const result = run(starting, {
      kind: "runtime_started",
      result: { kind: "failed", detail: "refused: binary_not_allowed" },
    });
    expect(result.state.runtime).toEqual({ kind: "exited", code: null });
    expect(emitted(result.effects)).toEqual(["runtime.disconnected"]);
  });

  it("runtime started while not starting is logged", () => {
    expect(
      kinds(
        run(initial(), { kind: "runtime_started", result: { kind: "started", pid: 1, port: 1 } })
          .effects,
      ),
    ).toEqual(["log"]);
  });

  it("health healthy: listening, and the event subscription opens; ready waits for the stream", () => {
    let state = runFirstGrant(grant(modelGrant())).state;
    state = run(
      state,
      { kind: "runtime_started", result: { kind: "started", pid: 42, port: OPENCODE_PORT } },
      ctx({ nowMs: 1_000 }),
    ).state;
    const healthy = run(
      state,
      { kind: "health", result: { kind: "healthy", version: "1.18.30" } },
      ctx({ nowMs: 1_500 }),
    );
    expect(healthy.effects).toEqual([
      { kind: "log", line: "opencode 1.18.30 answered health after 1 probes; listening" },
      { kind: "subscribe_events", port: OPENCODE_PORT },
    ]);
    expect(healthy.state.runtime).toEqual({
      kind: "listening",
      version: "1.18.30",
      port: OPENCODE_PORT,
      startedAtMs: 1_000,
    });
    const result = run(
      healthy.state,
      { kind: "runtime_event", event: { kind: "server_connected" } },
      ctx({ nowMs: 1_750 }),
    );
    expect(result.effects).toEqual([
      { kind: "log", line: "opencode event stream connected; runtime ready" },
      {
        kind: "emit",
        draft: {
          type: "runtime.ready",
          runId: null,
          payload: {
            runtimeName: "opencode",
            runtimeVersion: "1.18.30",
            healthChecks: [
              { name: "global_health", passed: true },
              { name: "event_stream", passed: true },
            ],
            startupMs: 750,
          },
        },
      },
    ]);
    expect(result.state.runtime).toEqual({
      kind: "ready",
      version: "1.18.30",
      port: OPENCODE_PORT,
    });
  });

  it("health not yet: another probe after the interval, counted", () => {
    let state = runFirstGrant(grant(modelGrant())).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    const result = run(state, { kind: "health", result: { kind: "not_yet", detail: "refused" } });
    expect(result.effects).toEqual([
      { kind: "log", line: "opencode health probe 1: refused" },
      { kind: "probe_health", port: OPENCODE_PORT, afterMs: HEALTH_POLL_INTERVAL_MS },
    ]);
    expect(result.state.runtime).toMatchObject({ kind: "probing", attempts: 1 });
    const second = run(result.state, {
      kind: "health",
      result: { kind: "not_yet", detail: "refused" },
    });
    expect(second.effects).toEqual([
      { kind: "probe_health", port: OPENCODE_PORT, afterMs: HEALTH_POLL_INTERVAL_MS },
    ]);
  });

  it("health never: past the attempt budget, SIGKILL and a boot failure", () => {
    let state = runFirstGrant(grant(modelGrant())).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    state = {
      ...state,
      runtime: {
        kind: "probing",
        attempts: HEALTH_POLL_ATTEMPTS - 1,
        startedAtMs: 0,
        port: OPENCODE_PORT,
      },
    };
    const result = run(state, { kind: "health", result: { kind: "not_yet", detail: "refused" } });
    expect(kinds(result.effects)).toEqual(["signal_runtime", "emit"]);
    expect(result.effects[0]).toEqual({ kind: "signal_runtime", signal: "SIGKILL" });
    expect(result.state.runtime).toEqual({ kind: "exited", code: null });
  });

  it("a health answer outside probing changes nothing", () => {
    expect(
      run(ready(), { kind: "health", result: { kind: "not_yet", detail: "refused" } }),
    ).toEqual({
      state: ready(),
      effects: [],
    });
  });
});

describe("a model grant naming another model (record 15)", () => {
  const OTHER = { provider: "openai", modelId: "gpt-6-sol" };
  const OTHER_SPEC = {
    name: "GPT-6 Sol",
    contextWindow: 1_050_000,
    maxOutput: 128_000,
    effortLevels: null,
    imageInput: false,
  };
  const CATALOG = [{ ...OTHER, spec: OTHER_SPEC }];

  /** OpenCode up, started from a grant that listed `OTHER` as a model the session may change to. */
  function readyWithCatalog(): AgentState {
    let state = runFirstGrant(grant(modelGrant({ catalog: CATALOG }))).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
    return run(state, { kind: "runtime_event", event: { kind: "server_connected" } }).state;
  }

  /** A `run.start` whose record names `OTHER`, as the object sends after the change's grant. */
  function startOnOther(overrides: Parameters<typeof runStart>[0] = {}): CommandFrame {
    const start = runStart(overrides);
    return {
      ...start,
      command: {
        ...start.command,
        payload: {
          ...(start.command.payload as Record<string, unknown>),
          model: {
            provider: OTHER.provider,
            modelId: OTHER.modelId,
            modelConnectionId: "conn_2",
            authenticationType: "api_key",
            contextWindow: 1_050_000,
            effort: null,
          },
        },
      },
    } as CommandFrame;
  }

  const change = (overrides: Partial<ModelGrantFrame> = {}) =>
    grant(
      modelGrant({
        grantId: "grant_model_2",
        token: "ot1.changed",
        model: OTHER,
        modelSpec: OTHER_SPEC,
        ...overrides,
      }),
    );

  it("starts OpenCode configured for every model the grant lists and remembers which", () => {
    const result = runFirstGrant(grant(modelGrant({ catalog: CATALOG })));
    expect(result.effects.at(-1)).toEqual({
      kind: "start_runtime",
      port: OPENCODE_PORT,
      request: plannedRuntimeSpawn({
        port: OPENCODE_PORT,
        spawnId: "unused by OpenCode",
        relayPort: 5001,
        toolPort: 5002,
        model: MODEL,
        modelSpec: null,
        catalog: CATALOG,
      }),
      instructionsFile: opencodeInstructionsFile({}),
      prepareCommand: OPENCODE_PREPARE_COMMAND,
    });
    expect(result.state.spawnedModels).toEqual([MODEL, OTHER]);
  });

  it("a harness started from a grant that listed nothing can be prompted with its own model alone", () => {
    expect(ready().spawnedModels).toEqual([MODEL]);
  });

  it("between runs, a model the harness was configured for is taken: token replaced, harness kept, the next prompt names it", () => {
    const state = readyWithCatalog();
    const changed = run(state, change());
    expect(changed.effects).toEqual([
      { kind: "ack", ref: { grantId: "grant_model_2" }, outcome: { kind: "accepted" } },
      {
        kind: "set_model_token",
        token: "ot1.changed",
        brokerOrigin: "https://oncue.example",
        expiresAt: "2026-09-11T00:10:00.000Z",
        connections: false,
      },
    ]);
    expect(changed.state.runtime).toEqual(state.runtime);
    expect(changed.state.model).toMatchObject({
      kind: "held",
      grantId: "grant_model_2",
      model: OTHER,
      modelSpec: OTHER_SPEC,
      // A later grant that lists nothing keeps what the harness was started with.
      catalog: CATALOG,
    });
    const started = run(changed.state, frame(startOnOther()));
    expect(started.effects.find((effect) => effect.kind === "prompt")).toMatchObject({
      model: OTHER,
      imageInput: false,
    });
  });

  it("refuses a model the running harness was not configured for, and keeps the model and token it has", () => {
    const state = ready();
    const result = run(state, change());
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_model_2" },
        outcome: { kind: "rejected", reason: "unsupported" },
      },
    ]);
    expect(result.state.model).toBe(state.model);
  });

  it("refuses a change while a run is working: nothing changes inside a run", () => {
    const state = run(readyWithCatalog(), frame(runStart())).state;
    const result = run(state, change());
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_model_2" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(result.state.model).toBe(state.model);
  });

  it("takes a change while a cancelled run winds down, and prompts the held start on the new model", () => {
    let state = run(readyWithCatalog(), frame(runStart())).state;
    state = run(state, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    }).state;
    state = run(state, frame(cancel())).state;
    expect(activeRun(state).phase).toBe("winding_down");
    const changed = run(state, change());
    expect(kinds(changed.effects)).toEqual(["ack", "set_model_token"]);
    const held = run(
      changed.state,
      frame(startOnOther({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_2" })),
    );
    expect(held.state.pendingStart).not.toBeNull();
    expect(held.state.model).toMatchObject({ model: OTHER });
  });

  it("refuses a run.start naming another model than the one granted, so no run is prompted under the wrong name", () => {
    // The grant for the changed model was refused; the start that followed it must not run on the old one.
    const state = ready();
    const refusedGrant = run(state, change()).state;
    const result = run(refusedGrant, frame(startOnOther()));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_start" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(result.state.run).toEqual({ kind: "idle" });
  });

  it("a checks-only start prompts no model, so the model it names is not compared", () => {
    const result = run(ready(), frame(startOnOther({ checksOnly: true })));
    expect(result.effects[0]).toMatchObject({ kind: "ack", outcome: { kind: "accepted" } });
  });

  it("before the harness starts, any model is taken and the harness starts on it", () => {
    const waiting = run(initial(), grant(modelGrant({ workspace: "repository" }))).state;
    expect(waiting.spawnedModels).toBeNull();
    const changed = run(waiting, change({ workspace: "repository" }));
    expect(kinds(changed.effects)).toEqual(["ack", "set_model_token"]);
    expect(changed.state.model).toMatchObject({ model: OTHER });
  });

  it("the same model again is a rotation whatever the run is doing", () => {
    const state = run(readyWithCatalog(), frame(runStart())).state;
    const result = run(
      state,
      grant(modelGrant({ grantId: "grant_model_3", token: "ot1.rotated" })),
    );
    expect(kinds(result.effects)).toEqual(["ack", "set_model_token"]);
  });

  it("makes Codex's CODEX_HOME from an id issued for this start, never a fixed name", () => {
    const result = runFirstGrant(grant(modelGrant({ runtime: "codex", model: OTHER })));
    const start = result.effects.find((effect) => effect.kind === "start_runtime");
    const home = start?.kind === "start_runtime" ? start.request.env.CODEX_HOME : undefined;
    expect(home).toMatch(/\/\.codex\/id_\d+$/);
  });

  it("a harness that keeps the model it started on refuses any other, whatever the grant listed", () => {
    let state = runFirstGrant(
      grant(
        modelGrant({ runtime: "codex", model: OTHER, catalog: [{ ...MODEL, spec: OTHER_SPEC }] }),
      ),
    ).state;
    expect(state.spawnedModels).toEqual([OTHER]);
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: 1 },
    }).state;
    const result = run(
      state,
      grant(modelGrant({ grantId: "grant_model_2", runtime: "codex", model: MODEL })),
    );
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_model_2" },
        outcome: { kind: "rejected", reason: "unsupported" },
      },
    ]);
  });
});

describe("run.start", () => {
  it("before the runtime is ready: no_runtime", () => {
    const starting = runFirstGrant(grant(modelGrant())).state;
    expect(run(starting, frame(runStart())).effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_start" },
        outcome: { kind: "rejected", reason: "no_runtime" },
      },
    ]);
  });

  it("ready and idle: ack accepted, then a prompt into a fresh session; the run is prompting", () => {
    const result = run(ready(), frame(runStart()));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_start" }, outcome: { kind: "accepted" } },
      {
        kind: "prompt",
        runId: "run_1",
        conversation: null,
        text: "Add a README section.",
        model: MODEL,
        effort: null,
        turnBase: null,
        attachments: [],
        messageId: "msg_1",
        imageInput: false,
      },
    ]);
    expect(result.state.run).toEqual({
      kind: "active",
      runId: "run_1",
      commandId: "cmd_start",
      conversation: null,
      phase: "prompting",
      windDown: null,
      startedAtMs: 50_000,
      instructionText: "Add a README section.",
      contextWindow: 200_000,
      effort: null,
      promptedMessageIds: ["msg_1"],
      normalizer: emptyNormalizerState,
      lastAssistantText: null,
      toolsRun: 0,
      skipRequiredChecks: false,
      checksOnly: false,
      gitAllowance: null,
      turnBaseSha: null,
      verification: null,
      subagents: { agents: [], allowed: [], resumes: [], started: 0 },
    });
  });

  it("a redelivered commandId replays the earlier ack and prompts nothing", () => {
    const started = run(ready(), frame(runStart())).state;
    const again = run(started, frame(runStart()));
    expect(again).toEqual({
      state: started,
      effects: [{ kind: "ack", ref: { commandId: "cmd_start" }, outcome: { kind: "accepted" } }],
    });
  });

  it("while a run is active: wrong_state", () => {
    const result = run(
      running(),
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    );
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_start_2" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
  });

  it("while the previous run winds down after a cancel: accepted and held until idle", () => {
    const cancelled = run(running(), frame(cancel())).state;
    const held = run(
      cancelled,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    );
    expect(held.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_start_2" }, outcome: { kind: "accepted" } },
    ]);
    expect(held.state.pendingStart?.command.commandId).toBe("cmd_start_2");

    const third = run(
      held.state,
      frame(runStart({ commandId: "cmd_start_3", runId: "run_3", messageId: "msg_10" })),
    );
    expect(third.effects[0]).toEqual({
      kind: "ack",
      ref: { commandId: "cmd_start_3" },
      outcome: { kind: "rejected", reason: "wrong_state" },
    });

    const released = run(held.state, event({ kind: "session_idle" }));
    expect(released.effects).toEqual([
      {
        kind: "prompt",
        runId: "run_2",
        conversation: null,
        text: "Add a README section.",
        model: MODEL,
        effort: null,
        turnBase: null,
        attachments: [],
        messageId: "msg_9",
        imageInput: false,
      },
    ]);
    expect(released.state.pendingStart).toBeNull();
    expect(released.state.run).toMatchObject({
      kind: "active",
      runId: "run_2",
      phase: "prompting",
    });
  });

  it("with no model held: wrong_state", () => {
    const state: AgentState = { ...ready(), model: { kind: "none" } };
    expect(run(state, frame(runStart())).effects[0]).toEqual({
      kind: "ack",
      ref: { commandId: "cmd_start" },
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
  });

  it("a NEW commandId carrying a messageId the last run already prompted: duplicate", () => {
    const finished = run(running(), event({ kind: "session_idle" })).state;
    const result = run(
      finished,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_1" })),
    );
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_start_2" },
        outcome: { kind: "rejected", reason: "duplicate" },
      },
    ]);
  });

  it("continuesRunId naming the last run reuses its OpenCode session", () => {
    const finished = run(running(), event({ kind: "session_idle" })).state;
    const result = run(
      finished,
      frame(
        runStart({
          commandId: "cmd_start_2",
          runId: "run_2",
          messageId: "msg_2",
          continuesRunId: "run_1",
        }),
      ),
    );
    expect(result.effects[1]).toEqual({
      kind: "prompt",
      runId: "run_2",
      conversation: "ses_1",
      text: "Add a README section.",
      model: MODEL,
      effort: null,
      turnBase: null,
      attachments: [],
      messageId: "msg_2",
      imageInput: false,
    });
  });

  it("continuesRunId naming some other run gets a fresh session", () => {
    const finished = run(running(), event({ kind: "session_idle" })).state;
    const result = run(
      finished,
      frame(
        runStart({
          commandId: "cmd_start_2",
          runId: "run_2",
          messageId: "msg_2",
          continuesRunId: "run_0",
        }),
      ),
    );
    expect(result.effects[1]).toMatchObject({ kind: "prompt", conversation: null });
  });
});

describe("prompt_settled", () => {
  it("held: the run is running and run.started is emitted for a repo-less session", () => {
    const started = run(ready(), frame(runStart())).state;
    const result = run(started, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    });
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "run.started",
          runId: "run_1",
          payload: { baseSha: EMPTY_TREE_SHA, branch: NO_REPOSITORY_BRANCH, resumedFrom: null },
        },
      },
    ]);
    expect(result.state.run).toMatchObject({
      kind: "active",
      phase: "running",
      conversation: "ses_1",
    });
  });

  it("held with a repository: run.started names the branch and base, then repository.status", () => {
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
    }).state;
    state = run(state, { kind: "chown_settled", ok: true, detail: "ok" }).state;
    state = run(state, grant(modelGrant({ workspace: "repository" }))).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
    state = run(state, { kind: "runtime_event", event: { kind: "server_connected" } }).state;
    state = run(state, frame(runStart())).state;
    const result = run(state, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    });
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "run.started",
          runId: "run_1",
          payload: { baseSha: BASE_SHA, branch: "oncue/readme-1a2b", resumedFrom: null },
        },
      },
      {
        kind: "emit",
        draft: {
          type: "repository.status",
          runId: "run_1",
          payload: {
            branch: "oncue/readme-1a2b",
            headSha: HEAD_SHA,
            baseSha: BASE_SHA,
            ahead: 0,
            behind: 0,
            dirty: false,
            changedFileCount: 0,
            untrackedFileCount: 0,
            additions: 0,
            deletions: 0,
          },
        },
      },
    ]);
  });

  it("refused: run.failed at stage execution and the run is idle", () => {
    const started = run(ready(), frame(runStart())).state;
    const result = run(started, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "refused", detail: "opencode answered 500" },
    });
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "run.failed",
          runId: "run_1",
          payload: {
            stage: "execution",
            error: { category: "runtime_error", message: "opencode answered 500" },
            summary: null,
            evidence: [],
            branch: null,
            pullRequestNumber: null,
            usage: null,
            durationMs: 0,
          },
        },
      },
    ]);
    expect(result.state.run).toEqual({ kind: "idle" });
    expect(result.state.lastRun).toBeNull();
  });

  it("held after a cancel arrived first: the session is aborted and no run.started goes out", () => {
    const started = run(ready(), frame(runStart())).state;
    const cancelled = run(started, frame(cancel()));
    expect(cancelled.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel" }, outcome: { kind: "accepted" } },
    ]);
    const result = run(cancelled.state, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    });
    expect(result.effects).toEqual([{ kind: "abort", runId: "run_1", conversation: "ses_1" }]);
    expect(result.state.run).toMatchObject({ phase: "winding_down", conversation: "ses_1" });
  });

  it("refused after a cancel: the run is simply idle, since the object committed run.cancelled", () => {
    const started = run(ready(), frame(runStart())).state;
    const cancelled = run(started, frame(cancel())).state;
    const result = run(cancelled, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "refused", detail: "x" },
    });
    expect(result.effects).toEqual([]);
    expect(result.state.run).toEqual({ kind: "idle" });
  });

  it("for a run that is not active: logged", () => {
    expect(
      kinds(
        run(ready(), {
          kind: "prompt_settled",
          turnBase: null,
          runId: "run_9",
          result: { kind: "held", conversation: "s" },
        }).effects,
      ),
    ).toEqual(["log"]);
  });

  it("a steer's prompt settling while running changes nothing; a refused one is logged", () => {
    const state = running();
    expect(
      run(state, {
        kind: "prompt_settled",
        turnBase: null,
        runId: "run_1",
        result: { kind: "held", conversation: "ses_1" },
      }),
    ).toEqual({ state, effects: [] });
    expect(
      kinds(
        run(state, {
          kind: "prompt_settled",
          turnBase: null,
          runId: "run_1",
          result: { kind: "refused", detail: "busy" },
        }).effects,
      ),
    ).toEqual(["log"]);
  });
});

describe("composer attachments reach the prompt", () => {
  const FETCH = {
    artifactId: "att_1",
    name: "screen.png",
    contentType: "image/png",
    byteSize: 120,
    url: "https://oncue.example/api/sessions/sess_1/attachments/att_1/content",
    token: "one-time",
  };

  it("a run.start's attachments and the model's image support ride on its prompt", () => {
    const base = ready();
    const model = base.model as Extract<AgentState["model"], { kind: "held" }>;
    const state: AgentState = {
      ...base,
      model: {
        ...model,
        modelSpec: {
          name: "Claude Opus 5.5",
          contextWindow: 1_000_000,
          maxOutput: 128_000,
          effortLevels: null,
          imageInput: true,
        },
      },
    };
    const result = run(state, frame({ ...runStart(), attachments: [FETCH] }));
    expect(result.effects[1]).toMatchObject({
      kind: "prompt",
      attachments: [FETCH],
      messageId: "msg_1",
      imageInput: true,
    });
  });

  it("a steer's attachments ride on its prompt", () => {
    const result = run(
      running(),
      frame({ ...followUp("steer_current_run"), attachments: [FETCH] }),
    );
    expect(result.effects[1]).toMatchObject({
      kind: "prompt",
      attachments: [FETCH],
      messageId: "msg_2",
      imageInput: false,
    });
  });
});

describe("run.follow_up", () => {
  it("steer while running: accepted and prompted into the same session, no event", () => {
    const result = run(running(), frame(followUp("steer_current_run")));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_follow" }, outcome: { kind: "accepted" } },
      {
        kind: "prompt",
        runId: "run_1",
        conversation: "ses_1",
        text: "Also update the changelog.",
        model: MODEL,
        effort: null,
        turnBase: null,
        attachments: [],
        messageId: "msg_2",
        imageInput: false,
      },
    ]);
    expect(activeRun(result.state).promptedMessageIds).toEqual(["msg_1", "msg_2"]);
  });

  it("steer with a messageId already prompted: duplicate", () => {
    const once = run(running(), frame(followUp("steer_current_run"))).state;
    const result = run(once, frame(followUp("steer_current_run", "msg_2", "cmd_follow_2")));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_follow_2" },
        outcome: { kind: "rejected", reason: "duplicate" },
      },
    ]);
  });

  it("steer with no running run: wrong_state", () => {
    expect(run(ready(), frame(followUp("steer_current_run"))).effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_follow" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    const prompting = run(ready(), frame(runStart())).state;
    expect(run(prompting, frame(followUp("steer_current_run"))).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
  });

  it("run_next: accepted and nothing else; the object holds it", () => {
    expect(run(ready(), frame(followUp("run_next")))).toMatchObject({
      effects: [{ kind: "ack", ref: { commandId: "cmd_follow" }, outcome: { kind: "accepted" } }],
    });
    expect(run(running(), frame(followUp("run_next"))).effects).toHaveLength(1);
  });

  it("before the runtime is ready: no_runtime", () => {
    expect(run(initial(), frame(followUp("run_next"))).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "no_runtime" },
    });
  });
});

describe("run.cancel", () => {
  it("a start held for a run's wind-down is dropped by its own cancel, and the wind-down releases nothing", () => {
    const cancelled = run(running(), frame(cancel())).state;
    const held = run(
      cancelled,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    ).state;
    const second = run(held, frame(cancel("cmd_cancel_2", "run_2")));
    expect(second.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel_2" }, outcome: { kind: "accepted" } },
    ]);
    expect(second.state.pendingStart).toBeNull();
    // The run still winding down is the other one, and goes on doing so.
    expect(activeRun(second.state)).toMatchObject({ runId: "run_1", phase: "winding_down" });
    const idle = run(second.state, event({ kind: "session_idle" }));
    expect(idle.effects).toEqual([]);
    expect(idle.state.run).toEqual({ kind: "idle" });
  });

  it("a cancel of the run winding down leaves the start held behind it alone", () => {
    const cancelled = run(running(), frame(cancel())).state;
    const held = run(
      cancelled,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    ).state;
    const again = run(held, frame(cancel("cmd_cancel_2", "run_1")));
    expect(again.effects[0]).toMatchObject({ kind: "ack", outcome: { kind: "accepted" } });
    expect(again.state.pendingStart?.runId).toBe("run_2");
  });

  it("a cancel naming a run the bridge neither holds nor works on is refused, and the working run goes on", () => {
    const working = running();
    const result = run(working, frame(cancel("cmd_cancel_old", "run_old")));
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_cancel_old" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(result.state.run).toEqual(working.run);
  });

  it("while running: accepted, winding down, abort; no run.cancelled event", () => {
    const result = run(running(), frame(cancel()));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel" }, outcome: { kind: "accepted" } },
      { kind: "abort", runId: "run_1", conversation: "ses_1" },
    ]);
    expect(result.state.run).toMatchObject({
      phase: "winding_down",
      windDown: "cancelled_by_object",
    });
  });

  it("already winding down: accepted, idempotent", () => {
    const winding = run(running(), frame(cancel())).state;
    const result = run(winding, frame(cancel("cmd_cancel_2")));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel_2" }, outcome: { kind: "accepted" } },
    ]);
    expect(result.state.run).toEqual(winding.run);
  });

  it("with no run: wrong_state", () => {
    expect(run(ready(), frame(cancel())).effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_cancel" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
  });

  it("then abort_settled changes nothing: the idle that follows ends the run", () => {
    const winding = run(running(), frame(cancel())).state;
    expect(
      run(winding, { kind: "abort_settled", runId: "run_1", conversation: "ses_1", ok: true }),
    ).toEqual({
      state: winding,
      effects: [],
    });
  });

  it("the abort's own error is suppressed and the idle ends the run without a terminal event", () => {
    const winding = run(running(), frame(cancel())).state;
    const errored = run(
      winding,
      event({
        kind: "session_error",
        name: "MessageAbortedError",
        message: "aborted",
        status: null,
      }),
    );
    expect(errored.effects).toEqual([]);
    const idle = run(errored.state, event({ kind: "session_idle" }));
    expect(idle.effects).toEqual([]);
    expect(idle.state.run).toEqual({ kind: "idle" });
    expect(idle.state.lastRun).toEqual({
      runId: "run_1",
      conversation: "ses_1",
      promptedMessageIds: ["msg_1"],
      commitSubject: "Add a README section.",
      verification: "none",
    });
  });

  it("an unexpected error while winding down is logged, not reported", () => {
    const winding = run(running(), frame(cancel())).state;
    expect(
      kinds(
        run(
          winding,
          event({ kind: "session_error", name: "UnknownError", message: "x", status: null }),
        ).effects,
      ),
    ).toEqual(["log"]);
  });

  it("tool parts still settle while winding down, so the timeline closes them", () => {
    const withTool = run(
      running(),
      event({
        kind: "tool_part",
        messageId: "m1",
        part: {
          callId: "t1",
          tool: "bash",
          status: "running",
          title: "sleep",
          input: {},
          output: null,
          error: null,
          exitCode: null,
          startedAtMs: 1,
          endedAtMs: null,
        },
      }),
    ).state;
    const winding = run(withTool, frame(cancel())).state;
    const settled = run(
      winding,
      event({
        kind: "tool_part",
        messageId: "m1",
        part: {
          callId: "t1",
          tool: "bash",
          status: "error",
          title: "sleep",
          input: {},
          output: null,
          error: "Tool execution aborted",
          exitCode: null,
          startedAtMs: 1,
          endedAtMs: 2,
        },
      }),
    );
    expect(emitted(settled.effects)).toEqual(["tool.failed"]);
    expect(activeRun(settled.state).toolsRun).toBe(1);
  });
});

describe("runtime.shutdown", () => {
  it("with OpenCode up and a run active: ack, abort, SIGTERM; the run winds down with no run event of its own; the exit closes the link", () => {
    const result = run(running(), frame(shutdown()));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_shutdown" }, outcome: { kind: "accepted" } },
      { kind: "abort", runId: "run_1", conversation: "ses_1" },
      { kind: "signal_runtime", signal: "SIGTERM" },
    ]);
    expect(result.state.stopping).toBe(true);
    expect(result.state.run).toMatchObject({
      phase: "winding_down",
      windDown: "cancelled_by_object",
    });

    const exited = run(result.state, { kind: "runtime_exited", code: 0, signal: null });
    expect(kinds(exited.effects)).toEqual(["emit", "close_link"]);
    expect(exited.effects[0]).toMatchObject({
      draft: {
        type: "runtime.disconnected",
        payload: { reason: "shutdown_requested", exitCode: 0 },
      },
    });
    expect(exited.state.run).toEqual({ kind: "idle" });
  });

  it("after a shutdown was accepted, run commands are no_runtime: the generation raced the shutdown", () => {
    const stopping = run(running(), frame(shutdown())).state;
    const result = run(
      stopping,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    );
    expect(result.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_start_2" },
        outcome: { kind: "rejected", reason: "no_runtime" },
      },
    ]);
    expect(result.state.pendingStart).toBeNull();
  });

  it("after a cancel already wound the run down: no second abort", () => {
    const winding = run(running(), frame(cancel())).state;
    const result = run(winding, frame(shutdown()));
    expect(kinds(result.effects)).toEqual(["ack", "signal_runtime"]);
    expect(result.state.run).toEqual(winding.run);
  });

  it("a pending start held before the shutdown is dropped by it", () => {
    const winding = run(running(), frame(cancel())).state;
    const held = run(
      winding,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    ).state;
    expect(held.pendingStart).not.toBeNull();
    expect(run(held, frame(shutdown())).state.pendingStart).toBeNull();
  });

  it("with no runtime: ack and close the link now", () => {
    expect(run(initial(), frame(shutdown())).effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_shutdown" }, outcome: { kind: "accepted" } },
      { kind: "close_link" },
    ]);
  });

  it("is never no_runtime and is replayed on redelivery", () => {
    const stopped = run(initial(), frame(shutdown())).state;
    expect(run(stopped, frame(shutdown()))).toEqual({
      state: stopped,
      effects: [{ kind: "ack", ref: { commandId: "cmd_shutdown" }, outcome: { kind: "accepted" } }],
    });
  });

  it("a start that fails while stopping still closes the link", () => {
    const starting = runFirstGrant(grant(modelGrant())).state;
    const stopping = run(starting, frame(shutdown())).state;
    expect(
      kinds(
        run(stopping, { kind: "runtime_started", result: { kind: "failed", detail: "x" } }).effects,
      ),
    ).toEqual(["emit", "close_link"]);
  });
});

describe("push grants", () => {
  it("with the workspace ready: accepted, coordinates kept, the token handed to the holder and nowhere else", () => {
    const result = run(workspaceReady(), grant(pushGrant()));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { grantId: "grant_push" }, outcome: { kind: "accepted" } },
      {
        kind: "hold_push_token",
        grantId: "grant_push",
        token: PUSH_TOKEN,
        cloneUrl: "https://github.com/acme/test-repo.git",
        ref: "refs/heads/oncue/readme-1a2b",
        purpose: "publish",
      },
    ]);
    expect(result.state.pushGrant).toEqual({
      grantId: "grant_push",
      ref: "refs/heads/oncue/readme-1a2b",
      purpose: "publish",
      repository: {
        fullName: "acme/test-repo",
        cloneUrl: "https://github.com/acme/test-repo.git",
      },
    });
    expect(result.state.durableHead).toBe(HEAD_SHA);
  });

  it("after a rename, a publish grant naming the branch's former name moves the workspace to the new one", () => {
    const renamed = run(
      workspaceReady(),
      grant(
        pushGrant({
          ref: "refs/heads/oncue/login-fix-1a2b",
          formerBranches: ["oncue/readme-1a2b"],
        }),
      ),
    );
    expect(renamed.state.workspace).toMatchObject({ taskBranch: "oncue/login-fix-1a2b" });
    expect(kinds(renamed.effects)).toEqual(["ack", "hold_push_token"]);
  });

  it("moves no workspace for a checkpoint grant, a grant without the former name, or one naming another branch", () => {
    const at = (overrides: Partial<PushGrantFrame>) =>
      run(workspaceReady(), grant(pushGrant(overrides))).state.workspace;
    // A checkpoint grant never names the branch.
    expect(
      at({
        ref: "refs/oncue/checkpoints/sess_1",
        purpose: "checkpoint",
        formerBranches: ["oncue/readme-1a2b"],
      }),
    ).toMatchObject({ taskBranch: "oncue/readme-1a2b" });
    // The bridge's own name is not one the object says it renamed.
    expect(
      at({ ref: "refs/heads/oncue/login-fix-1a2b", formerBranches: ["oncue/other-0000"] }),
    ).toMatchObject({ taskBranch: "oncue/readme-1a2b" });
    expect(at({ ref: "refs/heads/oncue/login-fix-1a2b" })).toMatchObject({
      taskBranch: "oncue/readme-1a2b",
    });
  });

  it("a second push grant replaces the first: rotation", () => {
    const held = run(workspaceReady(), grant(pushGrant())).state;
    const result = run(held, grant(pushGrant({ grantId: "grant_push_2", token: "ghs_rotated" })));
    expect(kinds(result.effects)).toEqual(["ack", "hold_push_token"]);
    expect(result.state.pushGrant?.grantId).toBe("grant_push_2");
  });

  it("while the clone is still running: wrong_state", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    expect(run(cloning, grant(pushGrant())).effects[0]).toEqual({
      kind: "ack",
      ref: { grantId: "grant_push" },
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
  });
});

describe("checkpoint.create", () => {
  it("with the workspace ready and the runtime not yet ready: accepted, the checkpoint effect names the durable head and the held grant", () => {
    const held = run(workspaceReady(), grant(pushGrant())).state;
    expect(held.runtime.kind).toBe("starting");
    const result = run(held, frame(checkpointCreate("idle")));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_checkpoint" }, outcome: { kind: "accepted" } },
      {
        kind: "checkpoint",
        checkpointId: "id_1",
        reason: "idle",
        message: null,
        durableHeadSha: HEAD_SHA,
        branchHeadSha: HEAD_SHA,
        parentSha: HEAD_SHA,
        sessionBranch: "oncue/readme-1a2b",
        cloneBranch: "oncue/readme-1a2b",
        pushGrantId: "grant_push",
        sessionBaseSha: null,
        author: null,
        checkpointRef: null,
        extraParents: [],
      },
    ]);
    expect(result.state.checkpoint).toEqual({
      kind: "running",
      commandId: "cmd_checkpoint",
      checkpointId: "id_1",
      reason: "idle",
      runId: null,
      startedAtMs: 50_000,
      publish: null,
      pushedBranch: "oncue/readme-1a2b",
    });
    expect(result.state.pushGrant).toBeNull();
  });

  it("with no push grant held: the effect names no grant", () => {
    const result = run(repositoryReady(), frame(checkpointCreate("user_requested")));
    expect(result.effects[1]).toMatchObject({ kind: "checkpoint", pushGrantId: null });
  });

  it("with a run active: the run winds down as on shutdown, with an abort and no run event", () => {
    const result = run(repositoryRunning(), frame(checkpointCreate("lifetime_ceiling")));
    expect(kinds(result.effects)).toEqual(["ack", "abort", "checkpoint"]);
    expect(result.state.run).toMatchObject({
      phase: "winding_down",
      windDown: "cancelled_by_object",
    });
    expect(result.state.checkpoint).toMatchObject({ kind: "running", runId: "run_1" });
  });

  it("with a run already winding down: no second abort", () => {
    const winding = run(repositoryRunning(), frame(cancel())).state;
    const result = run(winding, frame(checkpointCreate()));
    expect(kinds(result.effects)).toEqual(["ack", "checkpoint"]);
  });

  it("with a run a rejected key has just paused: accepted, charged to that run, with no second abort and no run event", () => {
    // The object stops the sandbox as soon as it stores this pause, so its
    // checkpoint arrives while the paused turn is still winding down.
    const paused = run(repositoryRunning(), {
      kind: "model_failure",
      failure: { category: "authentication_failed", message: "bad key" },
    }).state;
    const result = run(paused, frame(checkpointCreate("idle")));
    expect(kinds(result.effects)).toEqual(["ack", "checkpoint"]);
    expect(result.effects[0]).toEqual({
      kind: "ack",
      ref: { commandId: "cmd_checkpoint" },
      outcome: { kind: "accepted" },
    });
    expect(result.state.run).toMatchObject({
      phase: "winding_down",
      windDown: "paused_model_failure",
    });
    expect(result.state.checkpoint).toMatchObject({
      kind: "running",
      reason: "idle",
      runId: "run_1",
    });
  });

  it("before the workspace is ready, with no repository, or on a failed clone: wrong_state", () => {
    for (const state of [
      initial(),
      ready(),
      run(initial(), grant(gitGrant())).state,
      run(run(initial(), grant(gitGrant())).state, {
        kind: "clone_settled",
        grantId: "grant_git",
        result: { kind: "failed", category: "restore", detail: "apply_failed" },
      }).state,
    ]) {
      expect(run(state, frame(checkpointCreate())).effects).toEqual([
        {
          kind: "ack",
          ref: { commandId: "cmd_checkpoint" },
          outcome: { kind: "rejected", reason: "wrong_state" },
        },
      ]);
    }
  });

  it("while a checkpoint is running or uploading: wrong_state, and the first is unchanged", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate())).state;
    const second = run(running, frame(checkpointCreate("idle", "cmd_checkpoint_2")));
    expect(second.effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_checkpoint_2" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
    expect(second.state.checkpoint).toEqual(running.checkpoint);
    const uploading = run(
      running,
      settled(running, {
        kind: "bundled",
        headSha: "e".repeat(40),
        byteSize: 12,
        push: "no_grant",
      }),
    ).state;
    expect(uploading.checkpoint.kind).toBe("uploading");
    expect(run(uploading, frame(checkpointCreate("idle", "cmd_checkpoint_3"))).effects[0]).toEqual({
      kind: "ack",
      ref: { commandId: "cmd_checkpoint_3" },
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
  });

  it("is replayed on redelivery without a second checkpoint", () => {
    const running = run(repositoryReady(), frame(checkpointCreate())).state;
    expect(run(running, frame(checkpointCreate()))).toEqual({
      state: running,
      effects: [
        { kind: "ack", ref: { commandId: "cmd_checkpoint" }, outcome: { kind: "accepted" } },
      ],
    });
  });
});

describe("checkpoint_settled", () => {
  const NEW_HEAD = "e".repeat(40);

  it("pushed: the durable head moves, repository.checkpointed then sandbox.checkpointed as branch_push, idle", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("idle"))).state;
    const result = run(running, settled(running, { kind: "pushed", headSha: NEW_HEAD }));
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "repository.checkpointed",
          runId: "run_1",
          payload: {
            checkpointId: "id_1",
            kind: "branch_push",
            headSha: NEW_HEAD,
            bundle: null,
            reason: "idle_shutdown",
            pushed: true,
          },
        },
      },
      {
        kind: "emit",
        draft: {
          type: "sandbox.checkpointed",
          runId: null,
          payload: {
            checkpointId: "id_1",
            kind: "branch_push",
            headSha: NEW_HEAD,
            bundle: null,
            reason: "idle",
            durationMs: 0,
          },
        },
      },
    ]);
    expect(result.state.durableHead).toBe(NEW_HEAD);
    expect(result.state.branchHead).toBe(NEW_HEAD);
    expect(result.state.checkpoint).toEqual({ kind: "idle" });
  });

  it("the next checkpoint is parented on the pushed head", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("idle"))).state;
    const idle = run(running, settled(running, { kind: "pushed", headSha: NEW_HEAD })).state;
    const next = run(idle, frame(checkpointCreate("idle", "cmd_checkpoint_2")));
    expect(next.effects[1]).toMatchObject({ kind: "checkpoint", parentSha: NEW_HEAD });
  });

  it("unchanged: branch_push naming the parent, the durable head unmoved", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("pause"))).state;
    const result = run(running, settled(running, { kind: "unchanged", headSha: HEAD_SHA }));
    expect(emitted(result.effects)).toEqual(["repository.checkpointed", "sandbox.checkpointed"]);
    // It says it pushed nothing: the head was already where the branch is.
    expect(result.effects[0]).toMatchObject({
      draft: {
        payload: { kind: "branch_push", headSha: HEAD_SHA, reason: "pause", pushed: false },
      },
    });
    expect(result.state.durableHead).toBe(HEAD_SHA);
    expect(result.state.branchHead).toBe(HEAD_SHA);
  });

  describe("work the hidden ref holds and the branch does not (record 07)", () => {
    const SAVED = "9".repeat(40);
    const HIDDEN = "refs/oncue/checkpoints/sess_1";

    /** The agent's commit saved at the hidden ref as it stands: the checkpoint is the chain's tip. */
    function savedOffBranch(): AgentState {
      const granted = run(
        repositoryRunning(),
        grant(pushGrant({ ref: HIDDEN, purpose: "checkpoint" })),
      ).state;
      const started = run(granted, frame(checkpointCreate("idle"))).state;
      return run(
        started,
        settled(started, {
          kind: "checkpoint_saved",
          headSha: SAVED,
          chainSha: SAVED,
          ref: HIDDEN,
        }),
      ).state;
    }

    const checkpointEffect = (effects: readonly AgentEffect[]) =>
      effects.find((entry) => entry.kind === "checkpoint");
    const repositoryReport = (effects: readonly AgentEffect[]) =>
      effects.flatMap((entry) =>
        entry.kind === "emit" && entry.draft.type === "repository.checkpointed"
          ? [entry.draft.payload]
          : [],
      )[0];

    it("a save at the hidden ref moves the durable head and leaves the branch's where it was", () => {
      expect(savedOffBranch()).toMatchObject({
        durableHead: SAVED,
        checkpointSha: SAVED,
        chainTip: SAVED,
        branchHead: HEAD_SHA,
      });
    });

    it("a push is then measured from the branch's head, so the saved commit is still sent", () => {
      const held = run(savedOffBranch(), grant(pushGrant({ grantId: "grant_publish" }))).state;
      const started = run(held, frame(checkpointCreate("user_requested", "cmd_publish")));
      expect(checkpointEffect(started.effects)).toMatchObject({
        durableHeadSha: SAVED,
        branchHeadSha: HEAD_SHA,
        parentSha: SAVED,
        checkpointRef: null,
      });
      const pushed = run(started.state, settled(started.state, { kind: "pushed", headSha: SAVED }));
      expect(repositoryReport(pushed.effects)).toMatchObject({
        kind: "branch_push",
        headSha: SAVED,
        pushed: true,
      });
      expect(pushed.state).toMatchObject({ branchHead: SAVED, durableHead: SAVED, chainTip: null });
    });

    it("an unchanged head only the hidden ref holds is reported as that checkpoint, never as a push", () => {
      // No grant came, so nothing could be sent, and the tree has not changed since the save.
      const started = run(savedOffBranch(), frame(checkpointCreate("idle", "cmd_again"))).state;
      const result = run(started, settled(started, { kind: "unchanged", headSha: SAVED }));
      const report = repositoryReport(result.effects);
      expect(report).toMatchObject({
        kind: "checkpoint_ref",
        headSha: SAVED,
        chainSha: SAVED,
        ref: HIDDEN,
      });
      expect(report).not.toHaveProperty("pushed");
      expect(result.state).toMatchObject({ branchHead: HEAD_SHA, durableHead: SAVED });
    });

    it("names the checkpoint itself as the chain's tip when no chain is held", () => {
      const started = run(
        { ...savedOffBranch(), chainTip: null },
        frame(checkpointCreate("idle", "cmd_again")),
      ).state;
      const result = run(started, settled(started, { kind: "unchanged", headSha: SAVED }));
      expect(repositoryReport(result.effects)).toMatchObject({
        kind: "checkpoint_ref",
        chainSha: SAVED,
      });
    });

    it("an unchanged head the branch holds too is a push report that pushed nothing", () => {
      const pushedToo: AgentState = { ...savedOffBranch(), branchHead: SAVED };
      const started = run(pushedToo, frame(checkpointCreate("idle", "cmd_again"))).state;
      const result = run(started, settled(started, { kind: "unchanged", headSha: SAVED }));
      expect(repositoryReport(result.effects)).toMatchObject({
        kind: "branch_push",
        headSha: SAVED,
        pushed: false,
      });
    });

    const landed = (result: Partial<Extract<CloneOutcome, { kind: "cloned" }>>) => {
      const cloning = run(initial(), grant(gitGrant())).state;
      return run(cloning, {
        kind: "clone_settled",
        grantId: "grant_git",
        result: { kind: "cloned", headSha: SAVED, project: PROJECT, install: null, ...result },
      }).state;
    };

    it("a clone that landed on the checkpoint knows the branch only as its own clone found it", () => {
      // The base branch was cloned: the task branch holds nothing past where the session began.
      expect(landed({ chainSha: HEAD_SHA })).toMatchObject({
        durableHead: SAVED,
        branchHead: BASE_SHA,
      });
      // The task branch was cloned, and this was its tip.
      expect(landed({ chainSha: HEAD_SHA, branchSha: NEW_HEAD })).toMatchObject({
        durableHead: SAVED,
        branchHead: NEW_HEAD,
      });
      // No checkpoint: the clone's head is the branch's.
      expect(landed({})).toMatchObject({ durableHead: SAVED, branchHead: SAVED });
    });

    it("falls back to the durable head for a state that names no branch head", () => {
      const started = run(
        { ...repositoryReady(), branchHead: null },
        frame(checkpointCreate("idle")),
      );
      expect(checkpointEffect(started.effects)).toMatchObject({
        durableHeadSha: HEAD_SHA,
        branchHeadSha: HEAD_SHA,
      });
    });
  });

  it("a stop's checkpoint withheld for a secret leaves a durable warning on the run, naming the file", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("cancel"))).state;
    const result = run(
      running,
      settled(running, {
        kind: "committed_only",
        headSha: NEW_HEAD,
        push: "secret_in_changes",
        secretPaths: [".env"],
      }),
    );
    expect(emitted(result.effects)).toEqual([
      "git.push.failed",
      "repository.checkpointed",
      "sandbox.checkpointed",
    ]);
    expect(result.effects[0]).toMatchObject({
      draft: {
        runId: "run_1",
        payload: {
          category: "secret_in_changes",
          headSha: NEW_HEAD,
          message: expect.stringContaining(".env"),
          retryable: false,
        },
      },
    });
  });

  it("committed_only: both events as local_commit with no bundle", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("cancel"))).state;
    const result = run(
      running,
      settled(running, { kind: "committed_only", headSha: NEW_HEAD, push: "no_grant" }),
    );
    expect(
      result.effects.map((effect) => (effect.kind === "emit" ? effect.draft.payload : effect)),
    ).toEqual([
      expect.objectContaining({
        kind: "local_commit",
        headSha: NEW_HEAD,
        bundle: null,
        reason: "user_requested",
      }),
      expect.objectContaining({
        kind: "local_commit",
        headSha: NEW_HEAD,
        bundle: null,
        reason: "cancel",
      }),
    ]);
    expect(result.state.durableHead).toBe(HEAD_SHA);
  });

  it("bundled with a run to charge: artifact.uploading on that run, the checkpoint uploading, the patch staged by id", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("idle"))).state;
    const result = run(
      running,
      settled(running, { kind: "bundled", headSha: NEW_HEAD, byteSize: 512, push: "no_grant" }),
    );
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "artifact.uploading",
          runId: "run_1",
          payload: {
            artifactId: "id_1",
            kind: "patch",
            contentType: "text/x-diff",
            declaredBytes: 512,
            producer: "checkpoint",
          },
        },
      },
      {
        kind: "stage_upload",
        artifactId: "id_1",
        source: { kind: "checkpoint", checkpointId: "id_1" },
      },
    ]);
    expect(result.state.checkpoint).toEqual({
      kind: "uploading",
      checkpointId: "id_1",
      reason: "idle",
      runId: "run_1",
      startedAtMs: 50_000,
      headSha: NEW_HEAD,
      artifactId: "id_1",
      byteSize: 512,
    });
    expect(result.state.uploads).toEqual([{ artifactId: "id_1", purpose: "checkpoint" }]);
  });

  it("bundled after a run finished charges the last run", () => {
    let state = measured(run(repositoryRunning(), event({ kind: "session_idle" })).state).state;
    state = run(state, {
      kind: "check_settled",
      runId: "run_1",
      checkRunId: "id_2",
      outcome: { kind: "could_not_run", detail: "supervisor unreachable" },
    }).state;
    expect(state.run).toEqual({ kind: "idle" });
    state = run(state, frame(checkpointCreate("idle"))).state;
    const result = run(
      state,
      settled(state, { kind: "bundled", headSha: NEW_HEAD, byteSize: 5, push: "no_grant" }),
    );
    expect(result.effects[0]).toMatchObject({
      draft: { type: "artifact.uploading", runId: "run_1" },
    });
  });

  it("bundled with no run ever: reported as a local commit on the sandbox alone, nothing staged", () => {
    const running = run(workspaceReady(), frame(checkpointCreate("idle"))).state;
    const result = run(
      running,
      settled(running, { kind: "bundled", headSha: NEW_HEAD, byteSize: 5, push: "no_grant" }),
    );
    expect(kinds(result.effects)).toEqual(["log", "emit"]);
    expect(result.effects[1]).toMatchObject({
      draft: { type: "sandbox.checkpointed", payload: { kind: "local_commit", headSha: NEW_HEAD } },
    });
    expect(result.state.checkpoint).toEqual({ kind: "idle" });
    expect(result.state.uploads).toEqual([]);
  });

  it("pushed with no run ever: sandbox.checkpointed alone", () => {
    const running = run(workspaceReady(), frame(checkpointCreate("idle"))).state;
    const result = run(running, settled(running, { kind: "pushed", headSha: NEW_HEAD }));
    expect(emitted(result.effects)).toEqual(["sandbox.checkpointed"]);
    expect(result.state.durableHead).toBe(NEW_HEAD);
  });

  it("under a checkpoint grant: saves to the hidden ref, keeps the chain, and reports where (record 07)", () => {
    const granted = run(
      repositoryRunning(),
      grant(pushGrant({ ref: "refs/oncue/checkpoints/sess_1", purpose: "checkpoint" })),
    ).state;
    const started = run(granted, frame(checkpointCreate("idle")));
    const effect = started.effects.find((entry) => entry.kind === "checkpoint");
    expect(effect).toMatchObject({
      checkpointRef: { sessionId: granted.sessionId, previousSha: null },
      message: null,
    });
    expect(started.state.checkpoint).toMatchObject({ publish: null, pushedBranch: null });
    const CHECKPOINT = "9".repeat(40);
    const result = run(
      started.state,
      settled(started.state, {
        kind: "checkpoint_saved",
        headSha: CHECKPOINT,
        chainSha: HEAD_SHA,
        ref: "refs/oncue/checkpoints/sess_1",
      }),
    );
    expect(result.state).toMatchObject({
      durableHead: CHECKPOINT,
      chainTip: HEAD_SHA,
      checkpointSha: CHECKPOINT,
    });
    const repository = result.effects.find(
      (entry) => entry.kind === "emit" && entry.draft.type === "repository.checkpointed",
    );
    expect(repository).toMatchObject({
      draft: {
        payload: {
          kind: "checkpoint_ref",
          headSha: CHECKPOINT,
          chainSha: HEAD_SHA,
          ref: "refs/oncue/checkpoints/sess_1",
        },
      },
    });
    // The next checkpoint keeps this one as its second parent.
    const again = run(
      run(
        result.state,
        grant(
          pushGrant({
            grantId: "grant_push_2",
            ref: "refs/oncue/checkpoints/sess_1",
            purpose: "checkpoint",
          }),
        ),
      ).state,
      frame(checkpointCreate("idle", "cmd_checkpoint_2")),
    );
    expect(again.effects.find((entry) => entry.kind === "checkpoint")).toMatchObject({
      checkpointRef: { previousSha: CHECKPOINT },
      parentSha: HEAD_SHA,
      durableHeadSha: CHECKPOINT,
    });
  });

  it("a clone that landed on a hidden-ref checkpoint resumes the chain at its tip", () => {
    const CHECKPOINT = "9".repeat(40);
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: {
        kind: "cloned",
        headSha: CHECKPOINT,
        chainSha: HEAD_SHA,
        project: PROJECT,
        install: null,
      },
    }).state;
    expect(state).toMatchObject({
      durableHead: CHECKPOINT,
      chainTip: HEAD_SHA,
      checkpointSha: CHECKPOINT,
    });
  });

  it("failed: logged, idle, and said durably so the stop need not wait out its deadline", () => {
    // A file only the agent can read makes `git add` fail; the failure must
    // be reported rather than leaving the object waiting.
    const running = run(repositoryRunning(), frame(checkpointCreate("idle"))).state;
    const result = run(running, settled(running, { kind: "failed", detail: "add_failed" }));
    expect(kinds(result.effects)).toEqual(["log", "emit"]);
    expect(emitted(result.effects)).toEqual(["sandbox.checkpoint_failed"]);
    const payload = result.effects.flatMap((effect) =>
      effect.kind === "emit" ? [effect.draft.payload] : [],
    )[0];
    expect(payload).toMatchObject({ reason: "idle", failure: "add_failed" });
    expect(result.state.checkpoint).toEqual({ kind: "idle" });
  });

  it("for a checkpoint that is not running: logged", () => {
    const result = run(repositoryReady(), {
      kind: "checkpoint_settled",
      diff: null,
      commit: null,
      checkpointId: "ckpt_stale",
      result: { kind: "pushed", headSha: NEW_HEAD },
    });
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state).toEqual(repositoryReady());
  });

  it.each(
    Object.entries(CHECKPOINT_REASONS) as [
      CheckpointReason,
      (typeof CHECKPOINT_REASONS)[CheckpointReason],
    ][],
  )("reason %s maps to the repository and sandbox reasons %j", (reason, expected) => {
    const running = run(repositoryRunning(), frame(checkpointCreate(reason))).state;
    const result = run(running, settled(running, { kind: "pushed", headSha: NEW_HEAD }));
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { reason: expected.repository } },
    });
    expect(result.effects[1]).toMatchObject({ draft: { payload: { reason: expected.sandbox } } });
  });

  it("the reason table is exactly the spec's five rows", () => {
    expect(CHECKPOINT_REASONS).toEqual({
      idle: { repository: "idle_shutdown", sandbox: "idle" },
      lifetime_ceiling: { repository: "pre_replacement", sandbox: "lifetime_ceiling" },
      user_requested: { repository: "user_requested", sandbox: "user" },
      pause: { repository: "pause", sandbox: "pause" },
      cancel: { repository: "user_requested", sandbox: "cancel" },
    });
  });
});

describe("upload grants and upload_settled", () => {
  const NEW_HEAD = "e".repeat(40);

  function uploading(): AgentState {
    const running = run(repositoryRunning(), frame(checkpointCreate("idle"))).state;
    return run(
      running,
      settled(running, { kind: "bundled", headSha: NEW_HEAD, byteSize: 512, push: "no_grant" }),
    ).state;
  }

  it("an upload grant for the declared artifact: accepted, the upload effect carries the token and nothing else does", () => {
    const result = run(uploading(), grant(uploadGrant({ artifactId: "id_1" })));
    expect(result.effects).toEqual([
      { kind: "ack", ref: { grantId: "grant_upload" }, outcome: { kind: "accepted" } },
      {
        kind: "upload",
        artifactId: "id_1",
        url: "https://oncue.example/artifacts/art_1",
        token: UPLOAD_TOKEN,
        maxBytes: 25 * 1024 * 1024,
      },
    ]);
  });

  it("an upload grant for an artifact never declared: wrong_state", () => {
    expect(run(uploading(), grant(uploadGrant({ artifactId: "art_other" }))).effects).toEqual([
      {
        kind: "ack",
        ref: { grantId: "grant_upload" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
  });

  it("settled ok: patch_bundle with the artifact ref on both events, idle, the upload forgotten", () => {
    const result = run(uploading(), { kind: "upload_settled", artifactId: "id_1", ok: true });
    const bundle = {
      artifactId: "id_1",
      kind: "patch",
      contentType: "text/x-diff",
      byteSize: 512,
      label: "Checkpoint patch bundle",
    };
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "repository.checkpointed",
          runId: "run_1",
          payload: {
            checkpointId: "id_1",
            kind: "patch_bundle",
            headSha: NEW_HEAD,
            bundle,
            reason: "idle_shutdown",
          },
        },
      },
      {
        kind: "emit",
        draft: {
          type: "sandbox.checkpointed",
          runId: null,
          payload: {
            checkpointId: "id_1",
            kind: "patch_bundle",
            headSha: NEW_HEAD,
            bundle,
            reason: "idle",
            durationMs: 0,
          },
        },
      },
    ]);
    expect(result.state.checkpoint).toEqual({ kind: "idle" });
    expect(result.state.uploads).toEqual([]);
    expect(result.state.durableHead).toBe(HEAD_SHA);
  });

  it("settled failed: local_commit with no bundle, idle, the upload forgotten", () => {
    const result = run(uploading(), { kind: "upload_settled", artifactId: "id_1", ok: false });
    expect(emitted(result.effects)).toEqual(["repository.checkpointed", "sandbox.checkpointed"]);
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { kind: "local_commit", headSha: NEW_HEAD, bundle: null } },
    });
    expect(result.state.checkpoint).toEqual({ kind: "idle" });
    expect(result.state.uploads).toEqual([]);
  });

  it("settled for an artifact never declared: logged", () => {
    const result = run(uploading(), { kind: "upload_settled", artifactId: "art_x", ok: true });
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state).toEqual(uploading());
  });
});

describe("large tool output", () => {
  const big = "x".repeat(64 * 1024);

  function completedTool(output: string, callId = "t1"): RuntimeEvent {
    return {
      kind: "tool_part",
      messageId: "m1",
      part: {
        callId,
        tool: "bash",
        status: "completed",
        title: "cat log",
        input: {},
        output,
        error: null,
        exitCode: 0,
        startedAtMs: 1,
        endedAtMs: 2,
      },
    };
  }

  it("a completed output the inline limit cut is declared as a tool_output artifact and staged", () => {
    const result = run(running(), event(completedTool(big)));
    expect(emitted(result.effects)).toEqual([
      "message.started",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "artifact.uploading",
    ]);
    expect(result.effects.at(-2)).toEqual({
      kind: "emit",
      draft: {
        type: "artifact.uploading",
        runId: "run_1",
        payload: {
          artifactId: "id_1",
          kind: "tool_output",
          contentType: "text/plain; charset=utf-8",
          declaredBytes: big.length,
          producer: "tool",
        },
      },
    });
    expect(result.effects.at(-1)).toEqual({
      kind: "stage_upload",
      artifactId: "id_1",
      source: { kind: "text", text: big },
    });
    expect(result.state.uploads).toEqual([{ artifactId: "id_1", purpose: "tool_output" }]);
    expect(JSON.stringify(result.state)).not.toContain(big.slice(0, 1024));
    expect(activeRun(result.state).toolsRun).toBe(1);
  });

  it("declares the utf-8 byte length, not the character count", () => {
    const wide = "é".repeat(40 * 1024);
    const result = run(running(), event(completedTool(wide)));
    expect(result.effects.at(-2)).toMatchObject({
      draft: { payload: { declaredBytes: 80 * 1024 } },
    });
  });

  it("an output that fits inline declares nothing", () => {
    const result = run(running(), event(completedTool("small")));
    expect(emitted(result.effects)).toEqual([
      "message.started",
      "tool.requested",
      "tool.started",
      "tool.completed",
    ]);
    expect(result.state.uploads).toEqual([]);
  });

  it("an output over the artifact ceiling keeps only its inline cut, with a log line", () => {
    const result = run(running(), event(completedTool("y".repeat(MAX_ARTIFACT_BYTES + 1))));
    expect(emitted(result.effects)).toEqual([
      "message.started",
      "tool.requested",
      "tool.started",
      "tool.completed",
    ]);
    expect(kinds(result.effects).at(-1)).toBe("log");
    expect(result.state.uploads).toEqual([]);
  });

  it("past the pending-upload bound, an output is not offered", () => {
    let state = running();
    for (let index = 0; index < UPLOADS_LIMIT; index += 1) {
      state = run(state, event(completedTool(big, `t${index}`))).state;
    }
    expect(state.uploads).toHaveLength(UPLOADS_LIMIT);
    const result = run(state, event(completedTool(big, "t_last")));
    expect(emitted(result.effects)).not.toContain("artifact.uploading");
    expect(result.state.uploads).toHaveLength(UPLOADS_LIMIT);
  });

  it("an upload grant for the staged tool output is accepted and its settle forgets it without a checkpoint event", () => {
    const staged = run(running(), event(completedTool(big))).state;
    const granted = run(staged, grant(uploadGrant({ artifactId: "id_1" })));
    expect(kinds(granted.effects)).toEqual(["ack", "upload"]);
    const done = run(granted.state, { kind: "upload_settled", artifactId: "id_1", ok: true });
    expect(done.effects).toEqual([]);
    expect(done.state.uploads).toEqual([]);
  });
});

describe("resume context on run.start", () => {
  it("is prepended to the prompt and kept out of the instruction text", () => {
    const result = run(ready(), frame(runStart({ context: "Earlier: the README was drafted." })));
    expect(result.effects[1]).toMatchObject({
      kind: "prompt",
      text: "Earlier: the README was drafted.\n\nAdd a README section.",
    });
    expect(activeRun(result.state).instructionText).toBe("Add a README section.");
  });

  it("null leaves the prompt as the instruction alone", () => {
    const result = run(ready(), frame(runStart()));
    expect(result.effects[1]).toMatchObject({ kind: "prompt", text: "Add a README section." });
  });

  it("on a checks-only start is kept for the next prompted run, and only that one", () => {
    const checks = run(
      ready(),
      frame(
        runStart({
          checksOnly: true,
          text: "Run the repository's checks.",
          context: "Earlier: the README was drafted.",
        }),
      ),
    );
    expect(kinds(checks.effects)).not.toContain("prompt");
    expect(checks.state.resumeContext).toBe("Earlier: the README was drafted.");

    const next = run(
      checks.state,
      frame(
        runStart({
          text: "Now fix the typo.",
          runId: "run_2",
          commandId: "cmd_run_2",
          messageId: "msg_run_2",
          continuesRunId: "run_1",
        }),
      ),
    );
    expect(next.effects).toContainEqual(
      expect.objectContaining({
        kind: "prompt",
        conversation: null,
        text: "Earlier: the README was drafted.\n\nNow fix the typo.",
      }),
    );
    expect(next.state.resumeContext).toBeNull();
    expect(activeRun(next.state).instructionText).toBe("Now fix the typo.");
  });

  it("a later resume's own context replaces one a checks-only start left", () => {
    const checks = run(
      ready(),
      frame(runStart({ checksOnly: true, text: "Run the repository's checks.", context: "Old." })),
    ).state;
    const next = run(
      checks,
      frame(
        runStart({
          runId: "run_2",
          commandId: "cmd_run_2",
          messageId: "msg_run_2",
          context: "New.",
        }),
      ),
    );
    expect(next.effects).toContainEqual(
      expect.objectContaining({ kind: "prompt", text: "New.\n\nAdd a README section." }),
    );
  });
});

describe("restore failures and the durable head", () => {
  it("a clone that failed at restore is a boot failure naming the category", () => {
    const cloning = run(initial(), grant(gitGrant())).state;
    const result = run(cloning, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "failed", category: "restore", detail: "apply_failed" },
    });
    expect(result.state.workspace).toEqual({ kind: "failed", detail: "apply_failed" });
    expect(result.state.durableHead).toBeNull();
    expect(result.effects[0]).toMatchObject({
      draft: {
        type: "runtime.disconnected",
        payload: { detail: "boot failed: clone (restore): apply_failed" },
      },
    });
  });

  it("a git grant carrying a restore bundle goes to the clone effect whole, and the token stays out of state", () => {
    const restore = { artifactId: "art_r", url: "https://oncue.example/r", token: RESTORE_TOKEN };
    const result = run(initial(), grant(gitGrant({ restore })));
    expect(result.effects[1]).toMatchObject({ kind: "clone", grant: { restore } });
  });
});

describe("runtime.shutdown while a checkpoint settles", () => {
  it("with no runtime: the link stays open until the checkpoint settles, then closes", () => {
    const running = run(workspaceReady(), frame(checkpointCreate("idle"))).state;
    const stopping = run({ ...running, runtime: { kind: "exited", code: 0 } }, frame(shutdown()));
    expect(stopping.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_shutdown" }, outcome: { kind: "accepted" } },
    ]);
    expect(stopping.state.stopping).toBe(true);
    const done = run(
      stopping.state,
      settled(stopping.state, { kind: "pushed", headSha: "e".repeat(40) }),
    );
    expect(kinds(done.effects)).toEqual(["emit", "close_link"]);
  });

  it("with the runtime up: the exit waits for the checkpoint, and the checkpoint waits for the exit", () => {
    const running = run(repositoryRunning(), frame(checkpointCreate("idle"))).state;
    const stopping = run(running, frame(shutdown()));
    expect(kinds(stopping.effects)).toEqual(["ack", "signal_runtime"]);
    const exited = run(stopping.state, { kind: "runtime_exited", code: 0, signal: null });
    expect(kinds(exited.effects)).toEqual(["emit"]);
    const done = run(exited.state, settled(exited.state, { kind: "unchanged", headSha: HEAD_SHA }));
    expect(kinds(done.effects)).toEqual(["emit", "emit", "close_link"]);

    const uploadingFirst = run(
      stopping.state,
      settled(stopping.state, {
        kind: "bundled",
        headSha: "e".repeat(40),
        byteSize: 3,
        push: "no_grant",
      }),
    ).state;
    const exitedWhileUploading = run(uploadingFirst, {
      kind: "runtime_exited",
      code: 0,
      signal: null,
    });
    expect(kinds(exitedWhileUploading.effects)).toEqual(["emit"]);
    const artifactId =
      uploadingFirst.checkpoint.kind === "uploading" ? uploadingFirst.checkpoint.artifactId : "";
    const uploaded = run(exitedWhileUploading.state, {
      kind: "upload_settled",
      artifactId,
      ok: false,
    });
    expect(kinds(uploaded.effects)).toEqual(["emit", "emit", "close_link"]);
  });

  it("a checkpoint failing while stopping still closes the link", () => {
    const running = run(workspaceReady(), frame(checkpointCreate("idle"))).state;
    const stopping = run(
      { ...running, runtime: { kind: "exited", code: 0 } },
      frame(shutdown()),
    ).state;
    const done = run(stopping, settled(stopping, { kind: "failed", detail: "add_failed" }));
    expect(kinds(done.effects)).toEqual(["log", "emit", "close_link"]);
    expect(emitted(done.effects)).toEqual(["sandbox.checkpoint_failed"]);
  });
});

describe("OpenCode events during a run", () => {
  it("with no active run: logged", () => {
    expect(kinds(run(ready(), event({ kind: "session_idle" })).effects)).toEqual(["log"]);
  });

  it("drafts are emitted in order with the run id, and the normalizer state advances", () => {
    const result = run(
      running(),
      event({ kind: "text_delta", messageId: "m1", partId: "p1", text: "Hi" }),
    );
    expect(emitted(result.effects)).toEqual(["message.started", "message.delta"]);
    expect(result.effects[0]).toMatchObject({ draft: { runId: "run_1" } });
    expect(activeRun(result.state).normalizer.messages.has("m1")).toBe(true);
  });

  it("assistant text is remembered for the completion summary", () => {
    const withText = run(
      running(),
      event({ kind: "text_delta", messageId: "m1", partId: "p1", text: "Added the section." }),
    ).state;
    const done = run(
      withText,
      event({
        kind: "message_completed",
        messageId: "m1",
        finish: "stop",
        usage: null,
        error: null,
      }),
    );
    expect(activeRun(done.state).lastAssistantText).toBe("Added the section.");
  });

  it("idle while running with no repository: run.completed (Done), no checks, then idle (record 14)", () => {
    const withText = run(
      running(),
      event({ kind: "text_delta", messageId: "m1", partId: "p1", text: "Added the section." }),
    ).state;
    const done = run(
      withText,
      event({
        kind: "message_completed",
        messageId: "m1",
        finish: "stop",
        usage: null,
        error: null,
      }),
    ).state;
    const result = run(done, event({ kind: "session_idle" }), ctx({ nowMs: 62_500 }));
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "run.completed",
          runId: "run_1",
          payload: {
            summary: {
              whatChanged: "Added the section.",
              why: "Requested: Add a README section.",
              verificationPerformed: DONE_VERIFICATION_TEXT,
              limitations: [],
              nextStep: null,
            },
            evidence: [],
            branch: null,
            pullRequestNumber: null,
            usage: null,
            durationMs: 12_500,
          },
        },
      },
    ]);
    expect(result.state.run).toEqual({ kind: "idle" });
    expect(result.state.lastRun).toEqual({
      runId: "run_1",
      conversation: "ses_1",
      promptedMessageIds: ["msg_1"],
      commitSubject: "Add a README section.",
      verification: "none",
    });
  });

  it("idle while prompting is ignored with a log line", () => {
    const prompting = run(ready(), frame(runStart())).state;
    const result = run(prompting, event({ kind: "session_idle" }));
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state.run).toEqual(prompting.run);
  });

  it("error while running: run.failed at stage execution with the error's name", () => {
    const result = run(
      running(),
      event({
        kind: "session_error",
        name: "ContextOverflowError",
        message: "too long",
        status: null,
      }),
    );
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "run.failed",
          runId: "run_1",
          payload: {
            stage: "execution",
            error: { category: "ContextOverflowError", message: "too long" },
            summary: null,
            evidence: [],
            branch: null,
            pullRequestNumber: null,
            usage: null,
            durationMs: 0,
          },
        },
      },
    ]);
    expect(result.state.run).toEqual({ kind: "idle" });
  });

  it("a ProviderAuthError from OpenCode pauses the run for a model failure and aborts", () => {
    const result = run(
      running(),
      event({ kind: "session_error", name: "ProviderAuthError", message: "bad key", status: null }),
    );
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "run.paused",
          runId: "run_1",
          payload: {
            reason: "model_failure",
            detail: "Model request failed: authentication_failed",
            modelFailure: { category: "authentication_failed", message: "bad key", retries: 0 },
            checkpointId: null,
          },
        },
      },
      { kind: "abort", runId: "run_1", conversation: "ses_1" },
    ]);
    expect(result.state.run).toMatchObject({
      phase: "winding_down",
      windDown: "paused_model_failure",
    });
    const idle = run(result.state, event({ kind: "session_idle" }));
    expect(idle.effects).toEqual([]);
    expect(idle.state.run).toEqual({ kind: "idle" });
  });

  it("a model failure signal while already winding down emits nothing more", () => {
    const winding = run(running(), frame(cancel())).state;
    expect(
      run(
        winding,
        event({ kind: "session_error", name: "ProviderAuthError", message: "x", status: null }),
      ).effects,
    ).toEqual([]);
  });
});

describe("model_failure from the relay", () => {
  it.each(["authentication_failed", "usage_limit_reached", "model_unavailable"] as const)(
    "%s while running pauses the run",
    (category) => {
      const result = run(running(), {
        kind: "model_failure",
        failure: { category, message: "refused" },
      });
      expect(emitted(result.effects)).toEqual(["run.paused"]);
      expect(result.effects[0]).toMatchObject({
        draft: { payload: { modelFailure: { category } } },
      });
      expect(result.effects[1]).toEqual({
        kind: "abort",
        runId: "run_1",
        conversation: "ses_1",
      });
    },
  );

  it.each([
    "temporary_service_failure",
    "rate_limited",
    "request_rejected",
    "broker_failure",
  ] as const)("%s is logged: OpenCode retries it", (category) => {
    const state = running();
    const result = run(state, { kind: "model_failure", failure: { category, message: "later" } });
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state).toEqual(state);
  });

  it("with no running run: logged", () => {
    expect(
      kinds(
        run(ready(), {
          kind: "model_failure",
          failure: { category: "authentication_failed", message: "x" },
        }).effects,
      ),
    ).toEqual(["log"]);
  });
});

describe("prompt_counts from the relay", () => {
  const counts = { systemTokens: 9_000, toolsTokens: 14_000, oncueToolsTokens: 1_900 };
  const reading = { kind: "counts", key: "0123456789abcdef", counts } as const;
  it("while running: held for the next answer, with nothing emitted", () => {
    const result = run(running(), { kind: "prompt_counts", reading });
    expect(result.effects).toEqual([]);
    expect(result.state.run.kind === "active" && result.state.run.normalizer.promptCounts).toEqual({
      kind: "counts",
      counts,
    });
  });

  it("with no running run: dropped quietly", () => {
    const state = ready();
    const result = run(state, { kind: "prompt_counts", reading });
    expect(result.effects).toEqual([]);
    expect(result.state).toEqual(state);
  });
});

describe("runtime_exited", () => {
  it("with a run running: runtime.disconnected (crashed) and run.failed; the run is idle", () => {
    const result = run(running(), { kind: "runtime_exited", code: 137, signal: "SIGKILL" });
    expect(emitted(result.effects)).toEqual(["runtime.disconnected", "run.failed"]);
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { reason: "runtime_crashed", exitCode: 137, expectReconnect: false } },
    });
    expect(result.effects[1]).toMatchObject({
      draft: { payload: { error: { category: "runtime_exited" } } },
    });
    expect(result.state.runtime).toEqual({ kind: "exited", code: 137 });
    expect(result.state.run).toEqual({ kind: "idle" });
  });

  it("with a clean exit and no run: runtime_exited and nothing else", () => {
    const result = run(ready(), { kind: "runtime_exited", code: 0, signal: null });
    expect(emitted(result.effects)).toEqual(["runtime.disconnected"]);
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { reason: "runtime_exited", exitCode: 0 } },
    });
  });

  it("while winding down: no run.failed, since the object already has the cancel", () => {
    const winding = run(running(), frame(cancel())).state;
    const result = run(winding, { kind: "runtime_exited", code: 1, signal: null });
    expect(emitted(result.effects)).toEqual(["runtime.disconnected"]);
    expect(result.state.run).toEqual({ kind: "idle" });
  });

  it("afterwards every run command is no_runtime", () => {
    const exited = run(ready(), { kind: "runtime_exited", code: 0, signal: null }).state;
    expect(run(exited, frame(runStart())).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "no_runtime" },
    });
  });

  it("drops a pending start: there is nothing left to prompt it into", () => {
    const winding = run(running(), frame(cancel())).state;
    const held = run(
      winding,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_9" })),
    ).state;
    expect(
      run(held, { kind: "runtime_exited", code: 1, signal: null }).state.pendingStart,
    ).toBeNull();
  });
});

describe("the decided ring", () => {
  it("replays the outcome an id received and forgets the oldest past its limit", () => {
    let ring: DecidedRing = { entries: [], limit: 2 };
    ring = decide(ring, "a", { kind: "accepted" });
    ring = decide(ring, "b", { kind: "rejected", reason: "wrong_state" });
    expect(replayedAck(ring, "a")).toEqual({ kind: "accepted" });
    ring = decide(ring, "c", { kind: "accepted" });
    expect(replayedAck(ring, "a")).toBeNull();
    expect(replayedAck(ring, "b")).toEqual({ kind: "rejected", reason: "wrong_state" });
    expect(replayedAck(ring, "c")).toEqual({ kind: "accepted" });
  });

  it("replays a rejection too: the same command gets the same answer", () => {
    const rejected = run(ready(), frame(cancel())).state;
    expect(run(rejected, frame(cancel())).effects).toEqual([
      {
        kind: "ack",
        ref: { commandId: "cmd_cancel" },
        outcome: { kind: "rejected", reason: "wrong_state" },
      },
    ]);
  });
});

describe("drafts", () => {
  it("runStartedDraft uses the empty tree and the placeholder branch for a repo-less session", () => {
    expect(runStartedDraft("run_1", { kind: "none" })).toEqual({
      type: "run.started",
      runId: "run_1",
      payload: { baseSha: EMPTY_TREE_SHA, branch: NO_REPOSITORY_BRANCH, resumedFrom: null },
    });
  });

  it("a prompted run names its branch and says there was no final message, with no checks however the repository is set up", () => {
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: NO_CHECKS_PROJECT, install: null },
    }).state;
    state = run(state, { kind: "chown_settled", ok: true, detail: "ok" }).state;
    state = run(state, grant(modelGrant({ workspace: "repository" }))).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
    state = run(state, event({ kind: "server_connected" })).state;
    state = run(state, frame(runStart())).state;
    state = run(state, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    }).state;

    const idle = run(state, event({ kind: "session_idle" }), ctx({ nowMs: 51_000 }));
    expect(kinds(idle.effects)).toEqual(["build_diffs"]);
    const result = measured(idle.state, ctx({ nowMs: 51_000 }));
    expect(emitted(result.effects)).toEqual(["run.completed"]);
    const draft = result.effects[0];
    expect(draft?.kind === "emit" && draft.draft.payload).toMatchObject({
      summary: { whatChanged: "The agent finished without a final message." },
      changes: "unmeasured",
      branch: "oncue/readme-1a2b",
      durationMs: 1_000,
    });
    expect(result.state.run).toEqual({ kind: "idle" });
  });
});

describe("verification", () => {
  /**
   * A checks run (record 14) in a repository with `pnpm test` resolved: the
   * run-end build settles and verification starts with check id id_1 and
   * check run id id_2. A prompted run never verifies.
   */
  function verifying(context = ctx()): StepOutcome {
    return measured(
      run(repositoryReady(), frame(runStart({ checksOnly: true })), context).state,
      context,
    );
  }

  function runCheckOf(outcome: StepOutcome): Extract<AgentEffect, { kind: "run_check" }> {
    const effect = outcome.effects.find((entry) => entry.kind === "run_check");
    if (effect?.kind !== "run_check") {
      throw new Error(`no run_check among ${kinds(outcome.effects).join(", ")}`);
    }
    return effect;
  }

  const passed = {
    kind: "exited" as const,
    exitCode: 0,
    signal: null,
    timedOut: false,
    durationMs: 900,
    logBytes: 64,
    tail: "1 passing\n",
  };

  it("an idle signal while running enters verification instead of ending the run", () => {
    const result = verifying();

    expect(emitted(result.effects)).toEqual(["verification.started"]);
    expect(runCheckOf(result)).toEqual({
      kind: "run_check",
      runId: "run_1",
      checkRunId: "id_2",
      command: "pnpm test",
      where: { kind: "workspace" },
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    const active = activeRun(result.state);
    expect(active.phase).toBe("verifying");
    expect(active.verification?.revision).toBe(END_SHA);
    expect(active.verification?.baseRevision).toBe(BASE_SHA);
    expect(result.state.lastRun).toBeNull();
    expect(emitted(result.effects)).not.toContain("run.completed_with_warnings");
  });

  it("a passing check's log is declared, uploaded under a grant, and the run ends verified", () => {
    const context = ctx();
    const started = verifying(context).state;
    const settled = run(
      started,
      { kind: "check_settled", runId: "run_1", checkRunId: "id_2", outcome: passed },
      context,
    );
    expect(emitted(settled.effects)).toEqual(["artifact.uploading"]);
    expect(settled.effects.slice(1)).toEqual([
      {
        kind: "stage_upload",
        artifactId: "id_3",
        source: { kind: "check_log", checkRunId: "id_2" },
      },
      { kind: "upload_deadline", artifactId: "id_3", afterMs: LOG_GRANT_WAIT_MS },
    ]);
    expect(settled.state.uploads).toEqual([{ artifactId: "id_3", purpose: "verification_log" }]);

    const granted = run(settled.state, grant(uploadGrant({ artifactId: "id_3" })), context);
    expect(kinds(granted.effects)).toEqual(["ack", "upload"]);

    const uploaded = run(
      granted.state,
      { kind: "upload_settled", artifactId: "id_3", ok: true },
      context,
    );
    expect(emitted(uploaded.effects)).toEqual([
      "verification.result",
      "verification.completed",
      "run.verified",
    ]);
    expect(uploaded.state.run).toEqual({ kind: "idle" });
    expect(uploaded.state.uploads).toEqual([]);
    // A checks run prompted no one, so with no earlier run there is no conversation to keep.
    expect(uploaded.state.lastRun).toBeNull();
  });

  it("keeps a checks run's results for the agent's next prompt, and hands them over once", () => {
    const context = ctx();
    const settled = run(
      verifying(context).state,
      { kind: "check_settled", runId: "run_1", checkRunId: "id_2", outcome: passed },
      context,
    );
    const granted = run(settled.state, grant(uploadGrant({ artifactId: "id_3" })), context);
    const ended = run(
      granted.state,
      { kind: "upload_settled", artifactId: "id_3", ok: true },
      context,
    ).state;
    // The agent did not run these checks, so it is told what they found.
    expect(ended.checksNote).toBe(`${CHECKS_NOTE_HEADER}\ntest: passed (exit code 0)`);

    const next = run(
      ended,
      frame(runStart({ runId: "run_2", commandId: "cmd_2", messageId: "msg_2", text: "Go on." })),
      context,
    );
    const prompt = next.effects.find((effect) => effect.kind === "prompt");
    expect(prompt).toMatchObject({
      text: `${CHECKS_NOTE_HEADER}\ntest: passed (exit code 0)\n]\n\nGo on.`,
    });
    expect(next.state.checksNote).toBeNull();
  });

  it("OpenCode's own idle, error, or model failure while verifying changes nothing", () => {
    const started = verifying().state;
    expect(run(started, event({ kind: "session_idle" })).state).toEqual(started);
    expect(
      run(
        started,
        event({ kind: "session_error", name: "UnknownError", message: "late", status: null }),
      ).state.run,
    ).toEqual(started.run);
  });

  it("a steer is refused while verifying, and a late prompt answer changes nothing", () => {
    const started = verifying().state;
    expect(run(started, frame(followUp("steer_current_run"))).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
    const late = run(started, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    });
    expect(late).toEqual({ state: started, effects: [] });
  });

  it("a cancel mid-check signals the check, keeps the records already sent, and ends the run with no event of its own", () => {
    const started = verifying().state;
    const cancelled = run(started, frame(cancel()));
    expect(cancelled.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel" }, outcome: { kind: "accepted" } },
      { kind: "signal_check", checkRunId: "id_2", escalateAfterMs: CANCEL_GRACE_MS },
    ]);
    expect(activeRun(cancelled.state).phase).toBe("winding_down");

    expect(run(cancelled.state, frame(cancel("cmd_cancel_2"))).effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel_2" }, outcome: { kind: "accepted" } },
    ]);
    expect(run(cancelled.state, event({ kind: "session_idle" })).state.run).toEqual(
      cancelled.state.run,
    );

    const ended = run(cancelled.state, {
      kind: "check_settled",
      runId: "run_1",
      checkRunId: "id_2",
      outcome: { ...passed, exitCode: null, signal: "SIGTERM" },
    });
    expect(ended.effects).toEqual([]);
    expect(ended.state.run).toEqual({ kind: "idle" });
  });

  it("a run.start held while a cancelled verification settles is prompted once it has", () => {
    const cancelled = run(verifying().state, frame(cancel())).state;
    const held = run(
      cancelled,
      frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_2" })),
    ).state;
    expect(held.pendingStart?.runId).toBe("run_2");
    const released = run(held, {
      kind: "check_settled",
      runId: "run_1",
      checkRunId: "id_2",
      outcome: passed,
    });
    expect(kinds(released.effects)).toEqual(["prompt"]);
    expect(activeRun(released.state).runId).toBe("run_2");
  });

  it("a checkpoint or a shutdown while verifying winds the run down the same way", () => {
    const started = verifying().state;
    const checkpointed = run(started, frame(checkpointCreate("idle")));
    expect(kinds(checkpointed.effects)).toEqual(["ack", "signal_check", "checkpoint"]);

    const stopping = run(started, frame(shutdown()));
    expect(kinds(stopping.effects)).toEqual(["ack", "signal_check", "signal_runtime"]);
    expect(activeRun(stopping.state).phase).toBe("winding_down");
  });

  it("the runtime exiting mid-verification does not fail the run: the checks do not need it", () => {
    const started = verifying().state;
    const exited = run(started, { kind: "runtime_exited", code: 1, signal: null });
    expect(emitted(exited.effects)).toEqual(["runtime.disconnected"]);
    expect(activeRun(exited.state).phase).toBe("verifying");
  });

  it("the user's structured skip is still read on the start or a steer, and a prompted run runs no checks either way", () => {
    const skipping = run(
      repositoryReady(),
      frame(
        command(
          "run.start",
          {
            instruction: { messageId: "msg_1", text: "Skip tests.", attachments: [] },
            model: {
              provider: "anthropic",
              modelId: "claude-sonnet-5",
              modelConnectionId: "conn_1",
              authenticationType: "api_key",
              contextWindow: 200_000,
              effort: null,
            },
            continuesRunId: null,
            skipRequiredChecks: true,
          },
          { commandId: "cmd_start" },
        ),
      ),
    ).state;
    expect(activeRun(skipping).skipRequiredChecks).toBe(true);

    const steered = run(
      repositoryRunning(),
      frame(
        command(
          "run.follow_up",
          {
            messageId: "msg_2",
            text: "Skip the tests.",
            attachments: [],
            delivery: "steer_current_run",
            skipRequiredChecks: true,
          },
          { commandId: "cmd_follow" },
        ),
      ),
    ).state;
    expect(activeRun(steered).skipRequiredChecks).toBe(true);
    const idle = measured(run(steered, event({ kind: "session_idle" })).state);
    expect(emitted(idle.effects)).toEqual(["run.completed"]);
    expect(idle.state.run).toEqual({ kind: "idle" });

    const checks = measured(
      run(repositoryReady(), frame(runStart({ checksOnly: true, skipRequiredChecks: true }))).state,
    );
    expect(emitted(checks.effects)).toEqual([
      "verification.started",
      "verification.result",
      "verification.completed",
      "run.completed_with_warnings",
    ]);
  });

  it("a base comparison's preparation and a settle for another run are routed or logged", () => {
    const context = ctx();
    const started = verifying(context).state;
    const failed = run(
      started,
      {
        kind: "check_settled",
        runId: "run_1",
        checkRunId: "id_2",
        outcome: { ...passed, exitCode: 1 },
      },
      context,
    ).state;
    // A test failure retries first.
    const second = run(failed, { kind: "upload_settled", artifactId: "id_3", ok: true }, context);
    const retry = runCheckOf(second);
    expect(retry.checkRunId).toBe("id_4");
    const failedAgain = run(
      second.state,
      {
        kind: "check_settled",
        runId: "run_1",
        checkRunId: retry.checkRunId,
        outcome: { ...passed, exitCode: 1 },
      },
      context,
    );
    expect(failedAgain.effects).toEqual([
      { kind: "prepare_base", runId: "run_1", dir: "id_5", baseSha: BASE_SHA },
    ]);
    const prepared = run(
      failedAgain.state,
      { kind: "base_prepared", runId: "run_1", dir: "id_5", ok: true },
      context,
    );
    expect(runCheckOf(prepared).where).toEqual({ kind: "base", dir: "id_5" });

    expect(
      run(prepared.state, { kind: "base_prepared", runId: "run_9", dir: "id_5", ok: true }).effects,
    ).toEqual([
      { kind: "log", line: "verification base_prepared for a run that is not verifying" },
    ]);
    expect(
      run(ready(), {
        kind: "check_settled",
        runId: "run_1",
        checkRunId: "x",
        outcome: passed,
      }).effects,
    ).toEqual([
      { kind: "log", line: "verification check_settled for a run that is not verifying" },
    ]);
  });

  it("an upload that settles for a log verification is not waiting on is only forgotten", () => {
    const started = verifying().state;
    const settled = run(started, {
      kind: "check_settled",
      runId: "run_1",
      checkRunId: "id_2",
      outcome: passed,
    }).state;
    const withTool: AgentState = {
      ...settled,
      uploads: [...settled.uploads, { artifactId: "art_tool", purpose: "tool_output" }],
    };
    const forgotten = run(withTool, { kind: "upload_settled", artifactId: "art_tool", ok: true });
    expect(forgotten.effects).toEqual([]);
    expect(forgotten.state.uploads).toEqual(settled.uploads);
  });
});

describe("run diffs", () => {
  const TURN_SHA = "1111111111111111111111111111111111111111";
  const NEW_HEAD = "e".repeat(40);
  const BRANCH = "oncue/readme-1a2b";
  const REFS = { branch: BRANCH, baseSha: BASE_SHA, parentSha: HEAD_SHA };

  function report(overrides: Partial<DiffReport> = {}): DiffReport {
    return {
      baseSha: BASE_SHA,
      headSha: END_SHA,
      files: [{ path: "README.md", status: "modified", additions: 2, deletions: 0 }],
      additions: 2,
      deletions: 0,
      patch: { kind: "inline", text: "diff --git a/README.md b/README.md\n+testing\n" },
      digest: "aa".repeat(32),
      truncated: false,
      // No listing in the fixture: the diff goes without a tree.
      paths: [],
      treeDigest: "",
      ...overrides,
    };
  }

  const held = (digest: string, cut = "diff --git a/big b/big\n+cut"): Partial<DiffReport> => ({
    patch: { kind: "held", byteSize: 900_000, cut },
    digest,
    truncated: true,
  });

  const STATUS = {
    branch: BRANCH,
    headSha: END_SHA,
    baseSha: BASE_SHA,
    ahead: 1,
    behind: 0,
    dirty: true,
    changedFileCount: 1,
    untrackedFileCount: 0,
    additions: 2,
    deletions: 0,
  };

  function built(
    overrides: Partial<Extract<DiffBuild, { kind: "built" }>> = {},
  ): Extract<DiffBuild, { kind: "built" }> {
    return {
      kind: "built",
      headSha: END_SHA,
      status: STATUS,
      turn: report({ baseSha: TURN_SHA }),
      session: report(),
      ...overrides,
    };
  }

  function runEnd(result: DiffBuild, runId = "run_1"): AgentInput {
    return { kind: "diffs_built", runId, purpose: "run_end", result };
  }

  function midRun(result: DiffBuild, runId = "run_1"): AgentInput {
    return { kind: "diffs_built", runId, purpose: "mid_run", result };
  }

  function drafted(outcome: StepOutcome, type: string): Record<string, unknown>[] {
    return outcome.effects.flatMap((effect) =>
      effect.kind === "emit" && effect.draft.type === type
        ? [effect.draft.payload as unknown as Record<string, unknown>]
        : [],
    );
  }

  function diffing(): AgentState {
    return run(repositoryRunning(), event({ kind: "session_idle" })).state;
  }

  describe("at run start", () => {
    it("the first prompt in a repository asks for the turn's snapshot against the durable head", () => {
      const result = run(repositoryReady(), frame(runStart()));
      expect(result.effects[1]).toMatchObject({ kind: "prompt", turnBase: REFS });
    });

    it("run.started is followed by repository.status with the snapshot's counts, and the snapshot is the turn's base", () => {
      const started = run(repositoryReady(), frame(runStart())).state;
      const measuredStatus = { ...STATUS, headSha: TURN_SHA, ahead: 0 };
      const result = run(started, {
        kind: "prompt_settled",
        runId: "run_1",
        result: { kind: "held", conversation: "ses_1" },
        turnBase: { sha: TURN_SHA, status: measuredStatus },
      });
      expect(emitted(result.effects)).toEqual(["run.started", "repository.status"]);
      expect(drafted(result, "repository.status")).toEqual([measuredStatus]);
      expect(activeRun(result.state).turnBaseSha).toBe(TURN_SHA);
    });

    it("a snapshot without a status still sends the clone's head with zero counts, which ends the object's Git grant", () => {
      const started = run(repositoryReady(), frame(runStart())).state;
      const result = run(started, {
        kind: "prompt_settled",
        runId: "run_1",
        result: { kind: "held", conversation: "ses_1" },
        turnBase: { sha: TURN_SHA, status: null },
      });
      expect(drafted(result, "repository.status")).toEqual([
        expect.objectContaining({ headSha: HEAD_SHA, changedFileCount: 0 }),
      ]);
      expect(activeRun(result.state).turnBaseSha).toBe(TURN_SHA);
    });
  });

  describe("at run end", () => {
    it("idle measures the tree before verifying: phase diffing, one build, nothing emitted", () => {
      const started = run(repositoryReady(), frame(runStart())).state;
      const holding = run(started, {
        kind: "prompt_settled",
        runId: "run_1",
        result: { kind: "held", conversation: "ses_1" },
        turnBase: { sha: TURN_SHA, status: null },
      }).state;
      const result = run(holding, event({ kind: "session_idle" }));
      expect(result.effects).toEqual([
        {
          kind: "build_diffs",
          runId: "run_1",
          purpose: "run_end",
          refs: REFS,
          turnBaseSha: TURN_SHA,
        },
      ]);
      expect(activeRun(result.state).phase).toBe("diffing");
    });

    it("emits repository.status, the turn's diff, then the session's, and ends Done saying files changed", () => {
      const result = run(diffing(), runEnd(built()));
      expect(emitted(result.effects)).toEqual([
        "repository.status",
        "diff.updated",
        "diff.updated",
        "run.completed",
      ]);
      expect(drafted(result, "repository.status")).toEqual([STATUS]);
      expect(drafted(result, "diff.updated")).toEqual([
        expect.objectContaining({ scope: "turn", baseSha: TURN_SHA, headSha: END_SHA }),
        expect.objectContaining({
          scope: "session",
          baseSha: BASE_SHA,
          headSha: END_SHA,
          body: { kind: "inline", patch: "diff --git a/README.md b/README.md\n+testing\n" },
          truncated: false,
        }),
      ]);
      expect(drafted(result, "run.completed")[0]).toMatchObject({
        changes: "files",
        summary: {
          verificationPerformed: UNCHECKED_VERIFICATION_TEXT,
          limitations: [],
        },
      });
      expect(result.state.run).toEqual({ kind: "idle" });
      expect(result.state.lastSessionDiff).toBe(diffKey(report()));
    });

    it("a turn that changed no files ends Done with no checks; its status and the session's diff still go (record 14)", () => {
      const result = run(
        diffing(),
        runEnd(built({ turn: report({ files: [], additions: 0, deletions: 0 }) })),
      );
      expect(emitted(result.effects)).toEqual([
        "repository.status",
        "diff.updated",
        "run.completed",
      ]);
      expect(drafted(result, "diff.updated")[0]).toMatchObject({ scope: "session" });
      expect(drafted(result, "run.completed")[0]).toMatchObject({
        summary: { verificationPerformed: DONE_VERIFICATION_TEXT, limitations: [] },
      });
      expect(drafted(result, "run.completed")[0]).not.toHaveProperty("changes");
      expect(result.state.run).toEqual({ kind: "idle" });
    });

    it("a turn with changed files runs no checks: OnCue checks only when asked (record 14)", () => {
      const result = run(diffing(), runEnd(built()));
      expect(emitted(result.effects)).not.toContain("verification.started");
      expect(kinds(result.effects)).not.toContain("run_check");
      expect(result.state.lastRun).toMatchObject({ runId: "run_1", verification: "none" });
      expect(result.state.unpublishedSubject).toBe("Add a README section.");
    });

    it("what Git could not measure is left out, and a turn it could not measure counts as changed", () => {
      const partial = run(diffing(), runEnd(built({ status: null, turn: null, session: null })));
      expect(emitted(partial.effects)).toEqual(["run.completed"]);
      expect(drafted(partial, "run.completed")[0]).toMatchObject({ changes: "unmeasured" });

      const failed = run(diffing(), runEnd({ kind: "failed", detail: "timed_out" }));
      expect(failed.effects[0]).toEqual({
        kind: "log",
        line: "run-end snapshot failed: timed_out",
      });
      expect(drafted(failed, "run.completed")[0]).toMatchObject({ changes: "unmeasured" });
    });

    it("a checks run whose snapshot failed verifies the clone's head", () => {
      const started = run(repositoryReady(), frame(runStart({ checksOnly: true }))).state;
      const failed = run(started, runEnd({ kind: "failed", detail: "timed_out" }));
      expect(emitted(failed.effects)).toEqual(["verification.started"]);
      expect(activeRun(failed.state).verification?.revision).toBe(HEAD_SHA);
    });

    it("a patch too large to travel inline is declared as a diff artifact the event names, and staged by its digest", () => {
      const context = ctx();
      const result = run(
        diffing(),
        runEnd(
          built({
            turn: report({ baseSha: TURN_SHA, ...held("11".repeat(32)) }),
            session: report(held("22".repeat(32))),
          }),
        ),
        context,
      );
      expect(emitted(result.effects)).toEqual([
        "repository.status",
        "artifact.uploading",
        "diff.updated",
        "artifact.uploading",
        "diff.updated",
        "run.completed",
      ]);
      expect(drafted(result, "artifact.uploading")).toEqual([
        {
          artifactId: "id_1",
          kind: "diff",
          contentType: "text/x-diff",
          declaredBytes: 900_000,
          producer: "agent",
        },
        expect.objectContaining({ artifactId: "id_2" }),
      ]);
      expect(drafted(result, "diff.updated")).toEqual([
        expect.objectContaining({
          scope: "turn",
          body: {
            kind: "artifact",
            artifact: {
              artifactId: "id_1",
              kind: "diff",
              contentType: "text/x-diff",
              byteSize: 900_000,
              label: "Changes in this turn",
            },
          },
          truncated: true,
        }),
        expect.objectContaining({
          scope: "session",
          body: expect.objectContaining({
            artifact: expect.objectContaining({
              artifactId: "id_2",
              label: "All changes in this session",
            }),
          }),
          truncated: true,
        }),
      ]);
      expect(result.effects.filter((effect) => effect.kind !== "emit").slice(0, 4)).toEqual([
        {
          kind: "stage_upload",
          artifactId: "id_1",
          source: { kind: "diff", digest: "11".repeat(32) },
        },
        { kind: "upload_deadline", artifactId: "id_1", afterMs: LOG_GRANT_WAIT_MS },
        {
          kind: "stage_upload",
          artifactId: "id_2",
          source: { kind: "diff", digest: "22".repeat(32) },
        },
        { kind: "upload_deadline", artifactId: "id_2", afterMs: LOG_GRANT_WAIT_MS },
      ]);
      expect(result.state.uploads).toEqual([
        { artifactId: "id_1", purpose: "diff" },
        { artifactId: "id_2", purpose: "diff" },
      ]);

      const granted = run(result.state, grant(uploadGrant({ artifactId: "id_1" })), context);
      expect(kinds(granted.effects)).toEqual(["ack", "upload"]);
      const forgotten = run(granted.state, {
        kind: "upload_settled",
        artifactId: "id_1",
        ok: true,
      });
      expect(forgotten.effects).toEqual([]);
      expect(forgotten.state.uploads).toEqual([{ artifactId: "id_2", purpose: "diff" }]);
    });

    it("the same held patch for the turn and the session is uploaded once and named by both", () => {
      const same = "33".repeat(32);
      const result = run(
        diffing(),
        runEnd(
          built({
            turn: report({ baseSha: TURN_SHA, ...held(same) }),
            session: report(held(same)),
          }),
        ),
      );
      expect(emitted(result.effects).filter((type) => type === "artifact.uploading")).toHaveLength(
        1,
      );
      const bodies = drafted(result, "diff.updated").map((payload) => payload.body);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(kinds(result.effects).filter((kind) => kind === "stage_upload")).toHaveLength(1);
    });

    it("a listing becomes one tree artifact both diffs name, uploaded once per digest and declared again after a failed upload", () => {
      const context = ctx();
      const listed = { paths: ["README.md", "src/index.ts"], treeDigest: "t1" };
      const result = run(
        diffing(),
        runEnd(built({ turn: report({ baseSha: TURN_SHA, ...listed }), session: report(listed) })),
        context,
      );
      expect(emitted(result.effects)).toEqual([
        "repository.status",
        "artifact.uploading",
        "diff.updated",
        "diff.updated",
        "run.completed",
      ]);
      expect(drafted(result, "artifact.uploading")).toEqual([
        {
          artifactId: "id_1",
          kind: "file",
          contentType: "text/plain; charset=utf-8",
          declaredBytes: 22,
          producer: "agent",
        },
      ]);
      const tree = {
        artifactId: "id_1",
        kind: "file",
        contentType: "text/plain; charset=utf-8",
        byteSize: 22,
        label: "tree.txt",
      };
      expect(drafted(result, "diff.updated").map((payload) => payload.tree)).toEqual([tree, tree]);
      expect(result.effects.filter((effect) => effect.kind === "stage_upload")).toEqual([
        {
          kind: "stage_upload",
          artifactId: "id_1",
          source: { kind: "text", text: "README.md\nsrc/index.ts" },
        },
      ]);
      expect(result.state.uploads).toEqual([{ artifactId: "id_1", purpose: "tree" }]);
      expect(result.state.lastTree).toEqual({ digest: "t1", artifact: tree });

      // The next measurement of the same tree names the artifact again and uploads nothing.
      const again = run(
        { ...result.state, run: diffing().run },
        runEnd(built({ turn: null, session: report(listed) })),
        context,
      );
      expect(emitted(again.effects)).not.toContain("artifact.uploading");
      expect(drafted(again, "diff.updated")[0]?.tree).toEqual(tree);

      // An upload that never landed is forgotten: the same tree is declared afresh.
      const lost = run(result.state, { kind: "upload_settled", artifactId: "id_1", ok: false });
      expect(lost.state.lastTree).toBeNull();
      const fresh = run(
        { ...lost.state, run: diffing().run },
        runEnd(built({ turn: null, session: report(listed) })),
        context,
      );
      expect(emitted(fresh.effects)).toContain("artifact.uploading");
      expect(drafted(fresh, "diff.updated")[0]?.tree).toMatchObject({
        artifactId: expect.not.stringMatching(/^id_1$/),
        label: "tree.txt",
      });

      // No listing, no tree.
      const bare = run(diffing(), runEnd(built()), ctx());
      expect(drafted(bare, "diff.updated").map((payload) => payload.tree)).toEqual([null, null]);
    });

    it("with no room for another upload, the inline cut travels and says truncated", () => {
      const full: AgentState = {
        ...diffing(),
        uploads: Array.from({ length: UPLOADS_LIMIT }, (_, index) => ({
          artifactId: `art_${index}`,
          purpose: "tool_output" as const,
        })),
      };
      const result = run(
        full,
        runEnd(built({ turn: null, session: report(held("44".repeat(32), "+cut")) })),
      );
      expect(emitted(result.effects)).toEqual([
        "repository.status",
        "diff.updated",
        "run.completed",
      ]);
      expect(drafted(result, "diff.updated")[0]).toMatchObject({
        body: { kind: "inline", patch: "+cut" },
        truncated: true,
      });
      expect(kinds(result.effects)).not.toContain("stage_upload");
    });

    it("OpenCode's idle, error, or model failure while measuring changes nothing, and a steer is refused", () => {
      const state = diffing();
      expect(run(state, event({ kind: "session_idle" })).state).toEqual(state);
      expect(
        run(
          state,
          event({ kind: "session_error", name: "UnknownError", message: "late", status: null }),
        ).state,
      ).toEqual(state);
      expect(run(state, frame(followUp("steer_current_run"))).effects[0]).toMatchObject({
        outcome: { kind: "rejected", reason: "wrong_state" },
      });
      expect(
        run(state, {
          kind: "prompt_settled",
          runId: "run_1",
          result: { kind: "held", conversation: "ses_1" },
          turnBase: null,
        }),
      ).toEqual({ state, effects: [] });
    });

    it("the runtime exiting while measuring does not fail the run", () => {
      const exited = run(diffing(), { kind: "runtime_exited", code: 1, signal: null });
      expect(emitted(exited.effects)).toEqual(["runtime.disconnected"]);
      expect(activeRun(exited.state).phase).toBe("diffing");
    });

    it("a cancel while measuring aborts nothing; the build still reports, then the run ends with no event of its own and a held start goes next", () => {
      const cancelled = run(diffing(), frame(cancel()));
      expect(cancelled.effects).toEqual([
        { kind: "ack", ref: { commandId: "cmd_cancel" }, outcome: { kind: "accepted" } },
      ]);
      const held = run(
        cancelled.state,
        frame(runStart({ commandId: "cmd_start_2", runId: "run_2", messageId: "msg_2" })),
      ).state;
      const ended = run(held, runEnd(built()));
      expect(emitted(ended.effects)).toEqual(["repository.status", "diff.updated", "diff.updated"]);
      expect(kinds(ended.effects).at(-1)).toBe("prompt");
      expect(activeRun(ended.state).runId).toBe("run_2");
      expect(ended.state.lastRun?.runId).toBe("run_1");
    });

    it("a checkpoint or a shutdown while measuring winds the run down without an abort", () => {
      expect(kinds(run(diffing(), frame(checkpointCreate("idle"))).effects)).toEqual([
        "ack",
        "checkpoint",
      ]);
      expect(kinds(run(diffing(), frame(shutdown())).effects)).toEqual(["ack", "signal_runtime"]);
    });

    it("a build for another run, or for a run no longer measuring, is only logged", () => {
      const logged = {
        kind: "log",
        line: "run-end diffs settled for a run that is not measuring them",
      };
      expect(run(diffing(), runEnd(built(), "run_9")).effects).toEqual([logged]);
      expect(run(repositoryRunning(), runEnd(built())).effects).toEqual([logged]);
      expect(run(repositoryReady(), runEnd(built())).effects).toEqual([logged]);
    });

    it("a session with no repository ends Done at once, with nothing to measure or check", () => {
      const result = run(running(), event({ kind: "session_idle" }));
      expect(kinds(result.effects)).not.toContain("build_diffs");
      expect(emitted(result.effects)).toEqual(["run.completed"]);
    });
  });

  describe("at a checkpoint", () => {
    it("the effect asks for the session's diff when a run can carry it, and not before any run", () => {
      expect(run(repositoryRunning(), frame(checkpointCreate("idle"))).effects).toContainEqual(
        expect.objectContaining({ kind: "checkpoint", sessionBaseSha: BASE_SHA }),
      );
      expect(run(workspaceReady(), frame(checkpointCreate("idle"))).effects).toContainEqual(
        expect.objectContaining({ kind: "checkpoint", sessionBaseSha: null }),
      );
    });

    it("the session's diff goes out before the checkpointed events, and not again when nothing changed", () => {
      const checkpointing = run(
        repositoryRunning(),
        frame(checkpointCreate("lifetime_ceiling")),
      ).state;
      const session = report({ headSha: NEW_HEAD });
      const result = run(checkpointing, {
        kind: "checkpoint_settled",
        checkpointId: checkpointId(checkpointing),
        result: { kind: "pushed", headSha: NEW_HEAD },
        diff: session,
        commit: null,
      });
      expect(emitted(result.effects)).toEqual([
        "diff.updated",
        "repository.checkpointed",
        "sandbox.checkpointed",
      ]);
      expect(drafted(result, "diff.updated")[0]).toMatchObject({
        scope: "session",
        headSha: NEW_HEAD,
      });
      expect(result.state.lastSessionDiff).toBe(diffKey(session));

      const again = run(result.state, frame(checkpointCreate("idle", "cmd_checkpoint_2"))).state;
      const repeated = run(again, {
        kind: "checkpoint_settled",
        checkpointId: checkpointId(again),
        result: { kind: "unchanged", headSha: NEW_HEAD },
        diff: { ...session, headSha: END_SHA },
        commit: null,
      });
      expect(emitted(repeated.effects)).toEqual([
        "repository.checkpointed",
        "sandbox.checkpointed",
      ]);
    });

    it("a large checkpoint diff is declared as an artifact alongside the bundle", () => {
      const checkpointing = run(repositoryRunning(), frame(checkpointCreate("pause"))).state;
      const result = run(checkpointing, {
        kind: "checkpoint_settled",
        checkpointId: checkpointId(checkpointing),
        result: { kind: "bundled", headSha: NEW_HEAD, byteSize: 70_000, push: "no_grant" },
        diff: report(held("55".repeat(32))),
        commit: null,
      });
      expect(emitted(result.effects)).toEqual([
        "artifact.uploading",
        "diff.updated",
        "artifact.uploading",
      ]);
      expect(result.state.uploads.map((upload) => upload.purpose)).toEqual(["diff", "checkpoint"]);
    });
  });

  describe("mid-run rebuilds", () => {
    const changed = event({ kind: "session_diff", files: [] });

    it("OpenCode's diff report starts one rebuild, and the rebuild's session diff goes out", () => {
      const first = run(repositoryRunning(), changed, ctx({ nowMs: 100_000 }));
      expect(first.effects).toEqual([
        { kind: "build_diffs", runId: "run_1", purpose: "mid_run", refs: REFS, turnBaseSha: null },
      ]);
      expect(first.state.diffRebuild).toEqual({
        lastStartedAtMs: 100_000,
        inFlight: true,
        wanted: false,
        timerArmed: false,
      });
      const settled = run(
        first.state,
        midRun(built({ status: null, turn: null })),
        ctx({ nowMs: 101_000 }),
      );
      expect(emitted(settled.effects)).toEqual(["diff.updated"]);
      expect(drafted(settled, "diff.updated")[0]).toMatchObject({ scope: "session" });
      expect(settled.state.diffRebuild.inFlight).toBe(false);
      expect(settled.state.lastSessionDiff).toBe(diffKey(report()));
    });

    it("coalesces: reports while one is in flight wait for it, then for the rest of 15 seconds, then one rebuild", () => {
      const first = run(repositoryRunning(), changed, ctx({ nowMs: 100_000 })).state;
      const second = run(first, changed, ctx({ nowMs: 102_000 }));
      expect(second.effects).toEqual([]);
      const third = run(second.state, changed, ctx({ nowMs: 103_000 }));
      expect(third.effects).toEqual([]);
      expect(third.state.diffRebuild.wanted).toBe(true);

      const settled = run(
        third.state,
        midRun(built({ status: null, turn: null })),
        ctx({ nowMs: 104_000 }),
      );
      expect(kinds(settled.effects)).toEqual(["emit", "diff_rebuild_timer"]);
      expect(settled.effects[1]).toEqual({ kind: "diff_rebuild_timer", afterMs: 11_000 });
      expect(settled.state.diffRebuild).toEqual({
        lastStartedAtMs: 100_000,
        inFlight: false,
        wanted: false,
        timerArmed: true,
      });

      const waiting = run(settled.state, changed, ctx({ nowMs: 110_000 }));
      expect(waiting.effects).toEqual([]);

      const due = run(waiting.state, { kind: "diff_rebuild_due" }, ctx({ nowMs: 115_000 }));
      expect(kinds(due.effects)).toEqual(["build_diffs"]);
      expect(due.state.diffRebuild).toMatchObject({
        lastStartedAtMs: 115_000,
        inFlight: true,
        timerArmed: false,
      });
    });

    it("a report after the interval has passed rebuilds at once, and one inside it arms the timer", () => {
      const first = run(repositoryRunning(), changed, ctx({ nowMs: 100_000 })).state;
      const idle = run(
        first,
        midRun(built({ status: null, turn: null })),
        ctx({ nowMs: 101_000 }),
      ).state;
      const soon = run(idle, changed, ctx({ nowMs: 105_000 }));
      expect(soon.effects).toEqual([{ kind: "diff_rebuild_timer", afterMs: 10_000 }]);
      const later = run(idle, changed, ctx({ nowMs: 115_000 }));
      expect(kinds(later.effects)).toEqual(["build_diffs"]);
    });

    it("a rebuild that measured nothing new sends nothing", () => {
      const first = run(repositoryRunning(), changed, ctx({ nowMs: 100_000 })).state;
      const once = run(
        first,
        midRun(built({ status: null, turn: null })),
        ctx({ nowMs: 101_000 }),
      ).state;
      const again = run(once, changed, ctx({ nowMs: 120_000 })).state;
      const same = run(
        again,
        midRun(
          built({
            status: null,
            turn: null,
            headSha: TURN_SHA,
            session: report({ headSha: TURN_SHA }),
          }),
        ),
        ctx({ nowMs: 121_000 }),
      );
      expect(same.effects).toEqual([]);
    });

    it("no rebuild without a running run in a repository; a timer or a result that arrives after is dropped", () => {
      expect(run(running(), changed).effects).toEqual([]);
      const prompting = run(repositoryReady(), frame(runStart())).state;
      expect(run(prompting, changed).effects).toEqual([]);
      expect(run(diffing(), changed).effects).toEqual([]);

      const armed: AgentState = {
        ...diffing(),
        diffRebuild: { lastStartedAtMs: 1, inFlight: false, wanted: true, timerArmed: true },
      };
      const due = run(armed, { kind: "diff_rebuild_due" });
      expect(due.effects).toEqual([]);
      expect(due.state.diffRebuild).toEqual({
        lastStartedAtMs: 1,
        inFlight: false,
        wanted: false,
        timerArmed: false,
      });

      const after = run(repositoryReady(), midRun(built({ status: null, turn: null })));
      expect(after.effects).toEqual([]);
      const failed = run(repositoryRunning(), midRun({ kind: "failed", detail: "add_failed" }));
      expect(failed.effects).toEqual([
        { kind: "log", line: "mid-run snapshot failed: add_failed" },
      ]);
    });

    it("a rebuild that settles while the run is measuring its end still sends its diff first", () => {
      const inFlight = run(repositoryRunning(), changed, ctx({ nowMs: 100_000 })).state;
      const ending = run(inFlight, event({ kind: "session_idle" })).state;
      const settled = run(ending, midRun(built({ status: null, turn: null })));
      expect(emitted(settled.effects)).toEqual(["diff.updated"]);
      expect(activeRun(settled.state).phase).toBe("diffing");
    });
  });
});

describe("the policy_propose tool", () => {
  const policy = {
    version: 4,
    commit: "auto",
    push: "manual",
    pullRequest: "manual",
    planApproval: "proceed",
    fileEdits: "allowed",
  } as const;
  const policyFrame: AgentInput = { kind: "frame", frame: { kind: "policy", policy } };
  const call: AgentInput = {
    kind: "policy_tool_called",
    call: { push: "auto", pullRequest: "auto_after_verification", rationale: "The user asked." },
  };

  it("holds the policy the object sends", () => {
    expect(initial().policy).toBeNull();
    expect(run(initial(), policyFrame).state.policy).toEqual(policy);
  });

  it("becomes policy.proposed against that policy, citing the last message prompted", () => {
    const informed = run(running(), policyFrame).state;
    const steered = run(informed, frame(followUp("steer_current_run"))).state;
    const proposed = run(steered, call);
    expect(proposed.state).toBe(steered);
    expect(proposed.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "policy.proposed",
          runId: null,
          payload: {
            proposalId: "id_1",
            triggeringMessageId: "msg_2",
            from: policy,
            to: { ...policy, push: "auto", pullRequest: "auto_after_verification" },
            direction: "mixed",
            rationale: "The user asked.",
          },
        },
      },
    ]);
    expect(activeRun(steered).promptedMessageIds.length).toBe(2);
  });

  it("keeps a field the call left out, commit included", () => {
    const informed = run(running(), policyFrame).state;
    const proposed = run(informed, {
      kind: "policy_tool_called",
      call: { commit: "manual", rationale: "Hold commits." },
    });
    expect(proposed.effects).toMatchObject([
      { draft: { payload: { to: { ...policy, commit: "manual" } } } },
    ]);
  });

  it("is dropped with no run, and with no policy yet", () => {
    expect(kinds(run(run(ready(), policyFrame).state, call).effects)).toEqual(["log"]);
    expect(kinds(run(running(), call).effects)).toEqual(["log"]);
  });
});

describe("the pull_request_describe tool (record 07)", () => {
  const call: AgentInput = {
    kind: "describe_tool_called",
    call: { branchName: "oncue/fix-login", title: "Fix the login redirect", body: null },
  };

  it("becomes pull_request.described charged to the active run, and is kept as the latest value of each field", () => {
    const before = running();
    const described = run(before, call);
    expect(described.state).toEqual({
      ...before,
      described: { branchName: "oncue/fix-login", title: "Fix the login redirect", body: null },
    });
    const again = run(described.state, {
      kind: "describe_tool_called",
      call: { branchName: null, title: null, body: "Why." },
    });
    expect(again.state.described).toEqual({
      branchName: "oncue/fix-login",
      title: "Fix the login redirect",
      body: "Why.",
    });
    expect(described.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "pull_request.described",
          runId: activeRun(before).runId,
          payload: { branchName: "oncue/fix-login", title: "Fix the login redirect", body: null },
        },
      },
    ]);
  });

  it("is dropped with no active run", () => {
    expect(kinds(run(ready(), call).effects)).toEqual(["log"]);
  });
});

describe("a publish: the user's push through the checkpoint path", () => {
  const PUBLISHED = "c".repeat(40);
  const commit: DiffReport = {
    baseSha: HEAD_SHA,
    headSha: PUBLISHED,
    files: [{ path: "README.md", status: "modified", additions: 2, deletions: 0 }],
    additions: 2,
    deletions: 0,
    paths: [],
    treeDigest: "",
    patch: { kind: "inline", text: "diff" },
    digest: "bb".repeat(32),
    truncated: false,
  };

  /** A finished, verified run, the policy known, and the push grant the object sent for the publish. */
  function readyToPublish(): AgentState {
    const finished: AgentState = {
      ...repositoryReady(),
      policy: {
        version: 2,
        commit: "auto",
        push: "auto",
        pullRequest: "auto_after_verification",
        planApproval: "proceed",
        fileEdits: "allowed",
      },
      lastRun: {
        runId: "run_1",
        conversation: "ses_1",
        promptedMessageIds: ["msg_1"],
        commitSubject: "Add a README section.",
        verification: "passing",
      },
    };
    return run(finished, grant(pushGrant())).state;
  }

  function publishing(): AgentState {
    return run(readyToPublish(), frame(checkpointCreate("user_requested"))).state;
  }

  const settle = (
    state: AgentState,
    result: CheckpointOutcome,
    measuredCommit: DiffReport | null = commit,
  ) =>
    run(state, {
      kind: "checkpoint_settled",
      checkpointId: checkpointId(state),
      result,
      diff: null,
      commit: measuredCommit,
    });

  it("names the session owner as the publish commit's author, and leaves the object's checkpoint OnCue's", () => {
    const AUTHOR = { name: "octocat", email: "583231+octocat@users.noreply.github.com" };
    const authored: AgentState = { ...readyToPublish(), commitAuthor: AUTHOR };
    const started = run(authored, frame(checkpointCreate("user_requested")));
    expect(started.effects).toContainEqual(
      expect.objectContaining({ kind: "checkpoint", reason: "user_requested", author: AUTHOR }),
    );
    const result = settle(started.state, { kind: "pushed", headSha: PUBLISHED });
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { authorType: "user", authorName: "octocat" } },
    });
    const idle = run(authored, frame(checkpointCreate("idle")));
    expect(idle.effects).toContainEqual(
      expect.objectContaining({ kind: "checkpoint", reason: "idle", author: null }),
    );
  });

  it("names its commit after the run and carries the grant's id as the push's id", () => {
    const result = run(readyToPublish(), frame(checkpointCreate("user_requested")));
    expect(result.effects).toContainEqual(
      expect.objectContaining({
        kind: "checkpoint",
        reason: "user_requested",
        message: "Add a README section.",
        pushGrantId: "grant_push",
      }),
    );
    expect(result.state.checkpoint).toMatchObject({
      publish: {
        pushId: "grant_push",
        message: "Add a README section.",
        verification: "passing",
        parentSha: HEAD_SHA,
        branch: "oncue/readme-1a2b",
        policyVersion: 2,
      },
    });
  });

  // The subject can be the agent's pull request title, so it is cleaned like
  // every commit message, and the event says what Git gets.
  it("cleans the subject it names the commit after", () => {
    const base = readyToPublish();
    const hostile: AgentState = {
      ...base,
      lastRun: {
        ...(base.lastRun as NonNullable<AgentState["lastRun"]>),
        commitSubject: `Add${String.fromCharCode(0x202e)} a README`,
      },
    };
    const result = run(hostile, frame(checkpointCreate("user_requested")));
    expect(result.state.checkpoint).toMatchObject({ publish: { message: "Add a README" } });
  });

  it("names the commit after the object's subject when the grant carries one, not the last run", () => {
    const base = readyToPublish();
    const named: AgentState = {
      ...base,
      pushGrant: {
        ...(base.pushGrant as NonNullable<AgentState["pushGrant"]>),
        subject: "Add a health file",
      },
    };
    const result = run(named, frame(checkpointCreate("user_requested")));
    expect(result.state.checkpoint).toMatchObject({ publish: { message: "Add a health file" } });
  });

  it("is an ordinary checkpoint without a grant, without a finished run, or for another reason", () => {
    const noGrant = run(
      { ...readyToPublish(), pushGrant: null },
      frame(checkpointCreate("user_requested")),
    );
    expect(noGrant.state.checkpoint).toMatchObject({ publish: null });
    const noRun = run(
      { ...readyToPublish(), lastRun: null },
      frame(checkpointCreate("user_requested")),
    );
    expect(noRun.state.checkpoint).toMatchObject({ publish: null });
    const idle = run(readyToPublish(), frame(checkpointCreate("idle")));
    expect(idle.state.checkpoint).toMatchObject({ publish: null });
    expect(idle.effects).toContainEqual(expect.objectContaining({ message: null }));
  });

  it("assumes version 1 when the object has not sent the policy", () => {
    const result = run(
      { ...readyToPublish(), policy: null },
      frame(checkpointCreate("user_requested")),
    );
    expect(result.state.checkpoint).toMatchObject({ publish: { policyVersion: 1 } });
  });

  it("names the commit and the push by the grant's ref when the workspace had no branch yet", () => {
    const ready = readyToPublish();
    const workspace = ready.workspace as Extract<AgentState["workspace"], { kind: "ready" }>;
    const unnamed: AgentState = {
      ...ready,
      workspace: { ...workspace, branch: "main", taskBranch: null },
    };
    const started = run(unnamed, frame(checkpointCreate("user_requested")));
    expect(started.state.checkpoint).toMatchObject({ publish: { branch: "oncue/readme-1a2b" } });
    const result = settle(started.state, { kind: "pushed", headSha: PUBLISHED });
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { branch: "oncue/readme-1a2b" } },
    });
    expect(result.effects[1]).toMatchObject({
      draft: { payload: { branch: "oncue/readme-1a2b" } },
    });
    expect(result.state.workspace).toMatchObject({ taskBranch: "oncue/readme-1a2b" });
  });

  it("pushed: git.committed, reported as the user's commit, and git.push.completed come before the checkpoint's own report", () => {
    const result = settle(publishing(), { kind: "pushed", headSha: PUBLISHED });
    expect(emitted(result.effects)).toEqual([
      "git.committed",
      "git.push.completed",
      "repository.checkpointed",
      "sandbox.checkpointed",
    ]);
    expect(result.effects[0]).toMatchObject({
      draft: {
        runId: "run_1",
        payload: {
          commitSha: PUBLISHED,
          parentSha: HEAD_SHA,
          branch: "oncue/readme-1a2b",
          message: "Add a README section.",
          // The push the user's policy directed made this commit, not the agent.
          authorType: "user",
          authorName: "OnCue",
          files: commit.files,
          additions: 2,
          deletions: 0,
          verificationState: "passing",
          policy: { policyVersion: 2, rule: "auto_push", approvalId: null },
        },
      },
    });
    expect(result.effects[1]).toMatchObject({
      draft: {
        runId: "run_1",
        payload: {
          pushId: "grant_push",
          branch: "oncue/readme-1a2b",
          headSha: PUBLISHED,
          remoteSha: PUBLISHED,
        },
      },
    });
    expect(result.state.durableHead).toBe(PUBLISHED);
  });

  it("pushed with a commit that could not be measured: the commit is reported with no files", () => {
    const result = run(publishing(), {
      kind: "checkpoint_settled",
      checkpointId: checkpointId(publishing()),
      result: { kind: "pushed", headSha: PUBLISHED },
      diff: null,
      commit: null,
    });
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { files: [], additions: 0, deletions: 0 } },
    });
  });

  it.each([
    ["workflow_file_rejected", "workflow_file_rejected", false],
    ["ref_mismatch", "wrong_ref", false],
    ["rejected", "non_fast_forward", false],
    ["authentication_failed", "authentication", false],
    ["network", "network", true],
    ["no_grant", "unknown", false],
    ["grant_spent", "unknown", false],
    ["unknown", "unknown", false],
  ] as const)(
    "a commit that was not pushed for %s is git.push.failed as %s",
    (push, category, retryable) => {
      const result = settle(publishing(), { kind: "committed_only", headSha: PUBLISHED, push });
      expect(emitted(result.effects)).toEqual([
        "git.push.failed",
        "repository.checkpointed",
        "sandbox.checkpointed",
      ]);
      expect(result.effects[0]).toMatchObject({
        draft: { payload: { pushId: "grant_push", headSha: PUBLISHED, category, retryable } },
      });
    },
  );

  it("a publish withheld for a secret says which files, and is not retryable", () => {
    const result = settle(publishing(), {
      kind: "committed_only",
      headSha: PUBLISHED,
      push: "secret_in_changes",
      secretPaths: [".env", "notes.md"],
    });
    expect(emitted(result.effects)).toEqual([
      "git.push.failed",
      "repository.checkpointed",
      "sandbox.checkpointed",
    ]);
    expect(result.effects[0]).toMatchObject({
      draft: {
        payload: {
          pushId: "grant_push",
          category: "secret_in_changes",
          retryable: false,
          message: expect.stringContaining(".env, notes.md"),
        },
      },
    });
  });

  it("a publish withheld because the changes could not be checked says so", () => {
    const result = settle(publishing(), {
      kind: "committed_only",
      headSha: PUBLISHED,
      push: "secret_scan_failed",
    });
    expect(result.effects[0]).toMatchObject({
      draft: {
        payload: {
          category: "secret_in_changes",
          message: expect.stringContaining("could not be checked"),
        },
      },
    });
  });

  it("bundled reports the failed push before the bundle is declared", () => {
    const result = settle(publishing(), {
      kind: "bundled",
      headSha: PUBLISHED,
      byteSize: 10,
      push: "workflow_file_rejected",
    });
    expect(emitted(result.effects).slice(0, 2)).toEqual(["git.push.failed", "artifact.uploading"]);
    expect(result.effects[0]).toMatchObject({
      draft: { payload: { message: expect.stringContaining(".github/workflows") } },
    });
  });

  it("an unchanged tree and a failed snapshot report no commit and no push", () => {
    expect(emitted(settle(publishing(), { kind: "unchanged", headSha: HEAD_SHA }).effects)).toEqual(
      ["repository.checkpointed", "sandbox.checkpointed"],
    );
    // A failed snapshot made no commit, so there is no `git.*` to report; the
    // object settles the waiting publish on the checkpoint's own failure.
    expect(emitted(settle(publishing(), { kind: "failed", detail: "unknown" }).effects)).toEqual([
      "sandbox.checkpoint_failed",
    ]);
  });

  it("parents its snapshot on the agent's last commit and reports no final commit when the chain was pushed as it stood", () => {
    const TIP = "a".repeat(40);
    const started = run(
      { ...readyToPublish(), chainTip: TIP },
      frame(checkpointCreate("user_requested")),
    );
    expect(started.effects).toContainEqual(
      expect.objectContaining({ kind: "checkpoint", durableHeadSha: HEAD_SHA, parentSha: TIP }),
    );
    expect(started.state.checkpoint).toMatchObject({ publish: { parentSha: TIP } });
    // The tree was unchanged since the agent's commit: the head IS the tip.
    const pushedAsIs = settle(started.state, { kind: "pushed", headSha: TIP }, null);
    expect(emitted(pushedAsIs.effects)).toEqual([
      "git.push.completed",
      "repository.checkpointed",
      "sandbox.checkpointed",
    ]);
    expect(pushedAsIs.state.durableHead).toBe(TIP);
    expect(pushedAsIs.state.chainTip).toBeNull();
    // Work after the agent's last commit: one more commit on top, reported.
    const more = settle(started.state, { kind: "pushed", headSha: PUBLISHED });
    expect(emitted(more.effects)[0]).toBe("git.committed");
    expect(more.effects[0]).toMatchObject({ draft: { payload: { parentSha: TIP } } });
    expect(more.state.chainTip).toBeNull();
  });

  it("names the final commit after the title the agent gave, when it gave one", () => {
    const described: AgentState = {
      ...running(),
      described: { branchName: null, title: "Document the test command", body: null },
    };
    const ended = run(described, event({ kind: "session_idle" }));
    expect(ended.state.lastRun?.commitSubject).toBe("Document the test command");
  });

  describe("the note a landed push leaves for the agent", () => {
    const BRANCH = "oncue/readme-1a2b";
    const emittedJson = (outcome: StepOutcome): string =>
      JSON.stringify(outcome.effects.filter((effect) => effect.kind === "emit"));
    const promptOf = (outcome: StepOutcome) => {
      const prompt = outcome.effects.find((effect) => effect.kind === "prompt");
      if (prompt?.kind !== "prompt") {
        throw new Error(`no prompt among ${kinds(outcome.effects).join(", ")}`);
      }
      return prompt;
    };

    it("names the branch and the head's first 12 characters, and says the agent's Git may still report being ahead", () => {
      const note = pushNoteOf(BRANCH, PUBLISHED);
      expect(note).toContain(`The branch ${BRANCH} on GitHub`);
      expect(note).toContain(`commit ${PUBLISHED.slice(0, 12)},`);
      expect(note).not.toContain(PUBLISHED.slice(0, 13));
      expect(note).toMatch(/may still say you are ahead of the remote/);
      expect(note).toMatch(/not a message from the user/);
    });

    it("is set by a push someone asked for", () => {
      const result = settle(publishing(), { kind: "pushed", headSha: PUBLISHED });
      expect(result.state.pushNote).toBe(pushNoteOf(BRANCH, PUBLISHED));
    });

    it("names the grant's branch when the workspace had none yet", () => {
      const ready = readyToPublish();
      const workspace = ready.workspace as Extract<AgentState["workspace"], { kind: "ready" }>;
      const unnamed: AgentState = {
        ...ready,
        workspace: { ...workspace, branch: "main", taskBranch: null },
      };
      const started = run(unnamed, frame(checkpointCreate("user_requested")));
      const result = settle(started.state, { kind: "pushed", headSha: PUBLISHED });
      expect(result.state.pushNote).toBe(pushNoteOf(BRANCH, PUBLISHED));
    });

    it("is not set by a checkpoint's own push", () => {
      const started = run(readyToPublish(), frame(checkpointCreate("idle")));
      expect(started.state.checkpoint).toMatchObject({ publish: null });
      const result = settle(started.state, { kind: "pushed", headSha: PUBLISHED });
      expect(result.state.durableHead).toBe(PUBLISHED);
      expect(result.state.pushNote).toBeUndefined();
    });

    it.each([
      ["committed_only", { kind: "committed_only", headSha: PUBLISHED, push: "rejected" }],
      ["unchanged", { kind: "unchanged", headSha: HEAD_SHA }],
      ["failed", { kind: "failed", detail: "unknown" }],
    ] as const)("is not set when the publish settles %s", (_name, result) => {
      expect(settle(publishing(), result as CheckpointOutcome).state.pushNote).toBeUndefined();
    });

    it("rides the next prompt once, after the checks note and before the user's words, and never an event", () => {
      const pushed = settle(publishing(), { kind: "pushed", headSha: PUBLISHED });
      const note = pushNoteOf(BRANCH, PUBLISHED);
      expect(emittedJson(pushed)).not.toContain("OnCue pushed");
      const waiting: AgentState = {
        ...pushed.state,
        checksNote: `${CHECKS_NOTE_HEADER}\ntest: passed (exit code 0)`,
      };
      const next = run(
        waiting,
        frame(
          runStart({
            runId: "run_2",
            commandId: "cmd_2",
            messageId: "msg_2",
            continuesRunId: "run_1",
            text: "Did you push?",
          }),
        ),
      );
      expect(promptOf(next).text).toBe(
        `${CHECKS_NOTE_HEADER}\ntest: passed (exit code 0)\n]\n\n${note}\n\nDid you push?`,
      );
      expect(next.state.pushNote).toBeUndefined();
      // The user's message stays the user's words.
      expect(activeRun(next.state).instructionText).toBe("Did you push?");
      expect(emittedJson(next)).not.toContain("OnCue pushed");

      const held = run(next.state, {
        kind: "prompt_settled",
        turnBase: null,
        runId: "run_2",
        result: { kind: "held", conversation: "ses_1" },
      });
      expect(emittedJson(held)).not.toContain("OnCue pushed");
      const ended = run(held.state, event({ kind: "session_idle" }));
      expect(emittedJson(ended)).not.toContain("OnCue pushed");

      const after = run(
        { ...ended.state, run: { kind: "idle" } },
        frame(
          runStart({
            runId: "run_3",
            commandId: "cmd_3",
            messageId: "msg_3",
            continuesRunId: "run_2",
            text: "Thanks.",
          }),
        ),
      );
      expect(promptOf(after).text).not.toContain("OnCue pushed");
      expect(promptOf(after).text).toBe("Thanks.");
    });

    it("is not consumed by a checks-only run", () => {
      const pushed = settle(publishing(), { kind: "pushed", headSha: PUBLISHED }).state;
      const checks = run(
        pushed,
        frame(runStart({ runId: "run_2", commandId: "cmd_2", checksOnly: true })),
      );
      expect(kinds(checks.effects)).not.toContain("prompt");
      expect(checks.state.pushNote).toBe(pushNoteOf(BRANCH, PUBLISHED));
      expect(emittedJson(checks)).not.toContain("OnCue pushed");
    });
  });
});

/**
 * A repository whose definition declares no checks, so a run that changed
 * files ends at once (with the no-checks warning) and a test about what the
 * run leaves behind needs no check to settle.
 */
function uncheckedRepository(): AgentState {
  return { ...repositoryReady(), project: null };
}

const TURN_BASE = "1111111111111111111111111111111111111111";
const CHANGED_FILE = { path: "README.md", status: "modified" as const, additions: 1, deletions: 0 };

/** One run in a repository, from its start to the run-end build, with the turn measured as changing files or not. */
function endedInRepository(
  state: AgentState,
  text: string,
  runId: string,
  changed: boolean,
): StepOutcome {
  const started = run(
    state,
    frame(runStart({ text, runId, commandId: `cmd_${runId}`, messageId: `msg_${runId}` })),
  ).state;
  const held = run(started, {
    kind: "prompt_settled",
    turnBase: { sha: TURN_BASE, status: null },
    runId,
    result: { kind: "held", conversation: "ses_1" },
  }).state;
  const idle = run(held, event({ kind: "session_idle" })).state;
  const turn = {
    baseSha: TURN_BASE,
    headSha: END_SHA,
    files: changed ? [CHANGED_FILE] : [],
    additions: changed ? 1 : 0,
    deletions: 0,
    patch: {
      kind: "inline" as const,
      text: changed ? "diff --git a/README.md b/README.md\n+x\n" : "",
    },
    digest: "bb".repeat(32),
    truncated: false,
    paths: [],
    treeDigest: "",
  };
  return run(idle, {
    kind: "diffs_built",
    runId,
    purpose: "run_end",
    result: { kind: "built", headSha: END_SHA, status: null, turn, session: null },
  });
}

describe("what a publish's commit is named after", () => {
  const ended = (state: AgentState, text: string, runId: string, changed: boolean) =>
    endedInRepository(state, text, runId, changed).state;

  it("is the first instruction whose work is unpushed, not the run that asked for the push", () => {
    const worked = ended(uncheckedRepository(), "Add a README section.", "run_1", true);
    const asked = ended(worked, "Push this and open a draft PR", "run_2", false);
    expect(asked.unpublishedSubject).toBe("Add a README section.");
    expect(asked.lastRun).toMatchObject({ runId: "run_2", commitSubject: "Add a README section." });
  });

  it("starts over once a push has carried the work", () => {
    const pushed: AgentState = {
      ...ended(uncheckedRepository(), "Add a README section.", "run_1", true),
      unpublishedSubject: null,
    };
    expect(ended(pushed, "Fix the typo.", "run_2", true).lastRun).toMatchObject({
      commitSubject: "Fix the typo.",
    });
  });

  it("a Done run renames nothing and keeps how the last change's checks ended (record 14)", () => {
    const worked: AgentState = {
      ...ended(uncheckedRepository(), "Add a README section.", "run_1", true),
      unpublishedSubject: null,
    };
    const checked: AgentState = {
      ...worked,
      lastRun: worked.lastRun === null ? null : { ...worked.lastRun, verification: "passing" },
    };
    const done = endedInRepository(checked, "What does this repository do?", "run_2", false);
    expect(emitted(done.effects)).toContain("run.completed");
    expect(done.state.unpublishedSubject).toBeNull();
    expect(done.state.lastRun).toMatchObject({
      runId: "run_2",
      conversation: "ses_1",
      commitSubject: "Add a README section.",
      verification: "passing",
    });
  });
});

describe("checks on request (record 14)", () => {
  const CHECKS_TEXT = "Run the repository's checks.";

  it("starts without prompting OpenCode, and goes straight to the run-end build with no turn base", () => {
    const result = run(repositoryReady(), frame(runStart({ checksOnly: true, text: CHECKS_TEXT })));
    expect(kinds(result.effects)).not.toContain("prompt");
    expect(emitted(result.effects)).toEqual(["run.started"]);
    expect(result.effects).toContainEqual(
      expect.objectContaining({ kind: "build_diffs", purpose: "run_end", turnBaseSha: null }),
    );
    expect(activeRun(result.state)).toMatchObject({
      checksOnly: true,
      phase: "diffing",
      conversation: null,
    });
  });

  it("verifies even when nothing changed since the last check", () => {
    const started = run(
      repositoryReady(),
      frame(runStart({ checksOnly: true, text: CHECKS_TEXT })),
    ).state;
    const unchanged = {
      baseSha: TURN_BASE,
      headSha: END_SHA,
      files: [],
      additions: 0,
      deletions: 0,
      patch: { kind: "inline" as const, text: "" },
      digest: "cc".repeat(32),
      truncated: false,
      paths: [],
      treeDigest: "",
    };
    const result = run(started, {
      kind: "diffs_built",
      runId: "run_1",
      purpose: "run_end",
      result: { kind: "built", headSha: END_SHA, status: null, turn: unchanged, session: null },
    });
    expect(emitted(result.effects)).toContain("verification.started");
    expect(emitted(result.effects)).not.toContain("run.completed");
  });

  it("with no repository says no checks were declared rather than ending Done", () => {
    const result = run(ready(), frame(runStart({ checksOnly: true, text: CHECKS_TEXT })));
    expect(emitted(result.effects)).toEqual(["run.started", "run.completed_with_warnings"]);
  });

  it("says it ran the checks and asked the agent nothing, not that the agent was silent", () => {
    const result = run(ready(), frame(runStart({ checksOnly: true, text: CHECKS_TEXT })));
    expect(result.effects).toContainEqual(
      expect.objectContaining({
        kind: "emit",
        draft: expect.objectContaining({
          type: "run.completed_with_warnings",
          payload: expect.objectContaining({
            summary: expect.objectContaining({ whatChanged: CHECKS_ONLY_WHAT_CHANGED }),
          }),
        }),
      }),
    );
  });

  it("keeps the agent's conversation: the next message continues from the checks run", () => {
    const worked = endedInRepository(
      uncheckedRepository(),
      "Add a README section.",
      "run_1",
      true,
    ).state;
    const checks = run(
      worked,
      frame(
        runStart({
          checksOnly: true,
          text: CHECKS_TEXT,
          runId: "run_2",
          commandId: "cmd_run_2",
          messageId: "msg_run_2",
          continuesRunId: "run_1",
        }),
      ),
    ).state;
    const finished = run(checks, {
      kind: "diffs_built",
      runId: "run_2",
      purpose: "run_end",
      result: { kind: "built", headSha: END_SHA, status: null, turn: null, session: null },
    }).state;
    expect(finished.run).toEqual({ kind: "idle" });
    expect(finished.unpublishedSubject).toBe("Add a README section.");
    expect(finished.lastRun).toMatchObject({
      runId: "run_2",
      conversation: "ses_1",
      commitSubject: "Add a README section.",
      promptedMessageIds: ["msg_run_1", "msg_run_2"],
    });
    const next = run(
      finished,
      frame(
        runStart({
          text: "Now fix the typo.",
          runId: "run_3",
          commandId: "cmd_run_3",
          messageId: "msg_run_3",
          continuesRunId: "run_2",
        }),
      ),
    );
    expect(next.effects).toContainEqual(
      expect.objectContaining({ kind: "prompt", conversation: "ses_1" }),
    );
  });
});

describe("commitSubjectFor", () => {
  it("is the instruction's first line, trimmed and cut to a subject's length", () => {
    expect(commitSubjectFor("  Fix the login bug  \n\nIt fails on Safari.")).toBe(
      "Fix the login bug",
    );
    expect(commitSubjectFor("x".repeat(200))).toHaveLength(COMMIT_SUBJECT_CHARS);
    expect(commitSubjectFor(`${"y".repeat(71)} z tail`)).toBe("y".repeat(71));
  });

  it("falls back when the instruction has no words on its first line", () => {
    expect(commitSubjectFor("   ")).toBe("Update from OnCue");
  });
});

describe("a held secret call, as OpenCode 1.18.30 really sends it", () => {
  // The three frames OpenCode emits, in order, for a held tool-server call:
  // the part pending with no input, the permission, then the part running
  // with its input.
  const part = (status: "pending" | "running", input: Record<string, unknown>) => ({
    kind: "runtime_event" as const,
    event: {
      kind: "tool_part" as const,
      messageId: "msg_1",
      part: {
        callId: "toolu_double_secret",
        tool: "oncue_secret_request",
        status,
        title: null,
        input,
        output: null,
        error: null,
        exitCode: null,
        startedAtMs: status === "running" ? 1 : null,
        endedAtMs: null,
      },
    },
  });

  it("sends approval.requested once the running part shows the name", () => {
    const running = repositoryRunning();
    const pending = run(running, part("pending", {}));
    const asked = run(pending.state, {
      kind: "runtime_event",
      event: {
        kind: "permission_asked",
        requestId: "per_1",
        permission: "oncue_secret_request",
        callId: "toolu_double_secret",
      },
    });
    expect(asked.state.secrets.waiting).toMatchObject({ callId: "toolu_double_secret" });
    const shown = run(asked.state, part("running", { name: "STRIPE_TEST_KEY" }));
    expect(emitted(shown.effects)).toContain("approval.requested");
    expect(shown.state.secrets.waiting).toMatchObject({ name: "STRIPE_TEST_KEY", asked: true });
  });
});

describe("a launch grant's files come before the run's first prompt", () => {
  const launchGrant = () =>
    grant(
      buildGrantFrame(IDENTITY, {
        kind: "secret",
        grantId: "grant_launch",
        expiresAt: "2026-09-21T00:10:00.000Z",
        secrets: [{ name: "DATABASE_URL", value: "fake-database-url-0001" }],
        requestRef: null,
      }),
    );

  it("holds run.start while the supervisor is writing, and prompts once it has answered", () => {
    const granted = run(ready(), launchGrant());
    expect(granted.effects.map((effect) => effect.kind)).toContain("write_secrets");
    expect(granted.state.secrets.writes).toHaveLength(1);

    const started = run(granted.state, frame(runStart()));
    expect(started.effects.map((effect) => effect.kind)).not.toContain("prompt");
    expect(started.effects.map((effect) => effect.kind)).toContain("ack");
    expect(started.state.pendingStart).not.toBeNull();
    expect(started.state.run.kind).toBe("idle");

    const written = run(started.state, {
      kind: "secrets_written",
      grantId: "grant_launch",
      failedNames: [],
    });
    expect(written.effects.map((effect) => effect.kind)).toContain("prompt");
    expect(written.state.pendingStart).toBeNull();
    expect(written.state.run.kind).toBe("active");
    expect(JSON.stringify(written)).not.toContain("fake-database-url-0001");
  });

  it("a cancel of a start held for the files drops it, and the files' arrival prompts nothing", () => {
    const granted = run(ready(), launchGrant());
    const held = run(granted.state, frame(runStart()));
    const cancelled = run(held.state, frame(cancel()));
    expect(cancelled.effects).toEqual([
      { kind: "ack", ref: { commandId: "cmd_cancel" }, outcome: { kind: "accepted" } },
    ]);
    expect(cancelled.state.pendingStart).toBeNull();
    const written = run(cancelled.state, {
      kind: "secrets_written",
      grantId: "grant_launch",
      failedNames: [],
    });
    expect(written.effects.map((effect) => effect.kind)).not.toContain("prompt");
    expect(written.state.run).toEqual({ kind: "idle" });
  });

  it("says a held start failed when the runtime exits before it was prompted", () => {
    const granted = run(ready(), launchGrant());
    const held = run(granted.state, frame(runStart()));
    expect(held.state.pendingStart).not.toBeNull();
    const exited = run(held.state, { kind: "runtime_exited", code: 1, signal: null });
    expect(emitted(exited.effects)).toContain("run.failed");
    expect(exited.state.pendingStart).toBeNull();
  });

  it("prompts at once when nothing is being written", () => {
    const started = run(ready(), frame(runStart()));
    expect(started.effects.map((effect) => effect.kind)).toContain("prompt");
  });
});

describe("the git_push tool (record 07)", () => {
  const policy = (push: "never" | "manual" | "auto", pullRequest = "manual") => ({
    version: 1,
    commit: "auto",
    push,
    pullRequest,
    planApproval: "proceed",
    fileEdits: "allowed",
  });
  const withPolicy = (
    state: AgentState,
    push: "never" | "manual" | "auto",
    pullRequest = "manual",
  ) => ({ ...state, policy: policy(push, pullRequest) }) as AgentState;
  function running(toggle?: "push" | "push_and_pull_request"): AgentState {
    const started = run(
      repositoryReady(),
      frame(
        command("run.start", {
          ...(toggle === undefined ? {} : { gitAllowance: toggle }),
          instruction: { messageId: "msg_1", text: "Ship it.", attachments: [] },
          model: {
            provider: "anthropic",
            modelId: "claude-sonnet-5",
            modelConnectionId: "conn_1",
            authenticationType: "api_key",
            contextWindow: 200_000,
            effort: null,
          },
          continuesRunId: null,
        }),
      ),
    ).state;
    return run(started, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    }).state;
  }
  const ask = (openPullRequest: boolean, userAsked = false): AgentInput => ({
    kind: "push_tool_called",
    call: { openPullRequest, userAsked },
  });
  const call = (openPullRequest: boolean, userAsked = false) => ({ openPullRequest, userAsked });
  /** The agent has described its pull request in this generation. */
  const described = (state: AgentState): AgentState => ({
    ...state,
    described: { branchName: null, title: "Fix the redirect loop", body: null },
  });

  it("pushes by the session's setting, a click's allowance, or the user's own message, and offers otherwise", () => {
    // Before a policy arrives the default stands: the agent may ask, and the ask is an offer.
    expect(agentPushStanding(running())).toEqual({ standing: "offer", pullRequest: false });
    expect(agentPushStanding(withPolicy(running(), "manual"), call(true))).toEqual({
      standing: "offer",
      pullRequest: true,
    });
    expect(agentPushStanding(withPolicy(running("push"), "manual"))).toMatchObject({
      standing: "push",
    });
    expect(agentPushStanding(withPolicy(running(), "manual"), call(false, true))).toMatchObject({
      standing: "push",
    });
    expect(agentPushStanding(withPolicy(running(), "auto"), call(true))).toEqual({
      standing: "push",
      pullRequest: true,
    });
    // Pull requests turned off altogether stay off, whoever asked.
    expect(agentPushStanding(withPolicy(running(), "auto", "never"), call(true, true))).toEqual({
      standing: "push",
      pullRequest: false,
    });
  });

  it("does not ask at all when pushing is off or the user kept it to themselves", () => {
    expect(agentPushStanding(withPolicy(running("push"), "never"), call(true, true))).toEqual({
      standing: "off",
      pullRequest: false,
    });
    const onlyMe = {
      ...withPolicy(running(), "manual"),
      policy: { ...policy("manual"), agentPush: "off" },
    } as AgentState;
    expect(agentPushStanding(onlyMe, call(true, true))).toEqual({
      standing: "off",
      pullRequest: false,
    });
    expect(pushToolAnswer(onlyMe, call(false))).toMatchObject({
      isError: true,
      text: expect.stringContaining("they can press Push"),
    });
    expect(emitted(run(onlyMe, ask(false, true)).effects)).toEqual([]);
  });

  it("answers the model from the bridge's own view: no run, an offer, or a push", () => {
    expect(pushToolAnswer(withPolicy(repositoryReady(), "auto"), call(false))).toEqual({
      text: "Not asked: no run is active.",
      isError: true,
    });
    const offered = pushToolAnswer(described(withPolicy(running(), "manual")), call(true));
    expect(offered.isError).toBe(false);
    expect(offered.text).toContain("Offered.");
    expect(offered.text).toContain("and open a draft pull request");
    expect(offered.text).toContain("Do not ask again in words");
    const pushed = pushToolAnswer(withPolicy(running(), "manual"), call(false, true));
    expect(pushed.isError).toBe(false);
    expect(pushed.text).toContain("when your reply ends");
    expect(pushToolAnswer(withPolicy(running(), "auto", "never"), call(true)).text).toContain(
      "Pull requests are off",
    );
  });

  it("asks the object whenever the agent may ask, and says when the user's message asked", () => {
    const offer = run(described(withPolicy(running(), "manual")), ask(true));
    expect(emitted(offer.effects)).toEqual(["git.push.asked"]);
    expect(offer.effects[0]).toMatchObject({
      draft: { runId: "run_1", payload: { openPullRequest: true } },
    });
    // The flag is written only when set, so an offer's payload is as it always was.
    expect(
      (offer.effects[0] as { draft: { payload: Record<string, unknown> } }).draft.payload,
    ).not.toHaveProperty("userAsked");
    const asked = run(withPolicy(running(), "manual"), ask(false, true));
    expect(asked.effects[0]).toMatchObject({
      draft: { payload: { openPullRequest: false, userAsked: true } },
    });
    const noPullRequests = run(withPolicy(running(), "auto", "never"), ask(true));
    expect(noPullRequests.effects[0]).toMatchObject({
      draft: { payload: { openPullRequest: false } },
    });
    expect(emitted(run(withPolicy(repositoryReady(), "auto"), ask(false)).effects)).toEqual([]);
  });

  it("holds an ask that opens a pull request until the agent has described it", () => {
    const manual = withPolicy(running(), "manual");
    const answer = pushToolAnswer(manual, call(true));
    expect(answer).toEqual({ text: DESCRIBE_FIRST_ANSWER, isError: true });
    expect(answer.text).toContain("Call pull_request_describe now");
    expect(answer.text).toContain("then call git_push again with the same arguments");
    expect(emitted(run(manual, ask(true)).effects)).toEqual([]);
    expect(emitted(run(manual, ask(true, true)).effects)).toEqual([]);
    // A push alone needs no description, and pull requests turned off need none either.
    expect(emitted(run(manual, ask(false)).effects)).toEqual(["git.push.asked"]);
    expect(emitted(run(withPolicy(running(), "auto", "never"), ask(true)).effects)).toEqual([
      "git.push.asked",
    ]);
    expect(pushToolAnswer(withPolicy(running(), "auto", "never"), call(true)).isError).toBe(false);
    // A description with only a body counts.
    const bodyOnly = {
      ...manual,
      described: { branchName: null, title: null, body: "What changed." },
    } as AgentState;
    expect(pushToolAnswer(bodyOnly, call(true)).isError).toBe(false);
  });

  it("lets the ask through once the agent describes, in this generation or an earlier one", () => {
    const manual = withPolicy(running(), "manual");
    const afterDescribe = run(manual, {
      kind: "describe_tool_called",
      call: { branchName: null, title: "Fix the redirect loop", body: "It looped." },
    }).state;
    expect(pushToolAnswer(afterDescribe, call(true)).text).toContain("Offered.");
    expect(emitted(run(afterDescribe, ask(true)).effects)).toEqual(["git.push.asked"]);

    // A resumed generation's bridge saw no describe call: the object's policy
    // frame says the session holds a description, and that survives a later
    // policy frame that does not repeat it.
    const resumed = run(running(), {
      kind: "frame",
      frame: { kind: "policy", policy: policy("manual"), pullRequestDescribed: true },
    } as AgentInput).state;
    expect(resumed.describedEarlier).toBe(true);
    expect(pushToolAnswer(resumed, call(true)).text).toContain("Offered.");
    const later = run(resumed, {
      kind: "frame",
      frame: { kind: "policy", policy: policy("auto") },
    } as AgentInput).state;
    expect(later.describedEarlier).toBe(true);
    expect(emitted(run(later, ask(true)).effects)).toEqual(["git.push.asked"]);

    // Without the object's word, a fresh generation must describe again.
    const fresh = run(running(), {
      kind: "frame",
      frame: { kind: "policy", policy: policy("manual") },
    } as AgentInput).state;
    expect(pushToolAnswer(fresh, call(true)).text).toBe(DESCRIBE_FIRST_ANSWER);
  });

  it("widens the toggle with a steer and never narrows it", () => {
    const steer = (toggle: "push" | "push_and_pull_request" | undefined) =>
      frame(
        command(
          "run.follow_up",
          {
            messageId: `msg_${toggle ?? "none"}`,
            text: "and push",
            attachments: [],
            delivery: "steer_current_run",
            ...(toggle === undefined ? {} : { gitAllowance: toggle }),
          },
          { runId: "run_1", commandId: `cmd_steer_${toggle ?? "none"}` },
        ),
      );
    const plain = withPolicy(running(), "manual");
    const widened = run(plain, steer("push")).state;
    expect(widened.run).toMatchObject({ gitAllowance: "push" });
    const kept = run(withPolicy(running("push_and_pull_request"), "manual"), steer("push")).state;
    expect(kept.run).toMatchObject({ gitAllowance: "push_and_pull_request" });
    const unchanged = run(withPolicy(running("push"), "manual"), steer(undefined)).state;
    expect(unchanged.run).toMatchObject({ gitAllowance: "push" });
  });
});

describe("the branch_rename tool (record 07)", () => {
  const call = { name: "Login redirect fix", userAsked: true } as const;
  const ask: AgentInput = { kind: "rename_tool_called", call };

  it("reports the ask to the object for the active run, with the person's words", () => {
    const asked = run(repositoryRunning(), ask);
    expect(emitted(asked.effects)).toEqual(["git.branch.rename_asked"]);
    expect(asked.effects[0]).toMatchObject({
      draft: { runId: "run_1", payload: { words: "Login redirect fix", userAsked: true } },
    });
  });

  it("reports nothing with no run, or with no repository", () => {
    expect(emitted(run(repositoryReady(), ask).effects)).toEqual([]);
    expect(emitted(run(running(), ask).effects)).toEqual([]);
    expect(renameToolAnswer(repositoryReady(), call)).toEqual({
      text: "Not asked: no run is active.",
      isError: true,
    });
    expect(renameToolAnswer(running(), call).isError).toBe(true);
  });

  it("tells the model the name the rule gives the words, and that OnCue may still refuse", () => {
    const state = {
      ...repositoryRunning(),
      sessionId: "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e6f",
    } as AgentState;
    const answer = renameToolAnswer(state, call);
    expect(answer.isError).toBe(false);
    expect(answer.text).toContain("oncue/login-redirect-fix-5e6f");
    expect(answer.text).toContain("unless it refuses");
    expect(answer.text).toContain("Do not rename, create or switch branches with Git");
    // An id the rule cannot take hex from names no branch it cannot keep to.
    expect(renameToolAnswer(repositoryRunning(), call).text).toContain(
      "a name made from those words",
    );
  });
});

describe("the git_commit tool (record 07, Commits)", () => {
  const TIP = "a".repeat(40);
  const NEXT = "b".repeat(40);
  const call = (requestId = "req_1"): AgentInput => ({
    kind: "commit_tool_called",
    requestId,
    call: { message: "Fix the redirect\n\nIt looped." },
  });
  const measured: DiffReport = {
    baseSha: HEAD_SHA,
    headSha: TIP,
    files: [{ path: "src/redirect.ts", status: "modified", additions: 3, deletions: 1 }],
    additions: 3,
    deletions: 1,
    paths: [],
    treeDigest: "",
    patch: { kind: "inline", text: "diff" },
    digest: "cc".repeat(32),
    truncated: false,
  };

  const autoCommit = {
    version: 1,
    commit: "auto",
    push: "manual",
    pullRequest: "manual",
    planApproval: "proceed",
    fileEdits: "allowed",
  } as const;
  const policyFrame = (commit: "auto" | "manual", version = 1): AgentInput => ({
    kind: "frame",
    frame: { kind: "policy", policy: { ...autoCommit, commit, version } },
  });

  /** A run on a repository, prompted and held by OpenCode, under the object's default policy. */
  function runningOnRepository(): AgentState {
    const started = run(run(repositoryReady(), policyFrame("auto")).state, frame(runStart())).state;
    return run(started, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "ses_1" },
    }).state;
  }

  // Narrowing applies at once, so the tool reads the latest policy on every
  // call, and a policy that never arrived is not permission (records 07, 09).
  describe("the session's commit policy", () => {
    it("refuses and commits nothing when the user asked not to commit", () => {
      const result = run(run(runningOnRepository(), policyFrame("manual", 2)).state, call());
      expect(result.effects).toEqual([
        expect.objectContaining({ kind: "commit_answer", requestId: "req_1", isError: true }),
      ]);
      const text = (result.effects[0] as { text: string }).text;
      expect(text).toContain("the user asked not to commit until they say so");
      expect(text).toContain("nothing is lost");
      expect(result.state.commitInFlight).toBeNull();
      // A refusal does not use up the run's allowance.
      expect(result.state.commitsThisRun).toBe(0);
    });

    it("refuses when no policy has reached the sandbox", () => {
      const noPolicy = { ...runningOnRepository(), policy: null };
      const result = run(noPolicy, call());
      expect(result.effects).toEqual([
        expect.objectContaining({ kind: "commit_answer", isError: true }),
      ]);
      expect((result.effects[0] as { text: string }).text).toContain("has not reached the sandbox");
      expect(result.state.commitInFlight).toBeNull();
    });

    it("stops mid-run the moment the user narrows, and commits again once they allow it", () => {
      const first = run(runningOnRepository(), call("req_1"));
      expect(first.effects[0]).toMatchObject({ kind: "commit_work" });
      const settled = run(first.state, {
        kind: "commit_settled",
        requestId: "req_1",
        result: { kind: "committed", sha: TIP, parentSha: HEAD_SHA, commit: null },
      }).state;

      const narrowed = run(settled, policyFrame("manual", 2)).state;
      const refused = run(narrowed, call("req_2"));
      expect(refused.effects[0]).toMatchObject({ kind: "commit_answer", isError: true });

      const widened = run(narrowed, policyFrame("auto", 3)).state;
      const allowed = run(widened, call("req_3"));
      expect(allowed.effects[0]).toMatchObject({ kind: "commit_work", parentSha: TIP });
    });
  });

  it("asks for a snapshot parented on the durable head, one call at a time, and answers refusals to the model", () => {
    const asked = run(runningOnRepository(), call());
    expect(asked.effects).toEqual([
      {
        kind: "commit_work",
        requestId: "req_1",
        runId: "run_1",
        message: "Fix the redirect\n\nIt looped.",
        parentSha: HEAD_SHA,
        author: null,
        secondParent: null,
      },
    ]);
    expect(asked.state).toMatchObject({
      commitInFlight: { requestId: "req_1", message: "Fix the redirect\n\nIt looped." },
      commitsThisRun: 1,
    });
    const second = run(asked.state, call("req_2"));
    expect(second.effects).toEqual([
      expect.objectContaining({ kind: "commit_answer", requestId: "req_2", isError: true }),
    ]);
    expect((second.effects[0] as { text: string }).text).toContain("still being made");
  });

  it.each([
    ["no active run", repositoryReady(), "no run is active"],
    [
      "a checkpoint in flight",
      {
        ...runningOnRepository(),
        checkpoint: {
          kind: "running",
          commandId: "c",
          checkpointId: "k",
          reason: "idle",
          runId: "run_1",
          startedAtMs: 0,
          publish: null,
          pushedBranch: null,
        },
      },
      "checkpoint is in progress",
    ],
    [
      "the run's bound reached",
      { ...runningOnRepository(), commitsThisRun: MAX_COMMITS_PER_RUN },
      "the most a run may",
    ],
  ] as const)("refuses with %s", (_name, state, why) => {
    const result = run(state as AgentState, call());
    expect(result.effects).toEqual([
      expect.objectContaining({ kind: "commit_answer", requestId: "req_1", isError: true }),
    ]);
    expect((result.effects[0] as { text: string }).text).toContain(why);
    expect(result.state.commitInFlight).toBeNull();
  });

  it("takes the session owner from the git grant as the author of the agent's commits", () => {
    const AUTHOR = { name: "octocat", email: "583231+octocat@users.noreply.github.com" };
    expect(run(initial(), grant(gitGrant({ commitAuthor: AUTHOR }))).state.commitAuthor).toEqual(
      AUTHOR,
    );
    expect(run(initial(), grant(gitGrant())).state.commitAuthor).toBeNull();
    const authored: AgentState = { ...runningOnRepository(), commitAuthor: AUTHOR };
    const asked = run(authored, call());
    expect(asked.effects[0]).toMatchObject({ kind: "commit_work", author: AUTHOR });
    const settled = run(asked.state, {
      kind: "commit_settled",
      requestId: "req_1",
      result: { kind: "committed", sha: TIP, parentSha: HEAD_SHA, commit: null },
    });
    expect(settled.effects[0]).toMatchObject({
      draft: { payload: { authorType: "agent", authorName: "octocat" } },
    });
  });

  it("a commit becomes the chain's tip and is reported as the agent's, with its message and measured files", () => {
    const asked = run(runningOnRepository(), call()).state;
    const settled = run(asked, {
      kind: "commit_settled",
      requestId: "req_1",
      result: { kind: "committed", sha: TIP, parentSha: HEAD_SHA, commit: measured },
    });
    expect(settled.state.chainTip).toBe(TIP);
    expect(settled.state.commitInFlight).toBeNull();
    expect(emitted(settled.effects)).toEqual(["git.committed"]);
    expect(settled.effects[0]).toMatchObject({
      draft: {
        runId: "run_1",
        payload: {
          commitSha: TIP,
          parentSha: HEAD_SHA,
          branch: "oncue/readme-1a2b",
          message: "Fix the redirect\n\nIt looped.",
          authorType: "agent",
          files: measured.files,
          additions: 3,
          deletions: 1,
          verificationState: "none",
          policy: { policyVersion: 1, rule: "auto_commit", approvalId: null },
        },
      },
    });
    // The next commit is parented on the tip, and a checkpoint is too.
    const next = run(settled.state, call("req_2"));
    expect(next.effects[0]).toMatchObject({ kind: "commit_work", parentSha: TIP });
    const chained = run(next.state, {
      kind: "commit_settled",
      requestId: "req_2",
      result: { kind: "committed", sha: NEXT, parentSha: TIP, commit: null },
    });
    expect(chained.state.chainTip).toBe(NEXT);
    expect(chained.effects[0]).toMatchObject({ draft: { payload: { files: [], parentSha: TIP } } });
  });

  it("an unchanged tree or a failed snapshot changes nothing but the slot, and a stale settle is ignored", () => {
    const asked = run(runningOnRepository(), call()).state;
    const unchanged = run(asked, {
      kind: "commit_settled",
      requestId: "req_1",
      result: { kind: "unchanged", sha: HEAD_SHA },
    });
    expect(unchanged.state.chainTip).toBeNull();
    expect(unchanged.state.commitInFlight).toBeNull();
    expect(kinds(unchanged.effects)).toEqual(["log"]);
    const failed = run(asked, {
      kind: "commit_settled",
      requestId: "req_1",
      result: { kind: "failed", detail: "add_failed" },
    });
    expect(failed.state.chainTip).toBeNull();
    expect(kinds(failed.effects)).toEqual(["log"]);
    const stale = run(asked, {
      kind: "commit_settled",
      requestId: "req_other",
      result: { kind: "unchanged", sha: HEAD_SHA },
    });
    expect(stale.state).toBe(asked);
  });

  it("keeps a commit that settles after its run ended as the chain's tip, without an event", () => {
    const asked = run(runningOnRepository(), call()).state;
    const ended = { ...asked, run: { kind: "idle" } as const };
    const settled = run(ended, {
      kind: "commit_settled",
      requestId: "req_1",
      result: { kind: "committed", sha: TIP, parentSha: HEAD_SHA, commit: null },
    });
    expect(settled.state.chainTip).toBe(TIP);
    expect(kinds(settled.effects)).toEqual(["log"]);
  });

  it("a new run starts its count over", () => {
    const counted = { ...runningOnRepository(), commitsThisRun: 7 };
    const wound = { ...counted, run: { kind: "idle" } as const };
    const next = run(wound, frame(runStart({ commandId: "cmd_2", messageId: "msg_2" })));
    expect(next.state.commitsThisRun).toBe(0);
  });
});

describe("a question the harness waits on (record 12)", () => {
  const QUESTION = {
    id: "q1",
    header: "Database",
    text: "Which database?",
    options: [
      { label: "Postgres", description: "Relational" },
      { label: "SQLite", description: "One file" },
    ],
    multiple: false,
    allowOther: true,
  };
  const asked: AgentInput = {
    kind: "runtime_event",
    event: {
      kind: "question_asked",
      requestId: "que_1",
      callId: "call_q",
      questions: [QUESTION],
      askedCount: 1,
    },
  };
  const questionFrame = (
    outcome: "answered" | "dismissed" | "refused",
    answers: string[][] | null = null,
  ): AgentInput => ({
    kind: "frame",
    frame: { kind: "question", requestRef: "id_1", outcome, answers },
  });

  it("sends question.asked under its own reference and waits", () => {
    const step = run(repositoryRunning(), asked);
    expect(emitted(step.effects)).toEqual(["question.asked"]);
    const draft = step.effects.find((effect) => effect.kind === "emit");
    expect(draft).toMatchObject({
      draft: {
        runId: "run_1",
        payload: { questionId: "id_1", toolCallId: "call_q", questions: [QUESTION] },
      },
    });
    expect(step.state.questions.waiting).toMatchObject({ requestId: "que_1", ref: "id_1" });
  });

  it("answers the harness on the object's answer, and dismisses on its dismissal", () => {
    const waiting = run(repositoryRunning(), asked).state;
    const answered = run(waiting, questionFrame("answered", [["SQLite"]]));
    expect(answered.effects).toEqual([
      {
        kind: "reply_question",
        requestId: "que_1",
        reply: { kind: "answer", answers: [["SQLite"]] },
      },
    ]);
    expect(answered.state.questions.waiting).toBeNull();
    expect(run(waiting, questionFrame("dismissed")).effects).toEqual([
      {
        kind: "reply_question",
        requestId: "que_1",
        reply: { kind: "dismiss", reason: "dismissed" },
      },
    ]);
  });

  it("dismisses a question asked with no running run", () => {
    const step = run(ready(), asked);
    expect(kinds(step.effects)).toEqual(["reply_question", "log"]);
    expect(emitted(step.effects)).toEqual([]);
  });

  it("forgets a question the harness settled itself", () => {
    const waiting = run(repositoryRunning(), asked).state;
    const settledByHarness = run(waiting, {
      kind: "runtime_event",
      event: { kind: "question_settled", requestId: "que_1" },
    });
    expect(settledByHarness.state.questions.waiting).toBeNull();
    expect(kinds(settledByHarness.effects)).toEqual(["log"]);
  });

  it("dismisses the waiting question when the run ends", () => {
    const waiting = run(repositoryRunning(), asked).state;
    const cancelled = run(waiting, frame(cancel()));
    expect(cancelled.state.questions.waiting).not.toBeNull();
    const ended = run(cancelled.state, {
      kind: "runtime_event",
      event: { kind: "session_idle" },
    });
    expect(ended.effects).toContainEqual({
      kind: "reply_question",
      requestId: "que_1",
      reply: { kind: "dismiss", reason: "run_ended" },
    });
    expect(ended.state.questions.waiting).toBeNull();
  });

  it("dismisses the waiting question on shutdown", () => {
    const waiting = run(repositoryRunning(), asked).state;
    const stopped = run(waiting, frame(shutdown()));
    expect(stopped.effects).toContainEqual({
      kind: "reply_question",
      requestId: "que_1",
      reply: { kind: "dismiss", reason: "run_ended" },
    });
    expect(stopped.state.questions.waiting).toBeNull();
  });
});

describe("the setup step (record 08)", () => {
  const SETUP_PROJECT: ResolvedDefinition = {
    ...PROJECT,
    setup: { value: "pnpm install --frozen-lockfile", source: "detected" },
  };

  /** Cloned with a setup command and handed over; the model grant held. */
  function cloned(project: ResolvedDefinition = SETUP_PROJECT): StepOutcome {
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, grant(modelGrant({ workspace: "repository" }))).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project, install: null },
    }).state;
    return run(state, { kind: "chown_settled", ok: true, detail: "ok" });
  }

  function setupId(state: AgentState): string {
    if (state.setup?.kind !== "running") {
      throw new Error("expected setup to be running");
    }
    return state.setup.checkRunId;
  }

  const drafts = (outcome: StepOutcome) =>
    outcome.effects.flatMap((effect) => (effect.kind === "emit" ? [effect.draft] : []));

  it("runs setup after the hand-over and holds the harness until it is done", () => {
    const handed = cloned();
    expect(kinds(handed.effects)).toEqual(["emit", "run_setup"]);
    expect(drafts(handed)[0]).toMatchObject({
      type: "environment.setup",
      payload: { phase: "started", source: "detected", command: "pnpm install --frozen-lockfile" },
    });
    expect(handed.effects).toContainEqual({
      kind: "run_setup",
      checkRunId: setupId(handed.state),
      command: "pnpm install --frozen-lockfile",
    });
    expect(handed.state.runtime).toEqual({ kind: "not_started" });

    // A second model grant during setup starts nothing.
    const regranted = run(
      handed.state,
      grant(modelGrant({ workspace: "repository", grantId: "grant_model_2" })),
    );
    expect(regranted.effects.some((effect) => effect.kind === "start_runtime")).toBe(false);

    const ran = run(handed.state, {
      kind: "setup_settled",
      checkRunId: setupId(handed.state),
      outcome: { kind: "exited", exitCode: 0, timedOut: false, durationMs: 4000, tail: "done" },
    });
    expect(kinds(ran.effects)).toEqual(["quiesce_agent"]);
    const quiet = run(ran.state, { kind: "quiesce_settled", remaining: 0 });
    expect(kinds(quiet.effects)).toEqual(["scan_after_setup"]);
    const clean = run(quiet.state, {
      kind: "setup_scan_settled",
      outcome: { kind: "clean", files: 10, bytes: 100 },
    });
    expect(kinds(clean.effects)).toEqual(["emit", "start_runtime"]);
    expect(drafts(clean)[0]).toMatchObject({
      type: "environment.setup",
      payload: {
        phase: "finished",
        outcome: "succeeded",
        exitCode: 0,
        durationMs: 4000,
        outputTail: null,
      },
    });
    expect(clean.state.setup).toEqual({ kind: "done", failed: false });
  });

  it("starts the agent anyway after a failed or timed-out setup, with the output's tail", () => {
    for (const [ran, outcome] of [
      [
        { kind: "exited", exitCode: 1, timedOut: false, durationMs: 300, tail: "ERR_PNPM" },
        "failed",
      ],
      [
        { kind: "exited", exitCode: null, timedOut: true, durationMs: 300, tail: "slow" },
        "timed_out",
      ],
      [{ kind: "could_not_run", detail: "refused: already_running" }, "could_not_run"],
    ] as const) {
      const handed = cloned();
      let state = run(handed.state, {
        kind: "setup_settled",
        checkRunId: setupId(handed.state),
        outcome: ran,
      }).state;
      state = run(state, { kind: "quiesce_settled", remaining: 0 }).state;
      const finished = run(state, {
        kind: "setup_scan_settled",
        outcome: { kind: "clean", files: 0, bytes: 0 },
      });
      expect(drafts(finished)[0]).toMatchObject({ payload: { phase: "finished", outcome } });
      expect(drafts(finished)[0]?.payload).toHaveProperty("outputTail");
      expect(kinds(finished.effects)).toContain("start_runtime");
    }
  });

  it.each([
    [
      "a setup-only value left in a file",
      { kind: "found", paths: ["/workspace/.npmrc"], count: 1, files: 3, bytes: 40 } as const,
      0,
      "secret_left",
    ],
    [
      "a scan that failed",
      { kind: "failed", reason: "timed_out", files: 0, bytes: 0 } as const,
      0,
      "unchecked",
    ],
    ["a scan that could not be asked", null, 0, "unchecked"],
    ["processes setup left running", null, 2, "processes_left"],
    ["a quiesce that could not be asked", null, null, "processes_left"],
  ])("never starts the agent after %s, and says why", (_name, scanned, remaining, blocked) => {
    const handed = cloned();
    let state = run(handed.state, {
      kind: "setup_settled",
      checkRunId: setupId(handed.state),
      outcome: { kind: "exited", exitCode: 0, timedOut: false, durationMs: 1, tail: "" },
    }).state;
    let last = run(state, { kind: "quiesce_settled", remaining });
    if (remaining === 0) {
      state = last.state;
      last = run(state, { kind: "setup_scan_settled", outcome: scanned });
    }
    expect(last.state.setup).toEqual({ kind: "blocked" });
    expect(last.state.workspace.kind).toBe("failed");
    expect(last.effects.some((effect) => effect.kind === "start_runtime")).toBe(false);
    const [setupEvent, failure] = drafts(last);
    expect(setupEvent).toMatchObject({ type: "environment.setup", payload: { outcome: blocked } });
    expect(failure).toMatchObject({
      type: "runtime.disconnected",
      payload: { reason: "boot_failed", expectReconnect: false },
    });
    if (blocked === "secret_left") {
      expect(setupEvent?.payload).toMatchObject({ secretPaths: ["/workspace/.npmrc"] });
      expect(failure?.payload).toMatchObject({
        detail: expect.stringContaining("/workspace/.npmrc"),
      });
    }
    // Nothing later starts it.
    expect(
      run(
        last.state,
        grant(modelGrant({ workspace: "repository", grantId: "grant_model_9" })),
      ).effects.some((effect) => effect.kind === "start_runtime"),
    ).toBe(false);
  });

  it("starts the harness at once when there is no setup, and ignores results it is not waiting on", () => {
    const plain = cloned(PROJECT);
    expect(kinds(plain.effects)).toEqual(["start_runtime"]);
    expect(plain.state.setup).toEqual({ kind: "done" });
    for (const input of [
      {
        kind: "setup_settled",
        checkRunId: "setup_other",
        outcome: { kind: "could_not_run", detail: "x" },
      },
      { kind: "quiesce_settled", remaining: 0 },
      { kind: "setup_scan_settled", outcome: null },
    ] as const) {
      expect(kinds(run(plain.state, input).effects)).toEqual(["log"]);
    }
  });
});

describe("environment snapshots (record 08)", () => {
  const SETUP_PROJECT: ResolvedDefinition = {
    ...PROJECT,
    setup: { value: "pnpm install --frozen-lockfile", source: "detected" },
  };

  const drafts = (outcome: StepOutcome) =>
    outcome.effects.flatMap((effect) => (effect.kind === "emit" ? [effect.draft] : []));

  function handedOver(
    overrides: Partial<GitGrantFrame>,
    project: ResolvedDefinition = SETUP_PROJECT,
  ): StepOutcome {
    let state = run(initial(), grant(gitGrant(overrides))).state;
    state = run(state, grant(modelGrant({ workspace: "repository" }))).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project, install: null },
    }).state;
    return run(state, { kind: "chown_settled", ok: true, detail: "ok" });
  }

  function setUp(state: AgentState): StepOutcome {
    if (state.setup?.kind !== "running") {
      throw new Error("expected setup to be running");
    }
    let next = run(state, {
      kind: "setup_settled",
      checkRunId: state.setup.checkRunId,
      outcome: { kind: "exited", exitCode: 0, timedOut: false, durationMs: 9000, tail: "" },
    }).state;
    next = run(next, { kind: "quiesce_settled", remaining: 0 }).state;
    return run(next, {
      kind: "setup_scan_settled",
      outcome: { kind: "clean", files: 1, bytes: 1 },
    });
  }

  it("copies a restored tree's ignored files onto the fresh clone before setup", () => {
    const handed = handedOver({ restoredFrom: "snapshot" });
    expect(kinds(handed.effects)).toEqual(["restore_copy"]);
    expect(handed.state.setup).toBeUndefined();
    expect(handed.state.runtime).toEqual({ kind: "not_started" });

    const copied = run(handed.state, { kind: "restore_copied", ok: true, durationMs: 3210.4 });
    expect(drafts(copied)[0]).toMatchObject({
      type: "environment.restore",
      payload: { outcome: "copied", durationMs: 3210 },
    });
    expect(kinds(copied.effects)).toEqual(["emit", "emit", "run_setup"]);
    expect(copied.state.environmentSnapshot).toEqual({ restored: true, copied: true, save: false });

    // A second report changes nothing.
    expect(
      kinds(run(copied.state, { kind: "restore_copied", ok: true, durationMs: 1 }).effects),
    ).toEqual(["log"]);
  });

  it("goes on with the fresh clone when the copy fails", () => {
    const handed = handedOver({ restoredFrom: "snapshot" }, PROJECT);
    const failed = run(handed.state, { kind: "restore_copied", ok: false, durationMs: 40 });
    expect(drafts(failed)[0]).toMatchObject({
      type: "environment.restore",
      payload: { outcome: "copy_failed" },
    });
    expect(kinds(failed.effects)).toContain("start_runtime");
  });

  it("holds the agent after a clean setup until the control plane has saved the tree", () => {
    const handed = handedOver({ saveSnapshot: true });
    expect(kinds(handed.effects)).toEqual(["emit", "run_setup"]);
    const clean = setUp(handed.state);
    expect(clean.state.setup).toEqual({ kind: "saving" });
    expect(drafts(clean).map((draft) => draft.type)).toEqual([
      "environment.setup",
      "environment.snapshot_ready",
    ]);
    expect(clean.effects).toContainEqual({ kind: "snapshot_wait", afterMs: SNAPSHOT_WAIT_MS });
    expect(kinds(clean.effects)).not.toContain("start_runtime");

    // A model grant while it saves starts nothing.
    const regranted = run(
      clean.state,
      grant(modelGrant({ workspace: "repository", grantId: "grant_model_2" })),
    );
    expect(kinds(regranted.effects)).not.toContain("start_runtime");

    const saved = run(clean.state, {
      kind: "frame",
      frame: { kind: "environment", snapshot: "saved" },
    });
    expect(saved.state.setup).toEqual({ kind: "done", failed: false });
    expect(kinds(saved.effects)).toEqual(["log", "start_runtime"]);
    // The wait ending later changes nothing.
    expect(run(saved.state, { kind: "snapshot_wait_elapsed" }).effects).toEqual([]);
  });

  it("starts the agent when the wait runs out with no word", () => {
    const clean = setUp(handedOver({ saveSnapshot: true }).state);
    const elapsed = run(clean.state, { kind: "snapshot_wait_elapsed" });
    expect(elapsed.state.setup).toEqual({ kind: "done", failed: false });
    expect(kinds(elapsed.effects)).toEqual(["log", "start_runtime"]);
  });

  it("saves nothing after a setup that failed, or when the grant did not ask", () => {
    const handed = handedOver({ saveSnapshot: true });
    if (handed.state.setup?.kind !== "running") {
      throw new Error("expected setup to be running");
    }
    let state = run(handed.state, {
      kind: "setup_settled",
      checkRunId: handed.state.setup.checkRunId,
      outcome: { kind: "exited", exitCode: 1, timedOut: false, durationMs: 9, tail: "" },
    }).state;
    state = run(state, { kind: "quiesce_settled", remaining: 0 }).state;
    const failed = run(state, {
      kind: "setup_scan_settled",
      outcome: { kind: "clean", files: 1, bytes: 1 },
    });
    expect(kinds(failed.effects)).toContain("start_runtime");
    expect(drafts(failed).map((draft) => draft.type)).toEqual(["environment.setup"]);

    const unasked = setUp(handedOver({}).state);
    expect(kinds(unasked.effects)).toContain("start_runtime");
    expect(unasked.state.environmentSnapshot).toBeUndefined();
  });

  it("ignores an environment frame when nothing waits on it", () => {
    const handed = handedOver({});
    expect(
      run(handed.state, { kind: "frame", frame: { kind: "environment", snapshot: "saved" } })
        .effects,
    ).toEqual([]);
  });
});

describe("setup-only secrets arrive with the git grant", () => {
  const VALUE = "fake-registry-token-0001";
  const SETUP_PROJECT: ResolvedDefinition = {
    ...PROJECT,
    setup: { value: "npm ci", source: "repository_file" },
  };

  function granted(): StepOutcome {
    const state = run(initial(), grant(modelGrant({ workspace: "repository" }))).state;
    return run(state, grant(gitGrant({ setupSecrets: [{ name: "NPM_TOKEN", value: VALUE }] })));
  }

  const cloneAndHandOver = (state: AgentState): StepOutcome => {
    const cloned = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: SETUP_PROJECT, install: null },
    }).state;
    return run(cloned, { kind: "chown_settled", ok: true, detail: "ok" });
  };

  it("hands the values to the supervisor beside the clone, and never keeps them in state", () => {
    const result = granted();
    expect(kinds(result.effects)).toEqual(["ack", "write_setup_secrets", "clone"]);
    expect(result.effects).toContainEqual({
      kind: "write_setup_secrets",
      secrets: [{ name: "NPM_TOKEN", value: VALUE }],
    });
    expect(result.state.setup).toEqual({ kind: "secrets_pending", handedOver: false });
    expect(JSON.stringify(result.state)).not.toContain(VALUE);
  });

  it("waits for the supervisor to hold them when the tree is handed over first", () => {
    const handed = cloneAndHandOver(granted().state);
    expect(kinds(handed.effects)).toEqual([]);
    expect(handed.state.setup).toEqual({ kind: "secrets_pending", handedOver: true });
    const written = run(handed.state, { kind: "setup_secrets_written", failedNames: [] });
    expect(kinds(written.effects)).toEqual(["emit", "run_setup"]);
  });

  it("runs setup at once after the hand-over when they are already held, and says when one was refused", () => {
    const held = run(granted().state, {
      kind: "setup_secrets_written",
      failedNames: ["NPM_TOKEN"],
    });
    expect(kinds(held.effects)).toEqual(["log"]);
    expect(held.state.setup).toEqual({ kind: "secrets_held" });
    expect(kinds(cloneAndHandOver(held.state).effects)).toEqual(["emit", "run_setup"]);
  });

  it("starts the harness once they are held when the repository has no setup", () => {
    const state = run(granted().state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project: PROJECT, install: null },
    }).state;
    const handed = run(state, { kind: "chown_settled", ok: true, detail: "ok" });
    expect(kinds(handed.effects)).toEqual([]);
    const written = run(handed.state, { kind: "setup_secrets_written", failedNames: [] });
    expect(kinds(written.effects)).toEqual(["start_runtime"]);
    expect(
      kinds(run(written.state, { kind: "setup_secrets_written", failedNames: [] }).effects),
    ).toEqual(["log"]);
  });
});

describe("services and the app (record 08)", () => {
  const APP_PROJECT: ResolvedDefinition = {
    ...PROJECT,
    services: ["postgres", "redis"],
    setup: { value: "pnpm db:migrate", source: "repository_file" },
    start: { command: "pnpm dev", port: 3000, ready_path: "/health", ready_timeout_seconds: 10 },
  };

  function handedOver(project: ResolvedDefinition = APP_PROJECT): StepOutcome {
    let state = run(initial(), grant(gitGrant())).state;
    state = run(state, grant(modelGrant({ workspace: "repository" }))).state;
    state = run(state, {
      kind: "clone_settled",
      grantId: "grant_git",
      result: { kind: "cloned", headSha: HEAD_SHA, project, install: null },
    }).state;
    return run(state, { kind: "chown_settled", ok: true, detail: "ok" });
  }

  /** Services up, setup done and clean, and the harness ready. */
  function readyWithApp(): AgentState {
    const handed = handedOver();
    let state = run(handed.state, {
      kind: "services_started",
      results: [
        { name: "postgres", outcome: "started", durationMs: 2000 },
        { name: "redis", outcome: "started", durationMs: 300 },
      ],
    }).state;
    if (state.setup?.kind !== "running") {
      throw new Error("expected setup to run");
    }
    state = run(state, {
      kind: "setup_settled",
      checkRunId: state.setup.checkRunId,
      outcome: { kind: "exited", exitCode: 0, timedOut: false, durationMs: 1, tail: "" },
    }).state;
    state = run(state, { kind: "quiesce_settled", remaining: 0 }).state;
    state = run(state, {
      kind: "setup_scan_settled",
      outcome: { kind: "clean", files: 0, bytes: 0 },
    }).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
    return run(state, { kind: "runtime_event", event: { kind: "server_connected" } }).state;
  }

  const appStart = (commandId = "cmd_app") => grantlessCommand("app.start", commandId);
  const appStop = (commandId = "cmd_stop") => grantlessCommand("app.stop", commandId);
  function grantlessCommand(type: "app.start" | "app.stop", commandId: string): AgentInput {
    return {
      kind: "frame",
      frame: { kind: "command", frame: command(type, {}, { commandId, runId: null }) },
    };
  }
  const appRunIdOf = (state: AgentState): string => {
    const app = state.app;
    if (app === undefined || app.kind === "none") {
      throw new Error("expected an app");
    }
    return app.appRunId;
  };
  const drafts = (stepped: StepOutcome) =>
    stepped.effects.flatMap((effect) => (effect.kind === "emit" ? [effect.draft] : []));
  const UNREAD = { kind: "unavailable" } as const;

  /**
   * `app.start` reads the project file first; `reread` is what that read
   * found (by default nothing, so the clone's resolution stands).
   */
  function startApp(
    state: AgentState,
    reread: ProjectReread = UNREAD,
    context: StepContext = ctx({ nowMs: 100_000 }),
    commandId = "cmd_app",
  ): StepOutcome {
    const accepted = run(state, appStart(commandId), context);
    expect(kinds(accepted.effects)).toEqual(["ack", "read_project_file"]);
    const id = appRunIdOf(accepted.state);
    expect(accepted.effects[1]).toEqual({ kind: "read_project_file", appRunId: id });
    return run(accepted.state, { kind: "project_reread", appRunId: id, outcome: reread }, context);
  }

  it("starts the services before setup, reports them, and runs setup after", () => {
    const handed = handedOver();
    expect(handed.effects).toEqual([{ kind: "start_services", names: ["postgres", "redis"] }]);
    expect(handed.state.setup).toEqual({ kind: "services_starting" });
    const started = run(handed.state, {
      kind: "services_started",
      results: [
        { name: "postgres", outcome: "failed", durationMs: 60000 },
        { name: "redis", outcome: "unavailable", durationMs: 0 },
      ],
    });
    expect(drafts(started)[0]).toMatchObject({
      type: "environment.services",
      payload: {
        services: [
          { name: "postgres", outcome: "failed" },
          { name: "redis", outcome: "unavailable" },
        ],
      },
    });
    expect(kinds(started.effects)).toEqual(["emit", "emit", "run_setup"]);
    expect(kinds(run(started.state, { kind: "services_started", results: [] }).effects)).toEqual([
      "log",
    ]);
  });

  it("starts the harness after the services when there is no setup", () => {
    const handed = handedOver({
      ...APP_PROJECT,
      setup: { value: null, source: "platform_default" },
    });
    const started = run(handed.state, { kind: "services_started", results: [] });
    expect(kinds(started.effects)).toEqual(["emit", "start_runtime"]);
  });

  it("starts the app, asks until it answers, and says it is ready", () => {
    const state = readyWithApp();
    const asked = startApp(state);
    expect(kinds(asked.effects)).toEqual(["emit", "start_app"]);
    expect(drafts(asked)[0]).toMatchObject({
      type: "environment.app",
      payload: { state: "starting", port: 3000 },
    });
    const id = appRunIdOf(asked.state);
    expect(asked.effects).toContainEqual({ kind: "start_app", appRunId: id, command: "pnpm dev" });
    expect(kinds(run(asked.state, appStart("cmd_again")).effects)).toEqual(["ack"]);
    expect(run(asked.state, appStart("cmd_again")).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "wrong_state" },
    });

    const spawned = run(asked.state, { kind: "app_started", appRunId: id, ok: true, detail: "ok" });
    expect(spawned.effects).toEqual([
      { kind: "probe_app", appRunId: id, port: 3000, path: "/health", afterMs: 0 },
    ]);
    const notYet = run(
      spawned.state,
      { kind: "app_probe", appRunId: id, ready: false },
      ctx({ nowMs: 101_000 }),
    );
    expect(notYet.effects).toEqual([
      {
        kind: "probe_app",
        appRunId: id,
        port: 3000,
        path: "/health",
        afterMs: APP_PROBE_INTERVAL_MS,
      },
    ]);
    const ready = run(
      notYet.state,
      { kind: "app_probe", appRunId: id, ready: true },
      ctx({ nowMs: 103_000 }),
    );
    expect(drafts(ready)[0]).toMatchObject({
      payload: { state: "ready", durationMs: 3000 },
    });

    const exited = run(
      ready.state,
      { kind: "app_exited", appRunId: id, code: 1, tail: "crashed" },
      ctx({ nowMs: 110_000 }),
    );
    expect(drafts(exited)[0]).toMatchObject({
      payload: { state: "exited", exitCode: 1, outputTail: "crashed" },
    });
    expect(exited.state.app).toEqual({ kind: "none" });
  });

  it("fails an app that never answers in time and stops it, and one that exits before it answers", () => {
    const asked = startApp(readyWithApp());
    const id = appRunIdOf(asked.state);
    const late = run(
      asked.state,
      { kind: "app_probe", appRunId: id, ready: false },
      ctx({ nowMs: 111_000 }),
    );
    expect(drafts(late)[0]).toMatchObject({ payload: { state: "failed", reason: "timed_out" } });
    expect(late.effects).toContainEqual({ kind: "stop_app", appRunId: id });
    const gone = run(late.state, { kind: "app_exited", appRunId: id, code: 143, tail: "" });
    expect(drafts(gone)[0]).toMatchObject({ payload: { state: "stopped" } });

    const early = startApp(readyWithApp());
    const earlyId = appRunIdOf(early.state);
    const died = run(early.state, {
      kind: "app_exited",
      appRunId: earlyId,
      code: 127,
      tail: "pnpm: not found",
    });
    expect(drafts(died)[0]).toMatchObject({
      payload: {
        state: "failed",
        reason: "exited_early",
        exitCode: 127,
        outputTail: "pnpm: not found",
      },
    });
  });

  it("reports an app that could not be started, and stops one on request", () => {
    const asked = startApp(readyWithApp());
    const id = appRunIdOf(asked.state);
    const refused = run(asked.state, {
      kind: "app_started",
      appRunId: id,
      ok: false,
      detail: "refused: already_running",
    });
    expect(drafts(refused)[0]).toMatchObject({
      payload: { state: "failed", reason: "could_not_start" },
    });
    expect(refused.state.app).toEqual({ kind: "none" });
    expect(kinds(run(refused.state, appStop()).effects)).toEqual(["ack"]);

    const again = startApp(readyWithApp());
    const stopping = run(again.state, appStop());
    expect(stopping.effects).toContainEqual({
      kind: "stop_app",
      appRunId: appRunIdOf(again.state),
    });
    expect(stopping.state.app?.kind).toBe("stopping");
    expect(run(stopping.state, appStop("cmd_stop_2")).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
  });

  it("starts nothing when the file names no app, and ignores results for another app", () => {
    const state = repositoryReady();
    const none = startApp(state);
    expect(none.effects).toEqual([]);
    expect(none.state.app).toEqual({ kind: "none" });
    for (const input of [
      { kind: "app_started", appRunId: "app_x", ok: true, detail: "ok" },
      { kind: "app_probe", appRunId: "app_x", ready: true },
      { kind: "app_exited", appRunId: "app_x", code: 0, tail: "" },
      { kind: "project_reread", appRunId: "app_x", outcome: UNREAD },
    ] as const) {
      expect(run(state, input).effects.filter((effect) => effect.kind !== "log")).toEqual([]);
    }
  });

  it("refuses a second app.start, and an app.stop, while the file is being read", () => {
    const reading = run(readyWithApp(), appStart());
    expect(reading.state.app?.kind).toBe("reading");
    expect(run(reading.state, appStart("cmd_two")).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
    expect(run(reading.state, appStop()).effects[0]).toMatchObject({
      outcome: { kind: "rejected", reason: "wrong_state" },
    });
    // A read has no process, so an exit report for it changes nothing.
    const id = appRunIdOf(reading.state);
    expect(run(reading.state, { kind: "app_exited", appRunId: id, code: 0, tail: "" }).state).toBe(
      reading.state,
    );
  });

  it("starts the app the agent wrote into the file during the session", () => {
    const text =
      "start:\n  command: npx vite --host 127.0.0.1 --port 5173\n  port: 5173\n  ready_path: /\n";
    const started = startApp(repositoryReady(), { kind: "read", text });
    expect(drafts(started)[0]).toMatchObject({
      type: "environment.app",
      payload: { state: "starting", port: 5173 },
    });
    expect(started.effects).toContainEqual(
      expect.objectContaining({
        kind: "start_app",
        command: "npx vite --host 127.0.0.1 --port 5173",
      }),
    );
    expect(previewPortOf(started.state)).toBe(5173);
    expect(appStartOf(started.state)?.port).toBe(5173);
  });

  it("forgets the clone's app when the file is gone, and keeps it when the file does not parse", () => {
    const gone = startApp(readyWithApp(), { kind: "absent" });
    expect(gone.effects).toEqual([]);
    expect(appStartOf(gone.state)).toBeNull();
    expect(previewPortOf(gone.state)).toBeNull();

    const broken = startApp(readyWithApp(), { kind: "read", text: "start: [x]\n" });
    expect(kinds(broken.effects)).toEqual(["log", "emit", "start_app"]);
    // The log never quotes the file the agent wrote.
    expect(JSON.stringify(broken.effects[0])).not.toContain("[x]");
    expect(appStartOf(broken.state)?.port).toBe(3000);
  });

  it("names the preview's port and source once the runtime is ready, when the relay listens", () => {
    const relayCtx = ctx({ previewRelay: true });
    const handed = handedOver();
    let state = run(handed.state, { kind: "services_started", results: [] }, relayCtx).state;
    if (state.setup?.kind !== "running") {
      throw new Error("expected setup to run");
    }
    state = run(state, {
      kind: "setup_settled",
      checkRunId: state.setup.checkRunId,
      outcome: { kind: "exited", exitCode: 0, timedOut: false, durationMs: 1, tail: "" },
    }).state;
    state = run(state, { kind: "quiesce_settled", remaining: 0 }).state;
    state = run(state, {
      kind: "setup_scan_settled",
      outcome: { kind: "clean", files: 0, bytes: 0 },
    }).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: OPENCODE_PORT },
    }).state;
    state = run(state, { kind: "health", result: { kind: "healthy", version: "1.18.30" } }).state;
    const ready = run(
      state,
      { kind: "runtime_event", event: { kind: "server_connected" } },
      relayCtx,
    );
    const preview = drafts(ready).find((draft) => draft.type === "environment.preview");
    expect(preview?.payload).toEqual({
      relay: "available",
      declared: true,
      port: 3000,
      source: "start",
    });

    // The same fact again says nothing; a changed file says it once.
    const same = startApp(ready.state, UNREAD, ctx({ nowMs: 100_000, previewRelay: true }));
    expect(drafts(same).map((draft) => draft.type)).toEqual(["environment.app"]);
    const withPreview = startApp(
      ready.state,
      {
        kind: "read",
        text: "start:\n  command: pnpm dev\n  port: 3000\npreview:\n  port: 5173\n  health_path: /\n",
      },
      ctx({ nowMs: 100_000, previewRelay: true }),
    );
    expect(drafts(withPreview)[0]).toMatchObject({
      type: "environment.preview",
      payload: { declared: true, port: 5173, source: "preview" },
    });
    const removed = startApp(ready.state, { kind: "absent" }, ctx({ previewRelay: true }));
    expect(drafts(removed)).toEqual([
      expect.objectContaining({
        type: "environment.preview",
        payload: { relay: "available", declared: false, port: null, source: null },
      }),
    ]);
  });

  it("says nothing about a preview when the relay does not listen", () => {
    const state = readyWithApp();
    expect(state.previewFact).toBeUndefined();
    const removed = startApp(state, { kind: "absent" });
    expect(drafts(removed)).toEqual([]);
  });

  describe("the agent's preview_start tool (record 09)", () => {
    const DECLARED: ProjectFileStart = {
      command: "npx vite --host 127.0.0.1 --port 4321",
      port: 4321,
    };
    const OTHER: ProjectFileStart = {
      command: "pnpm dev --host 127.0.0.1 --port 4400",
      port: 4400,
      ready_path: "/",
    };
    const relay = (nowMs = 50_000) => ctx({ nowMs, previewRelay: true });
    const called = (start: ProjectFileStart): AgentInput => ({
      kind: "preview_tool_called",
      start,
    });

    /** The agent asks for `start` on a sandbox with no app running yet. */
    function declared(start: ProjectFileStart = DECLARED, state = repositoryReady()): StepOutcome {
      return run(state, called(start), relay());
    }

    /** `declared`, then the process spawned and answered. */
    function declaredReady(start: ProjectFileStart = DECLARED): AgentState {
      const asked = declared(start);
      const id = appRunIdOf(asked.state);
      const spawned = run(
        asked.state,
        { kind: "app_started", appRunId: id, ok: true, detail: "ok" },
        relay(),
      );
      return run(spawned.state, { kind: "app_probe", appRunId: id, ready: true }, relay(52_000))
        .state;
    }

    it("with no app running, declares the app and starts it, and names its port as the preview's", () => {
      const asked = declared();
      expect(asked.state.appDeclared).toEqual(DECLARED);
      expect(kinds(asked.effects)).toEqual(["emit", "emit", "start_app"]);
      expect(drafts(asked)[0]).toMatchObject({
        type: "environment.preview",
        payload: { relay: "available", declared: true, port: 4321, source: "start" },
      });
      expect(drafts(asked)[1]).toMatchObject({
        type: "environment.app",
        payload: { state: "starting", port: 4321 },
      });
      const id = appRunIdOf(asked.state);
      expect(asked.effects).toContainEqual({
        kind: "start_app",
        appRunId: id,
        command: DECLARED.command,
      });
      expect(asked.state.app).toMatchObject({ kind: "starting", appRunId: id });
      expect(asked.state.previewFact).toEqual({
        relay: "available",
        declared: true,
        port: 4321,
        source: "start",
      });
      expect(appStartOf(asked.state)).toEqual(DECLARED);
    });

    it("with no preview relay, changes nothing and starts nothing", () => {
      const state = repositoryReady();
      const dropped = run(state, called(DECLARED));
      expect(dropped.state).toBe(state);
      expect(kinds(dropped.effects)).toEqual(["log"]);
      expect(previewToolStatus(dropped.state, DECLARED, false)).toEqual({ kind: "no_preview" });
    });

    it("asked again for the same app while it starts or is ready, changes nothing", () => {
      const asked = declared();
      const again = run(asked.state, called({ ...DECLARED }), relay());
      expect(again.state).toBe(asked.state);
      expect(again.effects).toEqual([]);

      const ready = declaredReady();
      expect(ready.app?.kind).toBe("ready");
      const checked = run(ready, called({ ...DECLARED }), relay());
      expect(checked.state).toBe(ready);
      expect(checked.effects).toEqual([]);
    });

    it("a different app while one is ready stops the old one, holds the new, and starts it once the old has exited", () => {
      const ready = declaredReady();
      const oldId = appRunIdOf(ready);
      const replaced = run(ready, called(OTHER), relay(60_000));
      expect(replaced.effects).toEqual([{ kind: "stop_app", appRunId: oldId }]);
      expect(replaced.state.app).toMatchObject({ kind: "stopping", appRunId: oldId });
      expect(replaced.state.appPending).toEqual(OTHER);
      expect(replaced.state.appDeclared).toEqual(DECLARED);
      expect(previewToolStatus(replaced.state, OTHER, true)).toEqual({ kind: "starting" });

      const exited = run(
        replaced.state,
        { kind: "app_exited", appRunId: oldId, code: 143, tail: "" },
        // Each `ctx` counts its ids from one; this one is the bridge's next.
        ctx({ nowMs: 61_000, previewRelay: true, newId: () => "id_next" }),
      );
      // The old app's ending first, then the preview moves, then the new app starts.
      expect(drafts(exited).map((draft) => [draft.type, draft.payload])).toEqual([
        [
          "environment.app",
          expect.objectContaining({ appRunId: oldId, state: "stopped", port: 4321 }),
        ],
        [
          "environment.preview",
          { relay: "available", declared: true, port: 4400, source: "start" },
        ],
        ["environment.app", expect.objectContaining({ state: "starting", port: 4400 })],
      ]);
      const newId = appRunIdOf(exited.state);
      expect(newId).toBe("app_id_next");
      expect(exited.effects.at(-1)).toEqual({
        kind: "start_app",
        appRunId: newId,
        command: OTHER.command,
      });
      expect(exited.state.appDeclared).toEqual(OTHER);
      expect(exited.state.appPending).toBeUndefined();
      expect(exited.state.appReport).toBeUndefined();
      expect(exited.state.previewFact?.port).toBe(4400);
      expect(previewPortOf(exited.state)).toBe(4400);

      const spawned = run(
        exited.state,
        { kind: "app_started", appRunId: newId, ok: true, detail: "ok" },
        relay(61_000),
      );
      expect(spawned.effects).toEqual([
        { kind: "probe_app", appRunId: newId, port: 4400, path: "/", afterMs: 0 },
      ]);
    });

    it("a call while the project file is read makes that read start the declared app", () => {
      const reading = run(repositoryReady(), appStart(), relay());
      expect(reading.state.app?.kind).toBe("reading");
      const id = appRunIdOf(reading.state);
      const asked = run(reading.state, called(DECLARED), relay());
      expect(asked.effects).toEqual([]);
      expect(asked.state.appDeclared).toEqual(DECLARED);
      expect(asked.state.app).toEqual(reading.state.app);

      const read = run(
        asked.state,
        { kind: "project_reread", appRunId: id, outcome: { kind: "absent" } },
        relay(),
      );
      expect(read.effects).toContainEqual({
        kind: "start_app",
        appRunId: id,
        command: DECLARED.command,
      });
      expect(drafts(read)).toContainEqual(
        expect.objectContaining({
          type: "environment.app",
          payload: expect.objectContaining({ state: "starting", port: 4321 }),
        }),
      );
    });

    it("prefers the declared port over the file's preview.port", () => {
      const reading = run(repositoryReady(), appStart(), relay());
      const id = appRunIdOf(reading.state);
      const asked = run(reading.state, called(DECLARED), relay());
      const read = run(
        asked.state,
        {
          kind: "project_reread",
          appRunId: id,
          outcome: {
            kind: "read",
            text: "start:\n  command: pnpm dev\n  port: 3000\npreview:\n  port: 5173\n  health_path: /\n",
          },
        },
        relay(),
      );
      expect(read.state.appFile?.preview?.port).toBe(5173);
      expect(previewPortOf(read.state)).toBe(4321);
      expect(appStartOf(read.state)).toEqual(DECLARED);
      expect(read.state.previewFact).toMatchObject({ port: 4321, source: "start" });
      expect(read.effects).toContainEqual(
        expect.objectContaining({ kind: "start_app", command: DECLARED.command }),
      );
    });

    it("a call while an app is stopping is held, and starts once it has exited", () => {
      const ready = declaredReady();
      const id = appRunIdOf(ready);
      const stopping = run(ready, appStop(), relay());
      expect(stopping.state.app?.kind).toBe("stopping");
      const held = run(stopping.state, called(OTHER), relay());
      expect(held.effects).toEqual([]);
      expect(held.state.appPending).toEqual(OTHER);
      expect(held.state.app).toEqual(stopping.state.app);

      const exited = run(
        held.state,
        { kind: "app_exited", appRunId: id, code: 0, tail: "" },
        relay(),
      );
      expect(exited.effects.at(-1)).toEqual(
        expect.objectContaining({ kind: "start_app", command: OTHER.command }),
      );
      expect(exited.state.appDeclared).toEqual(OTHER);
      expect(exited.state.appPending).toBeUndefined();
    });

    it("a later app.start whose file names no start still starts the agent's declared app", () => {
      const ready = declaredReady();
      const id = appRunIdOf(ready);
      const stopping = run(ready, appStop(), relay());
      const stopped = run(
        stopping.state,
        { kind: "app_exited", appRunId: id, code: 0, tail: "" },
        relay(),
      );
      expect(stopped.state.app).toEqual({ kind: "none" });
      const restarted = startApp(stopped.state, { kind: "absent" }, relay(100_000));
      expect(restarted.state.appFile).toEqual({ start: null, preview: null });
      expect(restarted.effects).toContainEqual(
        expect.objectContaining({ kind: "start_app", command: DECLARED.command }),
      );
      expect(previewPortOf(restarted.state)).toBe(4321);
    });

    describe("previewToolStatus", () => {
      it("is starting for a start the reducer has not taken up yet, and for one that is starting", () => {
        expect(previewToolStatus(repositoryReady(), DECLARED, true)).toEqual({ kind: "starting" });
        const asked = declared();
        expect(previewToolStatus(asked.state, DECLARED, true)).toEqual({ kind: "starting" });
        const id = appRunIdOf(asked.state);
        const spawned = run(
          asked.state,
          { kind: "app_started", appRunId: id, ok: true, detail: "ok" },
          relay(),
        );
        expect(previewToolStatus(spawned.state, DECLARED, true)).toEqual({ kind: "starting" });
        // Another start than the one declared is not taken up yet.
        expect(previewToolStatus(spawned.state, OTHER, true)).toEqual({ kind: "starting" });
      });

      it("is no_preview without a relay, whatever the state", () => {
        expect(previewToolStatus(declaredReady(), DECLARED, false)).toEqual({ kind: "no_preview" });
      });

      it("is ready once it answers, and exited with its code and tail once a ready app ends", () => {
        const ready = declaredReady();
        expect(previewToolStatus(ready, DECLARED, true)).toEqual({ kind: "ready", port: 4321 });
        expect(ready.appReport).toMatchObject({ state: "ready" });
        const id = appRunIdOf(ready);
        const ended = run(
          ready,
          { kind: "app_exited", appRunId: id, code: 1, tail: "crashed" },
          relay(),
        );
        expect(previewToolStatus(ended.state, DECLARED, true)).toEqual({
          kind: "exited",
          exitCode: 1,
          outputTail: "crashed",
        });
      });

      it("is failed could_not_start, with the supervisor's detail, when the command could not start", () => {
        const asked = declared();
        const id = appRunIdOf(asked.state);
        const refused = run(
          asked.state,
          { kind: "app_started", appRunId: id, ok: false, detail: "refused: already_running" },
          relay(),
        );
        expect(previewToolStatus(refused.state, DECLARED, true)).toEqual({
          kind: "failed",
          reason: "could_not_start",
          exitCode: null,
          outputTail: "refused: already_running",
        });
      });

      it("is failed exited_early, with the exit code and tail, when it exits before it answers", () => {
        const asked = declared();
        const id = appRunIdOf(asked.state);
        const died = run(
          asked.state,
          { kind: "app_exited", appRunId: id, code: 1, tail: "EADDRINUSE" },
          relay(),
        );
        expect(previewToolStatus(died.state, DECLARED, true)).toEqual({
          kind: "failed",
          reason: "exited_early",
          exitCode: 1,
          outputTail: "EADDRINUSE",
        });
      });

      it("stays failed timed_out after the timed-out app's stop settles, not stopped", () => {
        const asked = declared();
        const id = appRunIdOf(asked.state);
        const spawned = run(
          asked.state,
          { kind: "app_started", appRunId: id, ok: true, detail: "ok" },
          relay(),
        );
        // The declared start names no timeout, so it waits the default from 50s.
        const late = run(
          spawned.state,
          { kind: "app_probe", appRunId: id, ready: false },
          relay(50_000 + DEFAULT_READY_TIMEOUT_SECONDS * 1000),
        );
        expect(late.effects).toContainEqual({ kind: "stop_app", appRunId: id });
        expect(late.state.appReport).toMatchObject({ state: "failed", reason: "timed_out" });
        const settled = run(
          late.state,
          { kind: "app_exited", appRunId: id, code: 143, tail: "" },
          relay(),
        );
        expect(drafts(settled)[0]).toMatchObject({ payload: { state: "stopped" } });
        expect(previewToolStatus(settled.state, DECLARED, true)).toEqual({
          kind: "failed",
          reason: "timed_out",
          exitCode: null,
          outputTail: null,
        });
      });

      it("is stopped when the user stopped it", () => {
        const ready = declaredReady();
        const id = appRunIdOf(ready);
        const stopping = run(ready, appStop(), relay());
        const stopped = run(
          stopping.state,
          { kind: "app_exited", appRunId: id, code: 0, tail: "" },
          relay(),
        );
        expect(previewToolStatus(stopped.state, DECLARED, true)).toEqual({ kind: "stopped" });
      });

      it("forgets the last app's ending when a new app begins", () => {
        const asked = declared();
        const id = appRunIdOf(asked.state);
        const died = run(
          asked.state,
          { kind: "app_exited", appRunId: id, code: 1, tail: "boom" },
          relay(),
        );
        expect(died.state.appReport).toMatchObject({ state: "failed", reason: "exited_early" });
        const retried = run(died.state, called(DECLARED), relay());
        expect(kinds(retried.effects)).toEqual(["emit", "start_app"]);
        expect(retried.state.appReport).toBeUndefined();
        expect(previewToolStatus(retried.state, DECLARED, true)).toEqual({ kind: "starting" });
      });

      it("is ready when the agent asks for the very app the project file already runs", () => {
        // The file's `start`, as the tool would parse it from the same values.
        const fileStart: ProjectFileStart = {
          command: "pnpm dev",
          port: 3000,
          ready_path: "/health",
        };
        const asked = startApp(readyWithApp(), UNREAD, relay(100_000));
        const id = appRunIdOf(asked.state);
        const spawned = run(
          asked.state,
          { kind: "app_started", appRunId: id, ok: true, detail: "ok" },
          relay(100_000),
        );
        const ready = run(
          spawned.state,
          { kind: "app_probe", appRunId: id, ready: true },
          relay(101_000),
        );
        expect(ready.state.app?.kind).toBe("ready");
        const checked = run(ready.state, called(fileStart), relay(102_000));
        expect(checked.effects).toEqual([]);
        expect(previewToolStatus(checked.state, fileStart, true)).toEqual({
          kind: "ready",
          port: 3000,
        });
      });
    });
  });
});

describe("the agent's own commands are not read as checks (record 14)", () => {
  const PASSED_TEST: ToolPart = {
    callId: "call_test",
    tool: "bash",
    status: "completed",
    title: "pnpm test",
    input: { command: "pnpm test" },
    output: "3 passed",
    error: null,
    exitCode: 0,
    startedAtMs: 1_000,
    endedAtMs: 2_000,
  };

  it("settles a shell call that names the repository's test command as an ordinary call", () => {
    const settled = run(
      repositoryRunning(),
      event({ kind: "tool_part", messageId: "msg_a", part: PASSED_TEST }),
    );
    const completed = settled.effects.find(
      (effect) => effect.kind === "emit" && effect.draft.type === "tool.completed",
    );
    expect(completed?.kind).toBe("emit");
    // Only OnCue's runner says what a check's result is: the tool, or a checks run.
    expect(
      completed?.kind === "emit" ? (completed.draft.payload as Record<string, unknown>) : {},
    ).not.toHaveProperty("check");
  });
});

describe("update from base (record 07)", () => {
  const BASE = "b".repeat(40);
  const MERGE = "c".repeat(40);
  const baseGrant = (grantId = "grant_base"): AgentInput =>
    grant(
      buildGrantFrame(IDENTITY, {
        kind: "base",
        grantId,
        expiresAt: "2026-09-11T00:02:00.000Z",
        token: "ghs_fetch",
        repository: {
          fullName: "acme/test-repo",
          cloneUrl: "https://github.com/acme/test-repo.git",
        },
        baseBranch: "main",
      }) as GrantFrame,
    );
  const reports = (effects: readonly AgentEffect[]) =>
    effects.flatMap((effect) =>
      effect.kind === "emit" && effect.draft.type === "git.base.updated"
        ? [effect.draft.payload]
        : [],
    );

  it("runs on a quiet work tree, on the chain's tip, and moves the chain to the merge", () => {
    const started = run(repositoryReady(), baseGrant());
    expect(started.effects).toEqual([
      expect.objectContaining({ kind: "ack" }),
      expect.objectContaining({
        kind: "update_from_base",
        grantId: "grant_base",
        token: "ghs_fetch",
        baseBranch: "main",
        parentSha: HEAD_SHA,
      }),
    ]);
    const merged = run(started.state, {
      kind: "base_update_settled",
      grantId: "grant_base",
      result: { kind: "merged", baseSha: BASE, headSha: MERGE, files: [] },
    });
    expect(merged.state).toMatchObject({
      chainTip: MERGE,
      baseUpdate: null,
      pendingBaseMerge: null,
    });
    expect(merged.state.workspace).toMatchObject({ baseSha: BASE });
    expect(reports(merged.effects)).toEqual([
      {
        baseBranch: "main",
        baseSha: BASE,
        headSha: MERGE,
        outcome: "merged",
        files: [],
        failure: null,
      },
    ]);
  });

  it("restores a pending merge from the git grant of the next generation", () => {
    const pending = run(
      initial(),
      grant(gitGrant({ pendingBaseMerge: { baseSha: BASE, baseBranch: "main" } })),
    ).state;
    expect(pending.pendingBaseMerge).toEqual({ baseSha: BASE, baseBranch: "main" });
    expect(run(initial(), grant(gitGrant())).state.pendingBaseMerge).toBeNull();
  });

  it("refuses with a run working, and revokes the unspent token", () => {
    const busy = run(repositoryRunning(), baseGrant());
    expect(busy.effects).toEqual(
      expect.arrayContaining([{ kind: "revoke_token", token: "ghs_fetch" }]),
    );
    expect(reports(busy.effects)).toEqual([
      expect.objectContaining({ outcome: "failed", failure: "busy" }),
    ]);
    expect(busy.state.baseUpdate).toBeNull();
  });

  it("reports up to date and failures, and ignores a settle it did not start", () => {
    const started = run(repositoryReady(), baseGrant()).state;
    const stale = run(started, {
      kind: "base_update_settled",
      grantId: "grant_other",
      result: { kind: "up_to_date", baseSha: BASE },
    });
    expect(stale.effects).toEqual([expect.objectContaining({ kind: "log" })]);
    const upToDate = run(started, {
      kind: "base_update_settled",
      grantId: "grant_base",
      result: { kind: "up_to_date", baseSha: BASE },
    });
    expect(reports(upToDate.effects)).toEqual([
      expect.objectContaining({ outcome: "up_to_date", baseSha: BASE, headSha: null }),
    ]);
    expect(upToDate.state.chainTip).toBe(started.chainTip);
    const failed = run(started, {
      kind: "base_update_settled",
      grantId: "grant_base",
      result: { kind: "failed", failure: "apply_failed", baseSha: BASE },
    });
    expect(reports(failed.effects)).toEqual([
      expect.objectContaining({ outcome: "failed", failure: "apply_failed" }),
    ]);
  });

  it("leaves conflicts pending, and the next publish takes the base as second parent and records the merge", () => {
    const started = run(repositoryReady(), baseGrant()).state;
    const conflicted = run(started, {
      kind: "base_update_settled",
      grantId: "grant_base",
      result: { kind: "conflicts", baseSha: BASE, headSha: HEAD_SHA, files: ["a.ts"] },
    }).state;
    expect(conflicted.pendingBaseMerge).toEqual({ baseSha: BASE, baseBranch: "main" });
    const ready: AgentState = {
      ...conflicted,
      lastRun: {
        runId: "run_1",
        conversation: "ses_1",
        promptedMessageIds: ["msg_1"],
        commitSubject: "Resolve the conflicts",
        verification: "passing",
      },
    };
    const granted = run(ready, grant(pushGrant())).state;
    const publishing = run(granted, frame(checkpointCreate("user_requested")));
    expect(publishing.effects.find((effect) => effect.kind === "checkpoint")).toMatchObject({
      extraParents: [BASE],
    });
    const pushed = run(publishing.state, {
      kind: "checkpoint_settled",
      diff: null,
      commit: null,
      checkpointId: (publishing.state.checkpoint as { checkpointId: string }).checkpointId,
      result: { kind: "pushed", headSha: MERGE },
    });
    expect(pushed.state.pendingBaseMerge).toBeNull();
    expect(reports(pushed.effects)).toEqual([
      expect.objectContaining({ outcome: "merged", baseSha: BASE, headSha: MERGE }),
    ]);
  });
});

describe("standing instructions in front of a conversation's first prompt", () => {
  const CODEX_MODEL = { provider: "openai", modelId: "gpt-6-sol" };

  /** A harness of `runtime` started, healthy, and connected, with nothing run yet. */
  function readyOn(runtime: "codex" | "claude" | "pi" | "opencode", model = MODEL): AgentState {
    let state = runFirstGrant(grant(modelGrant({ runtime, model }))).state;
    state = run(state, {
      kind: "runtime_started",
      result: { kind: "started", pid: 42, port: 4097 },
    }).state;
    state = run(state, { kind: "health", result: { kind: "healthy", version: "1" } }).state;
    return run(state, { kind: "runtime_event", event: { kind: "server_connected" } }).state;
  }

  function promptOf(outcome: StepOutcome): Extract<AgentEffect, { kind: "prompt" }> {
    const prompt = outcome.effects.find((effect) => effect.kind === "prompt");
    if (prompt?.kind !== "prompt") {
      throw new Error("no prompt");
    }
    return prompt;
  }

  function emittedText(outcome: StepOutcome): string {
    return JSON.stringify(outcome.effects.filter((effect) => effect.kind === "emit"));
  }

  const OPENING = "These instructions come from OnCue";

  it("leads a new Codex conversation's first prompt with the marked block, worded with Codex's tool names", () => {
    const started = run(readyOn("codex", CODEX_MODEL), frame(runStart({ model: CODEX_MODEL })));
    const prompt = promptOf(started);
    expect(prompt.conversation).toBeNull();
    expect(prompt.text).toBe(
      `${markedInstructions(standingForSession(runtimePlan("codex").standingInstructions, false))}\n\nAdd a README section.`,
    );
    expect(prompt.text).toContain("oncue_git_commit");
    // The user's own words stay the run's instruction.
    expect(activeRun(started.state).instructionText).toBe("Add a README section.");
    expect(emittedText(started)).not.toContain(OPENING);
  });

  it("carries the connections paragraph only when the grant offers the connection tools", () => {
    const off = promptOf(
      run(readyOn("codex", CODEX_MODEL), frame(runStart({ model: CODEX_MODEL }))),
    ).text;
    expect(off).not.toContain(CONNECTIONS_PARAGRAPH_LEAD);
    const offered = readyOn("codex", CODEX_MODEL);
    const held = offered.model;
    if (held.kind !== "held") throw new Error("expected a held model");
    const on = promptOf(
      run(
        { ...offered, model: { ...held, connections: true } },
        frame(runStart({ model: CODEX_MODEL })),
      ),
    ).text;
    expect(on).toContain(CONNECTIONS_PARAGRAPH_LEAD);
  });

  it("puts the block before the resume context, once", () => {
    const started = run(
      readyOn("pi"),
      frame(
        runStart({ context: "[OnCue session context]\nEarlier work.", continuesRunId: "run_0" }),
      ),
    );
    const text = promptOf(started).text;
    expect(text.startsWith(INSTRUCTIONS_MARKER_OPEN)).toBe(true);
    expect(text.indexOf(INSTRUCTIONS_MARKER_CLOSE)).toBeLessThan(
      text.indexOf("[OnCue session context]"),
    );
    expect(text.split(OPENING)).toHaveLength(2);
    expect(text.endsWith("Add a README section.")).toBe(true);
  });

  it("is not repeated on a run that continues the conversation, nor on a steer", () => {
    const first = run(readyOn("codex", CODEX_MODEL), frame(runStart({ model: CODEX_MODEL })));
    const held = run(first.state, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "th_1" },
    });
    const steered = run(held.state, frame(followUp("steer_current_run")));
    expect(promptOf(steered).text).toBe("Also update the changelog.");

    const between: AgentState = {
      ...held.state,
      run: { kind: "idle" },
      lastRun: {
        runId: "run_1",
        conversation: "th_1",
        promptedMessageIds: ["msg_1"],
        commitSubject: "Add a README section",
        verification: "none",
      },
    };
    const next = run(
      between,
      frame(
        runStart({
          runId: "run_2",
          commandId: "cmd_run_2",
          messageId: "msg_run_2",
          text: "Now fix the typo.",
          continuesRunId: "run_1",
          model: CODEX_MODEL,
        }),
      ),
    );
    expect(promptOf(next)).toMatchObject({ conversation: "th_1", text: "Now fix the typo." });
  });

  it("comes back on the first prompt after a resume, which starts a new conversation", () => {
    // A resumed or replaced sandbox's bridge starts from nothing, so the run
    // the object continues is not one it knows and the harness starts afresh.
    const resumed = run(
      readyOn("codex", CODEX_MODEL),
      frame(
        runStart({
          runId: "run_2",
          commandId: "cmd_run_2",
          messageId: "msg_run_2",
          text: "Carry on.",
          continuesRunId: "run_1",
          model: CODEX_MODEL,
          context: "[OnCue session context]\nThe sandbox was replaced.",
        }),
      ),
    );
    const prompt = promptOf(resumed);
    expect(prompt.conversation).toBeNull();
    expect(prompt.text.startsWith(INSTRUCTIONS_MARKER_OPEN)).toBe(true);
    expect(emittedText(resumed)).not.toContain(OPENING);
  });

  it("is never put in front of a prompt for a harness whose system channel is confirmed", () => {
    for (const runtime of ["opencode", "claude"] as const) {
      expect(runtimePlan(runtime).systemInstructionsConfirmed).toBe(true);
      const prompt = promptOf(run(readyOn(runtime), frame(runStart())));
      expect(prompt.text).toBe("Add a README section.");
    }
  });

  it("never reaches an event the bridge emits, through a whole prompted turn", () => {
    const started = run(readyOn("codex", CODEX_MODEL), frame(runStart({ model: CODEX_MODEL })));
    const held = run(started.state, {
      kind: "prompt_settled",
      turnBase: null,
      runId: "run_1",
      result: { kind: "held", conversation: "th_1" },
    });
    const replied = run(
      held.state,
      event({ kind: "message_started", messageId: "m_1", role: "assistant" }),
    );
    for (const outcome of [started, held, replied]) {
      expect(emittedText(outcome)).not.toContain(OPENING);
      expect(emittedText(outcome)).not.toContain(INSTRUCTIONS_MARKER_OPEN);
    }
  });
});

describe("a picture from the agent's browser", () => {
  const taken = (artifactId: string, byteSize = 4096): AgentInput => ({
    kind: "screenshot_taken",
    artifactId,
    byteSize,
  });

  it("is declared as a screenshot artifact of the active run, staged unredacted, and given a deadline", () => {
    const result = run(running(), taken("shot_1"));
    expect(result.effects).toEqual([
      {
        kind: "emit",
        draft: {
          type: "artifact.uploading",
          runId: "run_1",
          payload: {
            artifactId: "shot_1",
            kind: "screenshot",
            contentType: "image/jpeg",
            declaredBytes: 4096,
            producer: "screenshot",
          },
        },
      },
      { kind: "stage_upload", artifactId: "shot_1", source: { kind: "screenshot" } },
      { kind: "upload_deadline", artifactId: "shot_1", afterMs: LOG_GRANT_WAIT_MS },
    ]);
    expect(result.state.uploads).toEqual([{ artifactId: "shot_1", purpose: "screenshot" }]);
  });

  it("is dropped outside a run, so nothing is declared and the tool says it was not saved", () => {
    const result = run(ready(), taken("shot_1"));
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state.uploads).toEqual([]);
  });

  it.each([0, MAX_ARTIFACT_BYTES + 1])("is dropped at %s bytes", (byteSize) => {
    const result = run(running(), taken("shot_1", byteSize));
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state.uploads).toEqual([]);
  });

  it("is dropped past the pending-upload bound", () => {
    let state = running();
    for (let index = 0; index < UPLOADS_LIMIT; index += 1) {
      state = run(state, taken(`shot_${index}`)).state;
    }
    const result = run(state, taken("shot_last"));
    expect(kinds(result.effects)).toEqual(["log"]);
    expect(result.state.uploads).toHaveLength(UPLOADS_LIMIT);
  });
});
