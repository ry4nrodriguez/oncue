/**
 * Record 04's commands sent to the runtime. Each command carries a unique id
 * and the session or run state its issuer expects, so a client that has
 * fallen behind is rejected rather than applied (record 01's idempotency
 * rule). Acknowledgement is separate from completion, so no payload carries a
 * result: completion is observed only through the events a command causes.
 * Payloads mirror the durable event each command produces, so the session
 * object can build that event directly.
 */

import { ATTACHMENT_LIMITS } from "./attachments";
import { branchName } from "./branch-name";
import type { RunIdFor } from "./envelope";
import { approvalMode, approvalScope } from "./families/approvals";
import { questionAnswers } from "./families/questions";
import {
  agentId,
  approvalId,
  array,
  artifactRef,
  bodyText,
  boolean,
  boundedList,
  type CommandId,
  commandId,
  counter,
  effortLevel,
  exactOptional,
  type GenericSchema,
  type InferOutput,
  LIMITS,
  literal,
  maxLength,
  messageId,
  minLength,
  modelRecord,
  nullable,
  type ParseFailure,
  picklist,
  pipe,
  proposalId,
  questionId,
  reviewItemId,
  runId,
  type SessionId,
  safeParse,
  sha,
  strictObject,
  summaryText,
  type Timestamp,
  terminalCols,
  terminalId,
  terminalRows,
  toFailure,
  type UserId,
  variant,
} from "./schema";
import { isTerminal, RUN_STATES, type RunState, SESSION_STATES, type SessionState } from "./states";

/** What the composer's toggle lets the agent do itself during one run (record 07). */
export const GIT_ALLOWANCES = ["push", "push_and_pull_request"] as const;
export const gitAllowance = picklist(GIT_ALLOWANCES);
export type GitAllowance = (typeof GIT_ALLOWANCES)[number];

// A message's uploaded files, by reference. The control plane replaces each
// reference with its own record of the upload before anything is committed,
// so the browser's content type, size, or label is never what is shown.
const messageAttachments = pipe(array(artifactRef), maxLength(ATTACHMENT_LIMITS.perMessage));

const contextItem = variant("kind", [
  strictObject({ kind: literal("note"), text: summaryText }),
  strictObject({ kind: literal("artifact"), artifact: artifactRef }),
  strictObject({ kind: literal("review_items"), reviewItemIds: boundedList(reviewItemId) }),
]);

// Every non-terminal run state, derived from `states.ts` so it cannot drift.
const CANCELLABLE_RUN_STATES: readonly RunState[] = RUN_STATES.filter(
  (state) => !isTerminal("run", state),
);

/** Record 10's two ways a message reaches a run: into it now, or held for the next. */
export const FOLLOW_UP_DELIVERIES = ["steer_current_run", "run_next"] as const;
export type FollowUpDelivery = (typeof FOLLOW_UP_DELIVERIES)[number];

/**
 * Which deliveries a message may have in each run state. The object admits a
 * `run.follow_up` by this table and both clients choose their offer from it,
 * so the two cannot disagree. A starting run holds messages: the bridge takes
 * a steer only once the run is running. A paused or interrupted run is
 * continued with a steer, since it sends no ending a held message waits for.
 * `created` is what the object reads for a run it does not know, so nothing
 * is held for it.
 */
export const RUN_STATE_DELIVERIES: Readonly<Record<RunState, readonly FollowUpDelivery[]>> = {
  created: [],
  queued: ["run_next"],
  provisioning: ["run_next"],
  ready: ["run_next"],
  running: ["steer_current_run", "run_next"],
  waiting_for_approval: ["steer_current_run", "run_next"],
  paused: ["steer_current_run"],
  interrupted: ["steer_current_run"],
  verified: [],
  completed_with_warnings: [],
  completed: [],
  blocked: [],
  failed: [],
  cancelled: [],
};

/** Whether a message may reach a run in `state` with `delivery`. */
export function deliveryAllowed(state: RunState, delivery: FollowUpDelivery): boolean {
  return RUN_STATE_DELIVERIES[state].includes(delivery);
}

/**
 * At most this many messages wait for the next run at once. It bounds the
 * read every client socket's connect makes of them.
 */
export const MAX_HELD_MESSAGES = 20;

interface RunCommandSpec<P extends GenericSchema = GenericSchema> {
  readonly scope: "run";
  readonly allowedRunStates: readonly RunState[];
  readonly payload: P;
}

interface SessionCommandSpec<P extends GenericSchema = GenericSchema> {
  readonly scope: "session";
  readonly allowedSessionStates: readonly SessionState[];
  readonly payload: P;
}

type CommandSpecInput = RunCommandSpec | SessionCommandSpec;

function defineCommands<const D extends Record<string, CommandSpecInput>>(specs: D): D {
  return specs;
}

