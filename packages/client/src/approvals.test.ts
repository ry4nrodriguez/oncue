import type { ApprovalView, SessionView } from "@oncue/protocol";
import { emptyView, PERMISSION_CATEGORIES, RUNTIME_IDS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  approvalModeCommand,
  askedDetail,
  CATEGORY_LABEL,
  cardScopes,
  DEFAULT_CHOICES,
  effectiveMode,
  harnessAskLine,
  harnessAskLines,
  harnessAsksPermission,
  harnessPermissionAsks,
  isPermissionCategory,
  MODE_CHOICES,
  modeChoice,
  openPermissionApproval,
  permissionAnswerCommand,
  scopeDescription,
  widerAnswersReach,
  workspaceDefaultFor,
} from "./approvals";

const run = { runId: "run_1" as never };

function approval(overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    approvalId: "apr_1",
    runId: "run_1",
    category: "outside_project",
    state: "requested",
    title: "Read a file outside the project",
    intendedAction: "Reads /etc/hosts",
    resource: "/etc/hosts",
    toolCallId: null,
    toolCategory: null,
    expiresAt: "2026-12-03T12:10:00.000Z",
    ...overrides,
  } as ApprovalView;
}

describe("a card's answer", () => {
  it("sends only the answer, for the card's own category", () => {
    const command = permissionAnswerCommand(run, approval(), "approved", "always", "cmd_1");
    expect(command).toEqual({
      type: "approval.resolve",
      commandId: "cmd_1",
      runId: "run_1",
      expected: { scope: "run", state: "waiting_for_approval" },
      payload: { approvalId: "apr_1", decision: "approved", scope: "always" },
    });
  });

  it("denies without a scope", () => {
    expect(permissionAnswerCommand(run, approval(), "rejected", undefined, "c")?.payload).toEqual({
      approvalId: "apr_1",
      decision: "rejected",
    });
    expect(permissionAnswerCommand(run, approval(), "approved", undefined, "c")?.payload).toEqual({
      approvalId: "apr_1",
      decision: "approved",
    });
  });

  it("builds nothing for a scope the card does not offer, a deny with a scope, or another kind of card", () => {
    const secret = approval({ category: "secret_file" });
    expect(permissionAnswerCommand(run, secret, "approved", "session", "c")).toBeNull();
    expect(permissionAnswerCommand(run, secret, "approved", "always", "c")).toBeNull();
    expect(permissionAnswerCommand(run, secret, "approved", "once", "c")).not.toBeNull();
    expect(permissionAnswerCommand(run, approval(), "rejected", "once", "c")).toBeNull();
    expect(
      permissionAnswerCommand(
        run,
        approval({ category: "secret" as never }),
        "approved",
        "once",
        "c",
      ),
    ).toBeNull();
  });

  it("offers once alone for secret files and all three otherwise", () => {
    for (const category of PERMISSION_CATEGORIES) {
      expect(cardScopes(category)).toEqual(
        category === "secret_file" ? ["once"] : ["once", "session", "always"],
      );
    }
  });

  it("says the wider answers reach only the card's kind of request", () => {
    expect(widerAnswersReach("repeated_action")).toBe(
      "\u201cAllow for this session\u201d and \u201cAlways allow\u201d cover only repeating an action.",
    );
  });

  it("says each wider answer covers only its own kind of request", () => {
    expect(scopeDescription("once", "repeated_action")).toBe("Just this request.");
    expect(scopeDescription("session", "start_subagent")).toBe(
      "Don't ask again in this session about starting a subagent.",
    );
    expect(scopeDescription("always", "outside_project")).toBe(
      "Don't ask again in any session about files outside the project.",
    );
  });
});

