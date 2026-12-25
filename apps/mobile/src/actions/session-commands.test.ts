import { describe, expect, it } from "@jest/globals";
import { DEFAULT_POLICY, type OutgoingCommand } from "@oncue/client";
import {
  canIssueCommand,
  type ModelRecord,
  parseCommandPayload,
  type RunView,
  type SessionView,
} from "@oncue/protocol";
import { fixture, viewOf } from "../timeline/fixtures.test-helper";
import {
  CONTINUE_MESSAGE,
  canContinue,
  checksCommand,
  INTENT_LABEL,
  intentFor,
  messageCommand,
  RUN_CHECKS_MESSAGE,
  waitReason,
} from "./compose";
import {
  addressFeedbackAction,
  agentLevelAction,
  agentStopAction,
  answerOf,
  appAction,
  approvalAction,
  approvalModeAction,
  cancelAction,
  checksBeforePublishAction,
  cleanupAction,
  dismissReviewAction,
  fixCiAction,
  messageAction,
  openPermission,
  openPullRequestAction,
  openQuestion,
  permissionAction,
  policyProposalAction,
  pushAction,
  questionAnswerAction,
  questionDismissAction,
  refreshFeedbackAction,
  runChecksAction,
  scopesFor,
  updateFromBaseAction,
} from "./session-commands";

/** Every command the phone builds must be one the protocol accepts, as the object reads it. */
function valid(command: OutgoingCommand | null): OutgoingCommand {
  expect(command).not.toBeNull();
  const built = command as OutgoingCommand;
  const parsed = parseCommandPayload(built.type, built.payload);
  expect(parsed).toMatchObject({ ok: true });
  expect(canIssueCommand(built.type, built.expected)).toBe(true);
  return built;
}

const view = (name: string, take?: number): SessionView => viewOf(fixture(name, take));
const RUNNING = view("good-stream", 6);
const ENDED = view("good-stream");

function runOf(v: SessionView): RunView {
  expect(v.run).not.toBeNull();
  return v.run as RunView;
}