export const COMMAND_CATALOG = defineCommands({
  // Record 10: with no active run, a user message starts one. The session
  // object mints the runId. `continuesRunId` names a prior run being resumed.
  // `skipRequiredChecks`, here and on `run.follow_up`, is the user's explicit
  // skip; absent means false, and nothing infers a skip from message text.
  // The browser no longer offers it, since a prompted run runs no checks; it
  // still parses so an old client's command is not refused.
  "run.start": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({
      instruction: strictObject({
        messageId,
        text: bodyText,
        attachments: messageAttachments,
      }),
      model: modelRecord,
      continuesRunId: nullable(runId),
      skipRequiredChecks: exactOptional(boolean()),
      // Record 14: run the repository's checks without prompting the agent.
      // The instruction is kept for the timeline and never sent to the runtime.
      checksOnly: exactOptional(boolean()),
      // Record 07: the composer's toggle, letting the agent push (and open a
      // draft pull request) itself during the run this message starts. Absent
      // lets it do neither unless the session's own setting does.
      gitAllowance: exactOptional(gitAllowance),
    }),
  },
  // Record 10: a message during active work steers the current run or is
  // held for the next, as `RUN_STATE_DELIVERIES` allows. A steer on a
  // `paused` or `interrupted` run resumes it on a new generation.
  "run.follow_up": {
    scope: "run",
    allowedRunStates: RUN_STATES.filter((state) => RUN_STATE_DELIVERIES[state].length > 0),
    payload: strictObject({
      messageId,
      text: bodyText,
      attachments: messageAttachments,
      delivery: picklist(FOLLOW_UP_DELIVERIES),
      skipRequiredChecks: exactOptional(boolean()),
      // Record 07: as on `run.start`, for the run this message steers; a
      // message held for the next run carries none.
      gitAllowance: exactOptional(gitAllowance),
      // For `run_next`, the next run's effort; absent keeps the current one.
      // A steer carries none, because changing effort mid-run restarts the
      // provider's prompt cache.
      effort: exactOptional(nullable(effortLevel)),
    }),
  },
  "run.pause": {
    scope: "run",
    allowedRunStates: ["running", "waiting_for_approval"],
    payload: strictObject({
      reason: picklist(["user_requested", "idle_stop", "no_progress", "lifetime_ceiling"]),
    }),
  },
  // Record 10: legal from any state the run has not already left.
  "run.cancel": {
    scope: "run",
    allowedRunStates: CANCELLABLE_RUN_STATES,
    payload: strictObject({
      reason: nullable(summaryText),
      checkpointFirst: boolean(),
    }),
  },
  // A run whose sandbox stopped while its card waited is answered too: the
  // answer then resumes it on a new sandbox.
  "approval.resolve": {
    scope: "run",
    allowedRunStates: ["waiting_for_approval", "paused", "interrupted"],
    // Who decided and when are not the browser's to say: the control plane
    // records the user it verified on the socket and its own clock.
    // `scope` widens an approval of the agent's own permission ask to the
    // session or the workspace; absent means this request only.
    payload: strictObject({
      approvalId,
      decision: picklist(["approved", "rejected"]),
      scope: exactOptional(approvalScope),
    }),
  },
  // Record 09: the approvals picker below the composer. The object writes the
  // session's mode; the browser saves the workspace's default.
  "approval.mode": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({ mode: approvalMode }),
  },
  // The user's answer to the agent's open question, or its dismissal. Like
  // `approval.resolve`, who answered and when are the control plane's to say.
  // A paused or interrupted run is answered too: the answer then resumes it.
  "question.resolve": {
    scope: "run",
    allowedRunStates: ["running", "waiting_for_approval", "paused", "interrupted"],
    payload: variant("action", [
      strictObject({ action: literal("answer"), questionId, answers: questionAnswers }),
      strictObject({ action: literal("dismiss"), questionId }),
    ]),
  },
  "context.add": {
    scope: "run",
    allowedRunStates: ["running", "waiting_for_approval"],
    payload: strictObject({
      items: pipe(array(contextItem), minLength(1), maxLength(LIMITS.listItems)),
    }),
  },
  // The spending card's "Continue": the person allows a fixed amount more
  // model spend for this session, and a run the limit paused resumes. The
  // object sets the amount, so a client cannot choose it.
  "spend.raise": {
    scope: "run",
    allowedRunStates: ["paused"],
    payload: strictObject({}),
  },
  // Record 12: stops one subagent of the run; the run and its other subagents
  // go on. The bridge aborts that subagent's own conversation.
  "agent.stop": {
    scope: "run",
    allowedRunStates: ["running", "waiting_for_approval"],
    payload: strictObject({ agentId }),
  },
  // Record 04: a session-level action on the current sandbox, not one run,
  // so it stays available while archiving.
  "checkpoint.create": {
    scope: "session",
    allowedSessionStates: ["active", "archived"],
    payload: strictObject({
      reason: picklist(["user_requested", "idle", "lifetime_ceiling", "pause", "cancel"]),
    }),
  },
  // Records 07 and 09: the user's side of the session's Git policy. `confirm`
  // and `decline` answer the open proposal by id, and `confirm` names the
  // policy version the card showed, so a stale click changes nothing. `set`
  // writes the policy directly. The agent never issues this command; its
  // proposals wait for one of these.
  "policy.set": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: variant("action", [
      strictObject({
        action: literal("confirm"),
        proposalId,
        policyVersion: counter,
        // The task branch's name, chosen at the first push (`branch-name.ts`);
        // ignored once the session has one.
        branchName: exactOptional(branchName),
      }),
      strictObject({ action: literal("decline"), proposalId }),
      strictObject({
        action: literal("set"),
        policyVersion: counter,
        commit: picklist(["auto", "manual"]),
        push: picklist(["auto", "manual", "never"]),
        pullRequest: picklist(["auto_after_verification", "manual", "never"]),
        // Whether the agent may ask for a push it may not make itself; absent keeps what is stored.
        agentPush: exactOptional(picklist(["ask", "off"])),
        branchName: exactOptional(branchName),
      }),
    ]),
  },
  // Record 08: start or stop the repository's app (`start` in the project
  // file) in the current sandbox. The bridge refuses when the file names no
  // app, or one is already running; what happens is reported as
  // `environment.app`.
  "app.start": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({}),
  },
  "app.stop": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({}),
  },
  // Record 14: whether a publish runs OnCue's checks first when none
  // describes the code. The object keeps it; the bridge never hears of it,
  // and the agent has no way to set it.
  "checks.set": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({ beforePublish: boolean() }),
  },
  // Record 07: the Push button. The object pushes the session's branch when a
  // sandbox is attached and no run is running; `pushAnyway` pushes code the
  // last checks run failed, which the user saw and chose to push.
  // `openPullRequest` opens the draft pull request once the push lands: the
  // person's Yes to the agent's offer of both.
  "git.push": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({
      pushAnyway: exactOptional(boolean()),
      openPullRequest: exactOptional(boolean()),
    }),
  },
  // Record 07: the Create PR button. The control plane opens the session's
  // draft pull request for the pushed branch, or updates the one it has.
  "pull_request.open": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({}),
  },
  // Record 07: delete the session's branch and hidden ref once its pull
  // request is merged or closed, and bring the base branch's new commits in
  // with a merge. Both are the person's buttons; the object decides each.
  "git.cleanup": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({}),
  },
  "git.update_from_base": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({}),
  },
  // Records 02 and 13: the owner's terminal in the current sandbox. The
  // object handles both and never sends them to the bridge as commands; it
  // tells the bridge with a `bridge.terminal` frame. `rows` and `cols` are
  // the first size, bounded as the supervisor bounds them.
  "terminal.open": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({ rows: terminalRows, cols: terminalCols }),
  },
  "terminal.close": {
    scope: "session",
    allowedSessionStates: ["active", "archived"],
    payload: strictObject({ terminalId }),
  },
  // Records 07 and 14: read GitHub's CI and review comments for the
  // session's branch now. The object bounds how often, and the bridge never
  // hears of it.
  "feedback.refresh": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({}),
  },
  // Record 14: Fix CI for the failed checks GitHub reported at `headSha`. The
  // object starts a run whose instruction it writes, with GitHub's text in an
  // untrusted block; `allowPush` is the person's "Let the agent push the fix",
  // kept for that run only.
  "ci.fix": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({ headSha: sha, allowPush: exactOptional(boolean()) }),
  },
  // Record 16: Address feedback for the chosen review items, as Fix CI does.
  "review.address": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({
      reviewItemIds: pipe(array(reviewItemId), minLength(1), maxLength(20)),
      allowPush: exactOptional(boolean()),
    }),
  },
  // Record 16: the person chose not to act on a review item.
  "review.dismiss": {
    scope: "session",
    allowedSessionStates: ["active"],
    payload: strictObject({ reviewItemId }),
  },
  // Always issuable: a clean runtime teardown must not be blocked by the
  // gate that blocks new work.
  "runtime.shutdown": {
    scope: "session",
    allowedSessionStates: SESSION_STATES,
    payload: strictObject({
      reason: picklist(["idle", "replaced", "terminated", "cancelled"]),
      graceMs: counter,
    }),
  },
});