describe("the picker", () => {
  it("names each mode once, with a default of asking", () => {
    expect(MODE_CHOICES.map((choice) => choice.mode)).toEqual(["ask", "session", "always"]);
    expect(modeChoice("ask").name).toBe("Ask each time");
    expect(modeChoice("unknown" as never).mode).toBe("ask");
    expect(DEFAULT_CHOICES.map((choice) => choice.mode)).toEqual(["ask", "always"]);
    // No mode borrows a card's button or a push level's name.
    for (const choice of MODE_CHOICES) {
      expect(["Allow once", "Ask first"]).not.toContain(choice.name);
    }
  });

  it("sends the session's half as a mode command and maps the workspace's half", () => {
    expect(approvalModeCommand("session", "cmd_2")).toEqual({
      type: "approval.mode",
      commandId: "cmd_2",
      runId: null,
      expected: { scope: "session", state: "active" },
      payload: { mode: "session" },
    });
    expect(workspaceDefaultFor("always")).toBe("always");
    expect(workspaceDefaultFor("session")).toBe("ask");
    expect(workspaceDefaultFor("ask")).toBe("ask");
  });

  it("shows the workspace's always over the session, the session's own choice otherwise, and nothing when unknown", () => {
    expect(effectiveMode("session", null)).toBeNull();
    expect(effectiveMode("session", "always")).toBe("always");
    expect(effectiveMode("session", "ask")).toBe("session");
    expect(effectiveMode("always", "ask")).toBe("ask");
    expect(effectiveMode(null, "ask")).toBe("ask");
  });
});

describe("harnesses", () => {
  it("reads what each harness asks from the catalog, with OpenCode as no choice", () => {
    expect(harnessPermissionAsks(null)).toBe("actions");
    expect(harnessPermissionAsks("opencode")).toBe("actions");
    expect(harnessPermissionAsks("claude")).toBe("subagent_starts");
    expect(harnessPermissionAsks("codex")).toBe("none");
    expect(harnessPermissionAsks("pi")).toBe("none");
    expect(harnessPermissionAsks("unheard-of")).toBe("none");
    expect(harnessAsksPermission("claude")).toBe(true);
    expect(harnessAsksPermission("codex")).toBe(false);
  });

  it("says plainly what the mode does not govern, and nothing for a harness it fully governs", () => {
    expect(harnessAskLine(null)).toBeNull();
    expect(harnessAskLine("opencode")).toBeNull();
    expect(harnessAskLine("codex")).toBe(
      "Codex doesn't ask about its actions, so this choice changes nothing for it.",
    );
    expect(harnessAskLine("claude")).toBe(
      "Claude Code asks only before starting a subagent; its other actions go ahead.",
    );
    expect(harnessAskLine("unheard-of")).toBe(
      "This harness doesn't ask about its actions, so this choice changes nothing for it.",
    );
    expect(harnessAskLines()).toHaveLength(
      RUNTIME_IDS.filter((id) => harnessPermissionAsks(id) !== "actions").length,
    );
  });
});

describe("what a card shows", () => {
  it("shows the whole command when the held call is a shell command", () => {
    const view = {
      ...emptyView(),
      tools: new Map([
        [
          "call_1",
          {
            toolCallId: "call_1",
            runtimeName: "bash",
            title: "bash",
            category: "shell",
            state: "running",
            failure: null,
            approval: null,
            result: null,
            output: [],
            input: { command: "cat /etc/hosts | head -n 400" },
          },
        ],
      ]),
    } as unknown as SessionView;
    expect(askedDetail(view, approval({ toolCallId: "call_1" as never }))).toEqual({
      text: "cat /etc/hosts | head -n 400",
      command: true,
    });
  });

  it("shows the resource, else what it intends, when there is no command", () => {
    const view = emptyView();
    expect(askedDetail(view, approval())).toEqual({ text: "/etc/hosts", command: false });
    expect(askedDetail(view, approval({ resource: "" }))).toEqual({
      text: "Reads /etc/hosts",
      command: false,
    });
  });

  it("finds the open permission card and skips settled ones and other kinds", () => {
    const open = approval({ approvalId: "apr_2" as never });
    const view = {
      ...emptyView(),
      openApprovalIds: ["apr_0", "apr_1", "apr_3", "apr_2"],
      approvals: new Map([
        ["apr_1", approval({ state: "approved" })],
        ["apr_3", approval({ approvalId: "apr_3" as never, category: "secret" as never })],
        ["apr_2", open],
      ]),
    } as unknown as SessionView;
    expect(openPermissionApproval(view)).toBe(open);
    expect(openPermissionApproval(emptyView())).toBeNull();
  });

  it("labels every category and recognizes only permission categories", () => {
    for (const category of PERMISSION_CATEGORIES) {
      expect(CATEGORY_LABEL[category].length).toBeGreaterThan(0);
      expect(isPermissionCategory(category)).toBe(true);
    }
    expect(isPermissionCategory("secret")).toBe(false);
  });
});