describe("the composer's message", () => {
  it("steers a working run, and holds a message for the next run otherwise", () => {
    const run = runOf(RUNNING);
    expect(intentFor(run, true)).toBe("steer");
    const steer = valid(messageCommand({ run, text: "Use tabs.", sandboxLive: true }, "c1"));
    expect(steer).toMatchObject({
      type: "run.follow_up",
      commandId: "c1",
      runId: run.runId,
      payload: { messageId: "c1", text: "Use tabs.", delivery: "steer_current_run" },
    });
    const queued = { ...run, state: "queued" } as RunView;
    expect(intentFor(queued, true)).toBe("run_next");
    expect(
      messageCommand({ run: queued, text: "Then this.", sandboxLive: true, effort: "high" }, "c2"),
    ).toMatchObject({ payload: { delivery: "run_next", effort: "high" } });
    // A steer never changes effort.
    expect(
      messageCommand({ run, text: "x", sandboxLive: true, effort: "high" }, "c3")?.payload,
    ).not.toHaveProperty("effort");
  });

  it("holds a message for the next run when the person chose After this, and only while the run works", () => {
    const run = runOf(RUNNING);
    expect(
      messageCommand(
        { run, text: "Afterwards.", sandboxLive: true, effort: "high", holdForNext: true },
        "h1",
      ),
    ).toMatchObject({ type: "run.follow_up", payload: { delivery: "run_next", effort: "high" } });
    const waiting = { ...run, state: "waiting_for_approval" } as RunView;
    expect(
      messageCommand({ run: waiting, text: "x", sandboxLive: true, holdForNext: true }, "h2")
        ?.payload,
    ).toMatchObject({ delivery: "run_next" });
    // A starting run holds anyway; an ended one starts a run whatever was chosen.
    const queued = { ...run, state: "queued" } as RunView;
    expect(
      messageCommand({ run: queued, text: "x", sandboxLive: true, holdForNext: false }, "h3")
        ?.payload,
    ).toMatchObject({ delivery: "run_next" });
    const ended = runOf(ENDED);
    expect(
      messageCommand({ run: ended, text: "x", sandboxLive: false, holdForNext: true }, "h4")?.type,
    ).toBe("run.start");
  });

  it("starts the next run on the same model once the run ended, carrying a new effort", () => {
    const run = runOf(ENDED);
    expect(intentFor(run, false)).toBe("start_next");
    const next = valid(messageCommand({ run, text: "Now docs.", sandboxLive: false }, "c4"));
    expect(next).toMatchObject({
      type: "run.start",
      payload: { continuesRunId: run.runId, model: run.model },
    });
    expect(
      messageCommand({ run, text: "x", sandboxLive: false, effort: "low" }, "c5"),
    ).toMatchObject({ payload: { model: { ...run.model, effort: "low" } } });
  });

  it("runs on another model only where a change is allowed", () => {
    const ended = runOf(ENDED);
    const other = { ...(ended.model as ModelRecord), modelId: "other-model" } as ModelRecord;
    expect(
      messageCommand({ run: ended, text: "x", sandboxLive: false, nextModel: other }, "c6"),
    ).toMatchObject({ type: "run.start", payload: { model: other } });
    const running = runOf(RUNNING);
    expect(
      messageCommand({ run: running, text: "x", sandboxLive: true, nextModel: other }, "c7"),
    ).toMatchObject({ type: "run.follow_up" });
  });

  it("continues a paused run whose sandbox stopped, and sends nothing while it still runs", () => {
    const paused = { ...runOf(RUNNING), state: "paused" } as RunView;
    expect(canContinue(paused, false)).toBe(true);
    expect(intentFor(paused, false)).toBe("resume");
    expect(
      messageCommand({ run: paused, text: CONTINUE_MESSAGE, sandboxLive: false }, "c8"),
    ).toMatchObject({ type: "run.follow_up", payload: { delivery: "steer_current_run" } });
    expect(intentFor(paused, true)).toBe("wait");
    expect(waitReason(paused, true)).toBe("sandbox_running");
    expect(messageCommand({ run: paused, text: "x", sandboxLive: true }, "c9")).toBeNull();
    const replacing = {
      ...runOf(RUNNING),
      state: "interrupted",
      interruption: { reason: "sandbox_replaced" },
    } as unknown as RunView;
    expect(canContinue(replacing, false)).toBe(false);
    expect(waitReason(replacing, false)).toBe("replacing");
    expect(waitReason(runOf(RUNNING), true)).toBeNull();
    expect(INTENT_LABEL.wait).toBe("Can't send to this run yet");
  });

  it("sends nothing for empty text, or with no run to continue on", () => {
    expect(messageCommand({ run: runOf(RUNNING), text: "  ", sandboxLive: true }, "c")).toBeNull();
    expect(messageCommand({ run: null, text: "Hi", sandboxLive: false }, "c")).toBeNull();
    expect(messageAction({ run: null, text: "Hi", sandboxLive: false }).key).toBe("message");
  });

  it("runs checks only once the run has ended on a usable model", () => {
    const ended = runOf(ENDED);
    expect(valid(checksCommand(ended, "k1"))).toMatchObject({
      payload: { checksOnly: true, instruction: { text: RUN_CHECKS_MESSAGE } },
    });
    expect(checksCommand(runOf(RUNNING), "k2")).toBeNull();
    expect(checksCommand(ended, "k3", false)).toBeNull();
    expect(runChecksAction(ended).key).toBe(`checks:${ended.runId}`);
    expect(runChecksAction(null).build("k4")).toBeNull();
  });
});