export type CommandCatalog = typeof COMMAND_CATALOG;
export type CommandType = keyof CommandCatalog & string;
export const COMMAND_TYPES = Object.keys(COMMAND_CATALOG) as readonly CommandType[];

export function isCommandType(value: string): value is CommandType {
  return Object.hasOwn(COMMAND_CATALOG, value);
}

export type ScopeOfCommand<T extends CommandType> = CommandCatalog[T]["scope"];
export type CommandPayloadOf<T extends CommandType> = InferOutput<CommandCatalog[T]["payload"]>;

/**
 * Compile-time gate on the command names: changing a key in
 * `COMMAND_CATALOG` makes an arm below non-`never` and fails `tsc`.
 */
type ExpectedCommandType =
  | "run.start"
  | "run.follow_up"
  | "run.pause"
  | "run.cancel"
  | "approval.resolve"
  | "approval.mode"
  | "question.resolve"
  | "context.add"
  | "agent.stop"
  | "checkpoint.create"
  | "policy.set"
  | "app.start"
  | "app.stop"
  | "checks.set"
  | "git.push"
  | "pull_request.open"
  | "git.cleanup"
  | "git.update_from_base"
  | "terminal.open"
  | "terminal.close"
  | "feedback.refresh"
  | "ci.fix"
  | "review.address"
  | "review.dismiss"
  | "spend.raise"
  | "runtime.shutdown";

