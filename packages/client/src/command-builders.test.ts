import { canIssueCommand, parseCommandPayload, type RunId } from "@oncue/protocol";
import { testModelRecord } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  addressFeedbackCommand,
  approvalCommand,
  appStartCommand,
  appStopCommand,
  asProposalId,
  cancelRunCommand,
  checksSetCommand,
  cleanupCommand,
  dismissReviewCommand,
  FIX_CHECKS_MESSAGE,
  feedbackRefreshCommand,
  fixCiCommand,
  followUpCommand,
  openPullRequestCommand,
  policyCommand,
  pushCommand,
  resolveConflictsMessage,
  startRunCommand,
  terminalCloseCommand,
  terminalOpenCommand,
  updateFromBaseCommand,
} from "./command-builders";
import type { OutgoingCommand } from "./commands";

const RUN = { runId: "run_1" as RunId, state: "running" as const };

/** Every command the screen can send, built the way it builds them. */
function everyCommand(): readonly OutgoingCommand[] {
  return [
    startRunCommand({
      commandId: "cmd_1",
      text: "Fix the build",
      model: testModelRecord() as never,
      continuesRunId: null,
    }),
    startRunCommand({
      commandId: "cmd_2",
      text: "Run the checks",
      model: testModelRecord() as never,
      continuesRunId: RUN.runId,
      skipRequiredChecks: true,
      checksOnly: true,
      gitAllowance: "push",
    }),
    followUpCommand({ commandId: "cmd_3", run: RUN, text: "and the docs", delivery: "run_next" }),
    followUpCommand({
      commandId: "cmd_4",
      run: RUN,
      text: "stop there",
      delivery: "steer_current_run",
      effort: null,
      skipRequiredChecks: true,
      gitAllowance: "push",
    }),
    cancelRunCommand(RUN, "cmd_5"),
    approvalCommand(RUN.runId, "cmd_6", { approvalId: "apr_1", decision: "approved" }),
    checksSetCommand("cmd_7", true),
    policyCommand("cmd_8", { action: "decline", proposalId: asProposalId("prop_1") }),
    pushCommand("cmd_9"),
    pushCommand("cmd_10", true, true),
    updateFromBaseCommand("cmd_11"),
    feedbackRefreshCommand("cmd_12"),
    fixCiCommand("cmd_13", "a".repeat(40), true),
    fixCiCommand("cmd_14", "b".repeat(40), false),
    addressFeedbackCommand("cmd_15", ["rvi_1"], true),
    addressFeedbackCommand("cmd_16", ["rvi_1"], false),
    dismissReviewCommand("cmd_17", "rvi_1"),
    cleanupCommand("cmd_18"),
    openPullRequestCommand("cmd_19"),
    terminalOpenCommand("cmd_20", { rows: 24, cols: 80 }),
    terminalCloseCommand("cmd_21", "term_1", false),
    terminalCloseCommand("cmd_22", "term_1", true),
    appStartCommand("cmd_23"),
    appStopCommand("cmd_24"),
  ];
}

describe("the command builders", () => {
  it("build payloads the protocol accepts, expecting a state the command may be issued in", () => {
    for (const command of everyCommand()) {
      const parsed = parseCommandPayload(command.type, command.payload);
      expect(parsed.ok, `${command.type} ${command.commandId}`).toBe(true);
      expect(canIssueCommand(command.type, command.expected), command.type).toBe(true);
    }
  });

  it("leave out what was not asked for, so the command omits the field", () => {
    const [plain, full] = everyCommand();
    expect(plain?.payload).not.toHaveProperty("skipRequiredChecks");
    expect(plain?.payload).not.toHaveProperty("checksOnly");
    expect(plain?.payload).not.toHaveProperty("gitAllowance");
    expect(full?.payload).toMatchObject({ skipRequiredChecks: true, checksOnly: true });
    // The message id is the command id, so a resend is the same message.
    expect(plain?.payload).toMatchObject({ instruction: { messageId: "cmd_1" } });
    // Only a steer carries the toggle.
    const held = followUpCommand({
      commandId: "cmd_x",
      run: RUN,
      text: "later",
      delivery: "run_next",
      gitAllowance: "push",
    });
    expect(held.payload).not.toHaveProperty("gitAllowance");
    expect(pushCommand("cmd_y").payload).toEqual({});
  });

  it("words the messages the buttons send", () => {
    expect(FIX_CHECKS_MESSAGE).toContain("checks failed");
    expect(resolveConflictsMessage(["a.ts", "b.ts"])).toContain("left in a.ts, b.ts:");
  });
});