describe("approvals", () => {
  const asking = view("permission-flow", 9);
  const secret = view("permission-flow", 14);

  it("finds the open permission card and answers it once, for the session, or always", () => {
    const approval = openPermission(asking);
    expect(approval?.category).toBe("outside_project");
    const run = runOf(asking);
    for (const scope of ["once", "session", "always"] as const) {
      const action = permissionAction(run, approval as never, "approved", scope);
      expect(action.key).toBe(`permission:apr_outside:approved:${scope}`);
      expect(valid(action.build("a1"))).toMatchObject({
        type: "approval.resolve",
        runId: run.runId,
        expected: { scope: "run", state: "waiting_for_approval" },
        payload: { approvalId: "apr_outside", decision: "approved", scope },
      });
    }
    const deny = permissionAction(run, approval as never, "rejected");
    expect(valid(deny.build("a2")).payload).toEqual({
      approvalId: "apr_outside",
      decision: "rejected",
    });
  });

  it("offers a secret file only once or deny, and sends nothing wider", () => {
    const approval = openPermission(secret);
    expect(approval?.category).toBe("secret_file");
    expect(scopesFor("secret_file")).toEqual(["once"]);
    const run = runOf(secret);
    expect(permissionAction(run, approval as never, "approved", "session").build("s")).toBeNull();
    expect(permissionAction(run, approval as never, "approved", "always").build("s")).toBeNull();
    expect(
      valid(permissionAction(run, approval as never, "approved", "once").build("s")),
    ).toBeTruthy();
    expect(valid(permissionAction(run, approval as never, "rejected").build("s"))).toBeTruthy();
    // A deny carries no scope.
    expect(permissionAction(run, approval as never, "rejected", "once").build("s")).toBeNull();
    // A category this build does not know is not answered from a permission card.
    expect(
      permissionAction(run, { approvalId: "x", category: "git_push" } as never, "approved").build(
        "s",
      ),
    ).toBeNull();
  });

  it("answers any other approval yes or no, and sets the session's approval mode", () => {
    const run = runOf(asking);
    expect(valid(approvalAction(run.runId, "apr_1", "approved").build("b"))).toMatchObject({
      payload: { approvalId: "apr_1", decision: "approved" },
    });
    expect(approvalAction(run.runId, "apr_1", "rejected").key).toBe("approval:apr_1:rejected");
    expect(valid(approvalModeAction("session").build("m"))).toMatchObject({
      type: "approval.mode",
      payload: { mode: "session" },
    });
  });
});

describe("questions", () => {
  const asked = view("question-flow", 8);
  const question = openQuestion(asked);

  it("answers with a choice, with typed text, or skips, as the web's card does", () => {
    expect(question).not.toBeNull();
    const q = question?.questions[0];
    if (q === undefined || question === null) {
      throw new Error("the fixture asks a question");
    }
    expect(answerOf(q, { chosen: ["SQLite"] })).toEqual(["SQLite"]);
    expect(answerOf(q, { chosen: ["SQLite", "Postgres"] })).toEqual(["Postgres"]);
    expect(answerOf(q, { chosen: ["SQLite"], typed: " MySQL " })).toEqual(["MySQL"]);
    expect(answerOf(q, { chosen: ["Nonsense"] })).toEqual([]);
    expect(
      answerOf({ ...q, multiple: true }, { chosen: ["SQLite", "Postgres"], typed: "x" }),
    ).toEqual(["Postgres", "SQLite", "x"]);
    expect(answerOf({ ...q, allowOther: false }, { chosen: [], typed: "x" })).toEqual([]);

    const answer = questionAnswerAction(asked, question, [{ chosen: ["Postgres"] }]);
    expect(valid(answer.build("q1"))).toMatchObject({
      type: "question.resolve",
      runId: "run_1",
      payload: { action: "answer", questionId: "qst_1", answers: [["Postgres"]] },
    });
    const skipped = questionAnswerAction(asked, question, []);
    expect(skipped.build("q2")?.payload).toMatchObject({ answers: [[]] });
    expect(skipped.key).not.toBe(answer.key);
    expect(valid(questionDismissAction(asked, question).build("q3")).payload).toEqual({
      action: "dismiss",
      questionId: "qst_1",
    });
  });

  it("sends nothing for a question already answered", () => {
    const answered = view("question-flow", 9);
    const settled = answered.questions.get("qst_1" as never);
    expect(settled?.state).toBe("answered");
    expect(openQuestion(answered)).toBeNull();
    expect(questionAnswerAction(answered, settled as never, []).build("q")).toBeNull();
    expect(questionDismissAction(answered, settled as never).build("q")).toBeNull();
  });
});