type CommandTypesMatchExpected = [
  Exclude<ExpectedCommandType, CommandType> extends never ? true : never,
  Exclude<CommandType, ExpectedCommandType> extends never ? true : never,
];
export const COMMAND_TYPES_MATCH_EXPECTED: CommandTypesMatchExpected = [true, true];

/**
 * The state a command's issuer believes holds, scoped by the command's own
 * `scope` so a run-scoped command without a runId cannot be written.
 */
export type CommandExpectation<T extends CommandType> =
  ScopeOfCommand<T> extends "run"
    ? { readonly scope: "run"; readonly state: RunState }
    : { readonly scope: "session"; readonly state: SessionState };

export type CommandEnvelopeFields<T extends CommandType> = {
  readonly commandId: CommandId;
  readonly sessionId: SessionId;
  readonly runId: RunIdFor<ScopeOfCommand<T>>;
  readonly issuedAt: Timestamp;
  readonly issuedByUserId: UserId;
  readonly expected: CommandExpectation<T>;
};

export type CommandOf<T extends CommandType> = T extends CommandType
  ? CommandEnvelopeFields<T> & { readonly type: T; readonly payload: CommandPayloadOf<T> }
  : never;

export type ProtocolCommand = CommandOf<CommandType>;

/**
 * Validates one command's payload. A rejection names the field path and
 * expectation, never the received value.
 */
export function parseCommandPayload<T extends CommandType>(
  type: T,
  raw: unknown,
): { readonly ok: true; readonly value: CommandPayloadOf<T> } | ParseFailure {
  const spec = COMMAND_CATALOG[type];
  const result = safeParse(spec.payload, raw);
  if (!result.success) {
    return toFailure("payload", result.issues, "payload");
  }
  return { ok: true, value: result.output as CommandPayloadOf<T> };
}

type Expectation =
  | { readonly scope: "run"; readonly state: RunState }
  | { readonly scope: "session"; readonly state: SessionState };

/**
 * Whether `type` may be issued given the state its issuer expects. A scope
 * mismatch between command and expectation returns false rather than throwing.
 */
export function canIssueCommand(type: CommandType, expected: Expectation): boolean {
  // Widened explicitly: indexing by a union `type` infers a union of literal
  // tuples, whose `.includes` accepts only states common to every entry.
  const spec: CommandSpecInput = COMMAND_CATALOG[type];
  if (spec.scope === "run") {
    if (expected.scope !== "run") return false;
    return spec.allowedRunStates.includes(expected.state);
  }
  if (expected.scope !== "session") return false;
  return spec.allowedSessionStates.includes(expected.state);
}

export interface CommandExpectations {
  readonly expected: Expectation;
  /**
   * Command ids the session already applied, so a retry returns the earlier
   * result instead of applying twice (record 01). Checked on the command path
   * because several events legitimately share one command id.
   */
  readonly processedCommandIds: ReadonlySet<string>;
}

export type CommandAdmission =
  | { readonly kind: "accept" }
  | { readonly kind: "already_processed"; readonly commandId: string }
  | { readonly kind: "wrong_state"; readonly type: CommandType };

/**
 * The admission decision for an inbound command. Idempotency is checked
 * before state, so a retry is reported as a repeat, not an illegal transition.
 */
export function admitCommand(
  type: CommandType,
  id: string,
  expectations: CommandExpectations,
): CommandAdmission {
  if (expectations.processedCommandIds.has(id)) {
    return { kind: "already_processed", commandId: id };
  }
  if (!canIssueCommand(type, expectations.expected)) {
    return { kind: "wrong_state", type };
  }
  return { kind: "accept" };
}

export { commandId };