describe("the session's other buttons", () => {
  it("cancels the run and stops one subagent", () => {
    const run = runOf(RUNNING);
    expect(valid(cancelAction(run).build("x"))).toMatchObject({ type: "run.cancel" });
    const agents = view("subagents", 12);
    expect(valid(agentStopAction(agents, "ses_child_1").build("x"))).toMatchObject({
      type: "agent.stop",
      payload: { agentId: "ses_child_1" },
    });
    expect(agentStopAction(agents, "ses_unknown").build("x")).toBeNull();
  });

  it("pushes, opens the draft pull request, and keys each variant apart", () => {
    expect(valid(pushAction().build("p")).payload).toEqual({});
    expect(
      valid(pushAction({ pushAnyway: true, openPullRequest: true }).build("p")).payload,
    ).toEqual({ pushAnyway: true, openPullRequest: true });
    expect(
      new Set([
        pushAction().key,
        pushAction({ pushAnyway: true }).key,
        pushAction({ openPullRequest: true }).key,
      ]).size,
    ).toBe(3);
    expect(valid(openPullRequestAction().build("p")).type).toBe("pull_request.open");
    expect(valid(updateFromBaseAction().build("p")).type).toBe("git.update_from_base");
    expect(valid(cleanupAction().build("p")).type).toBe("git.cleanup");
  });

  it("sets how far the agent may go, and sends nothing for the level in force", () => {
    const toItself = agentLevelAction(DEFAULT_POLICY, "itself");
    expect(valid(toItself.build("l"))).toMatchObject({
      type: "policy.set",
      payload: {
        action: "set",
        policyVersion: 1,
        push: "auto",
        pullRequest: "auto_after_verification",
        agentPush: "ask",
      },
    });
    expect(valid(agentLevelAction(DEFAULT_POLICY, "only_me").build("l")).payload).toMatchObject({
      agentPush: "off",
    });
    expect(agentLevelAction(DEFAULT_POLICY, "ask").build("l")).toBeNull();
  });

  it("confirms or declines the agent's proposal, and sets checks before pushing", () => {
    expect(
      valid(
        policyProposalAction({ action: "confirm", proposalId: "prop_1", policyVersion: 2 }).build(
          "c",
        ),
      ).payload,
    ).toEqual({ action: "confirm", proposalId: "prop_1", policyVersion: 2 });
    expect(
      valid(policyProposalAction({ action: "decline", proposalId: "prop_1" }).build("c")).payload,
    ).toEqual({ action: "decline", proposalId: "prop_1" });
    expect(valid(checksBeforePublishAction(true).build("c")).payload).toEqual({
      beforePublish: true,
    });
  });

  it("refreshes GitHub's feedback, fixes CI, addresses and dismisses review items, and starts the app", () => {
    expect(valid(refreshFeedbackAction().build("f")).type).toBe("feedback.refresh");
    const sha = "3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
    expect(valid(fixCiAction(sha, true).build("f")).payload).toEqual({
      headSha: sha,
      allowPush: true,
    });
    expect(fixCiAction(sha, true).key).not.toBe(fixCiAction(sha, false).key);
    expect(valid(addressFeedbackAction(["rev_1"], false).build("f")).payload).toEqual({
      reviewItemIds: ["rev_1"],
    });
    expect(addressFeedbackAction([], false).build("f")).toBeNull();
    expect(valid(dismissReviewAction("rev_1").build("f")).type).toBe("review.dismiss");
    expect(valid(appAction(true).build("f")).type).toBe("app.start");
    expect(valid(appAction(false).build("f")).type).toBe("app.stop");
  });
});
