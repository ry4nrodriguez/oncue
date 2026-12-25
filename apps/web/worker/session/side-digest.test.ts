// The side chat's digest and news (record 13, "Side chat"): what each stored
// event is told as, what is left out, and the bounds that hold however long
// the session has run.

import { reviewFixtureEvents, subagentFixtureEvents } from "@oncue/client/testing";
import { SIDE_LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import approvalFlow from "../../../../packages/protocol/fixtures/approval-flow.jsonl?raw";
import goodStream from "../../../../packages/protocol/fixtures/good-stream.jsonl?raw";
import largeLog from "../../../../packages/protocol/fixtures/large-log-artifact.jsonl?raw";
import permissionFlow from "../../../../packages/protocol/fixtures/permission-flow.jsonl?raw";
import questionFlow from "../../../../packages/protocol/fixtures/question-flow.jsonl?raw";
import resumeAfterReplacement from "../../../../packages/protocol/fixtures/resume-after-replacement.jsonl?raw";
import subagents from "../../../../packages/protocol/fixtures/subagents.jsonl?raw";
import {
  chatTurns,
  composeDigest,
  composeNews,
  DIFF_FILES,
  type DigestRow,
  MESSAGE_CHARS,
  PATCH_CHARS,
  renderEvent,
  renderFacts,
  type SessionFacts,
  STEP_INPUT_CHARS,
  STEP_RESULT_CHARS,
} from "./side-digest";

const AT = "2026-12-03T10:11:12.000Z";

function envelope(type: string, payload: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, runId: "run_1", occurredAt: AT, payload, ...extra });
}

function render(type: string, payload: unknown, extra: Record<string, unknown> = {}) {
  return renderEvent(envelope(type, payload, extra), { patchShown: false });
}

const FACTS: SessionFacts = {
  title: "Fix the parser",
  sessionState: "active",
  run: { runId: "run_1", state: "running", outcome: null },
  harness: "opencode",
  model: { provider: "anthropic", modelId: "claude-sonnet-4-6", effort: "low" },
  repository: "acme/app",
  branch: "oncue/fix-parser",
  sandbox: "attached",
};

describe("renderEvent: what each stored event is told as", () => {
  it("tells the person's instruction in full, with the run and model", () => {
    const line = render("run.queued", {
      trigger: "initial",
      model: { modelId: "claude-sonnet-4-6" },
      instruction: { text: "Fix the failing test\nin parser.ts" },
    });
    expect(line).toBe(
      "2026-12-03T10:11:12Z [run run_1] A run was queued (initial, claude-sonnet-4-6). The person's instruction:\nFix the failing test\nin parser.ts",
    );
  });

  it("cuts a long instruction and says how much was cut", () => {
    const line = render("run.queued", { instruction: { text: "a".repeat(MESSAGE_CHARS + 5) } });
    expect(line).toContain("[cut, 5 more characters]");
  });

  it.each([
    ["run.started", "The run started."],
    ["run.paused", "The run was paused."],
    ["run.interrupted", "The run was interrupted."],
  ])("tells %s in a line", (type, words) => {
    expect(render(type, {})).toContain(words);
  });

  it("tells a run's end with what changed and any error", () => {
    expect(
      render("run.failed", {
        summary: { whatChanged: "Edited  parser.ts" },
        error: { message: "The sandbox stopped" },
      }),
    ).toBe(
      "2026-12-03T10:11:12Z [run run_1] The run ended: failed.\n  What changed: Edited parser.ts\n  Error: The sandbox stopped",
    );
    expect(render("run.verified", { summary: null })).toBe(
      "2026-12-03T10:11:12Z [run run_1] The run ended: verified.",
    );
  });

  it("tells a message sent to the running agent and one held for the next run", () => {
    expect(
      render("message.queued", { text: "Also docs", delivery: "run_next" }, { runId: null }),
    ).toContain("[session] The person sent a message for the next run:\nAlso docs");
    expect(
      render("message.queued", { text: "Stop that", delivery: "steer_current_run" }),
    ).toContain("to the running agent");
  });

  it("tells the agent's own words, only its text parts, and nothing for an empty or user message", () => {
    expect(
      render("message.completed", {
        role: "assistant",
        parts: [
          { type: "reasoning_summary", text: "thinking" },
          { type: "text", text: "Done." },
          null,
          { type: "text", text: "" },
          { type: "text", text: "Next." },
        ],
      }),
    ).toBe("2026-12-03T10:11:12Z [run run_1] The agent wrote:\nDone.\nNext.");
    expect(render("message.completed", { role: "assistant", parts: [] })).toBeNull();
    expect(render("message.completed", { role: "assistant", parts: "none" })).toBeNull();
    expect(
      render("message.completed", { role: "user", parts: [{ type: "text", text: "hi" }] }),
    ).toBeNull();
  });

  it("tells a step once its input is whole, with a piece of it", () => {
    expect(
      render("tool.requested", {
        toolCallId: "call_0123456789abcdef",
        title: "Run   tests",
        category: "shell",
        input: { command: "npm test" },
        inputComplete: true,
      }),
    ).toBe(
      '2026-12-03T10:11:12Z [run run_1] Step 89abcdef: Run tests (shell). Input: {"command":"npm test"}',
    );
    expect(render("tool.requested", { inputComplete: false })).toBeNull();
    expect(
      render("tool.requested", { inputComplete: true, input: "x".repeat(STEP_INPUT_CHARS + 1) }),
    ).toContain("[cut, 1 more characters]");
    expect(render("tool.requested", { inputComplete: true })).toContain("Input: null");
  });

  it("tells a step's result with a piece of an inline value and its exit code", () => {
    expect(
      render("tool.completed", {
        toolCallId: "call_1",
        exitCode: 1,
        result: { kind: "inline", summary: "1 failed", value: { failed: 1 } },
      }),
    ).toBe('2026-12-03T10:11:12Z [run run_1] Step call_1 finished, exit 1: 1 failed {"failed":1}');
    expect(
      render("tool.completed", {
        toolCallId: "call_2",
        exitCode: null,
        result: { kind: "artifact", summary: "large output" },
      }),
    ).toBe("2026-12-03T10:11:12Z [run run_1] Step call_2 finished: large output");
    expect(render("tool.completed", { result: [] })).toContain("finished: ");
  });

  it("tells a failed step with its category and error", () => {
    expect(
      render("tool.failed", {
        toolCallId: "call_3",
        category: "denied_by_policy",
        errorText: "x".repeat(STEP_RESULT_CHARS + 2),
      }),
    ).toContain("Step call_3 failed (denied_by_policy): ");
  });

  it("tells a question in full, with its options", () => {
    expect(
      render("question.asked", {
        questionId: "q_1",
        questions: [
          {
            header: "Database",
            text: "Which one?",
            options: [{ label: "SQLite" }, { label: "" }, null, "Postgres", { label: "D1" }],
          },
          { header: "Note", text: "Anything else?", options: [] },
          null,
        ],
      }),
    ).toBe(
      "2026-12-03T10:11:12Z [run run_1] The agent asked the person (question q_1):\n  Database: Which one? Options: SQLite; D1\n  Note: Anything else?\n  : ",
    );
  });

  it("tells a question's answer and its dismissal", () => {
    expect(render("question.answered", { questionId: "q_1", answers: [["SQLite"]] })).toContain(
      'answered question q_1: [["SQLite"]]',
    );
    expect(render("question.dismissed", { questionId: "q_1", reason: "user" })).toContain(
      "Question q_1 was dismissed (user).",
    );
  });

  it("tells an approval asked for, decided, and expired", () => {
    expect(
      render("approval.requested", {
        approvalId: "apr_1",
        risk: "high",
        title: "Push",
        intendedAction: "Push to main",
      }),
    ).toContain("asked for approval (apr_1, high risk): Push. Push to main");
    expect(render("approval.resolved", { approvalId: "apr_1", decision: "approved" })).toContain(
      "Approval apr_1 was approved.",
    );
    expect(render("approval.resolved", { approvalId: "apr_1" })).toContain("was resolved.");
    expect(render("approval.expired", { approvalId: "apr_1" })).toContain(
      "Approval apr_1 expired.",
    );
  });

  it("tells each subagent in a line and leaves out its own steps", () => {
    expect(
      render("agent.started", { agentId: "ag_1", name: "explore", description: "Find callers" }),
    ).toContain("Subagent explore started: Find callers");
    expect(
      render("agent.completed", { agentId: "ag_1", status: "completed", resultSummary: "Found 3" }),
    ).toContain("A subagent completed: Found 3");
    expect(
      render("agent.completed", { agentId: "ag_1", status: "failed", resultSummary: null }),
    ).toContain("A subagent failed.");
    expect(
      render("tool.requested", { agentId: "ag_1", inputComplete: true, title: "Read" }),
    ).toBeNull();
    expect(
      render("message.completed", { agentId: "ag_1", role: "assistant", parts: [] }),
    ).toBeNull();
  });

  it("tells the plan and the checks' result", () => {
    expect(render("plan.created", { planId: "p_1", steps: ["a"] })).toContain("The plan: ");
    expect(render("plan.updated", { planId: "p_1" })).toContain("The plan: ");
    expect(
      render("verification.completed", { proposedOutcome: "verified", required: { passed: 2 } }),
    ).toContain('proposing verified. Required: {"passed":2}');
  });

  it("tells only the newest session diff, with its files and inline patch", () => {
    const state = { patchShown: false };
    const files = Array.from({ length: DIFF_FILES + 2 }, (_, index) => ({
      path: `src/f${index}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
    }));
    const newest = renderEvent(
      envelope("diff.updated", {
        scope: "session",
        files: [{ path: "a.ts", status: "added" }, null, ...files],
        body: { kind: "inline", patch: "p".repeat(PATCH_CHARS + 1) },
      }),
      state,
    );
    expect(newest).toContain(
      `changes so far, ${DIFF_FILES + 4} files:\n  added a.ts (+0 -0)\n    (+0 -0)`,
    );
    expect(newest).toContain("and 4 more files");
    expect(newest).toContain("[cut, 1 more characters]");
    expect(state.patchShown).toBe(true);
    expect(
      renderEvent(envelope("diff.updated", { scope: "session", files: [], body: {} }), state),
    ).toBeNull();
    expect(render("diff.updated", { scope: "turn", files: [] })).toBeNull();
    expect(render("diff.updated", { scope: "session", body: { kind: "artifact" } })).toContain(
      "The patch is stored apart and is not shown here.",
    );
  });

  it("tells nothing for an event it does not know, or a stored row it cannot read", () => {
    expect(render("message.delta", { text: "x" })).toBeNull();
    expect(render("usage.updated", {})).toBeNull();
    expect(renderEvent("not json", { patchShown: false })).toBeNull();
    expect(renderEvent(JSON.stringify({ type: 5, payload: {} }), { patchShown: false })).toBeNull();
    expect(renderEvent(JSON.stringify({ type: "run.started" }), { patchShown: false })).toBeNull();
  });

  it("reads a row with no time, no run, and a null payload", () => {
    expect(
      renderEvent(JSON.stringify({ type: "run.started", payload: null }), { patchShown: false }),
    ).toBe("[session] The run started.");
  });
});

describe("renderFacts", () => {
  it("states the session as OnCue knows it", () => {
    expect(renderFacts(FACTS)).toBe(
      [
        "What OnCue knows now:",
        "- Session: Fix the parser (active)",
        "- Latest run run_1: running",
        "- Model: claude-sonnet-4-6 (anthropic, effort low)",
        "- Harness: opencode",
        "- Repository: acme/app, branch oncue/fix-parser",
        "- Sandbox: attached",
      ].join("\n"),
    );
  });

  it("says what is not there", () => {
    expect(
      renderFacts({
        title: null,
        sessionState: "archived",
        run: null,
        harness: null,
        model: null,
        repository: null,
        branch: null,
        sandbox: null,
      }),
    ).toBe(
      [
        "What OnCue knows now:",
        "- Session: untitled (archived)",
        "- No run yet.",
        "- Sandbox: none",
      ].join("\n"),
    );
    expect(
      renderFacts({
        ...FACTS,
        run: { runId: "run_2", state: "completed", outcome: "completed" },
        model: { provider: "anthropic", modelId: "claude-sonnet-4-5", effort: null },
        branch: null,
      }),
    ).toContain(
      "- Latest run run_2: completed, completed\n- Model: claude-sonnet-4-5 (anthropic)\n- Harness: opencode\n- Repository: acme/app\n",
    );
  });
});

function rows(count: number, from = 1): DigestRow[] {
  return Array.from({ length: count }, (_, index) => {
    const sequence = from + count - 1 - index;
    return {
      sequence,
      envelope: envelope("tool.requested", {
        toolCallId: `call_${sequence}`,
        title: `Step ${sequence}`,
        category: "shell",
        input: { command: "x".repeat(250) },
        inputComplete: true,
      }),
    };
  });
}

describe("composeDigest", () => {
  it("puts the facts first and the record oldest first", () => {
    const digest = composeDigest(FACTS, rows(3), true);
    expect(digest.through).toBe(3);
    expect(digest.text.startsWith("What OnCue knows now:")).toBe(true);
    expect(digest.text.indexOf("Step 1")).toBeLessThan(digest.text.indexOf("Step 3"));
    expect(digest.text).not.toContain("Earlier parts");
  });

  it("keeps the newest of a 5,000-event log within its bound, and says the rest is not shown", () => {
    const digest = composeDigest(FACTS, rows(5_000), true);
    expect(digest.text.length).toBeLessThanOrEqual(SIDE_LIMITS.digestChars);
    expect(digest.text).toContain("Step 5000");
    expect(digest.text).not.toContain("Step 1 ");
    expect(digest.text).toContain("(Earlier parts of the session are not shown.)");
    expect(digest.through).toBe(5_000);
  });

  it("says earlier parts are not shown when the rows read stopped short of the first", () => {
    expect(composeDigest(FACTS, rows(2), false).text).toContain("Earlier parts");
  });

  it("is the same bytes for the same rows, so the cache serves a follow-up", () => {
    expect(composeDigest(FACTS, rows(40), true)).toEqual(composeDigest(FACTS, rows(40), true));
  });

  it("is facts alone for a session with no events, within a tiny bound", () => {
    const digest = composeDigest(FACTS, [], true);
    expect(digest.through).toBe(0);
    expect(composeDigest(FACTS, rows(3), true, 50).text).toHaveLength(50);
  });
});

describe("composeNews", () => {
  it("tells what happened since, oldest first, and moves the mark", () => {
    const news = composeNews(FACTS, rows(2, 11), true, 10);
    expect(news.through).toBe(12);
    expect(news.text).toContain(
      "Since the last question, oldest first:\n2026-12-03T10:11:12Z [run run_1] Step call_11: Step 11",
    );
    expect(news.text.indexOf("Step 11")).toBeLessThan(news.text.indexOf("Step 12"));
    expect(news.text).not.toContain("not shown");
  });

  it("is the facts alone, keeping the mark, when nothing it would tell happened", () => {
    const quiet = [{ sequence: 20, envelope: envelope("usage.updated", {}) }];
    expect(composeNews(FACTS, quiet, true, 10)).toEqual({ text: renderFacts(FACTS), through: 20 });
    expect(composeNews(FACTS, [], true, 10)).toEqual({ text: renderFacts(FACTS), through: 10 });
  });

  it("stays within its bound and says what it left out", () => {
    const news = composeNews(FACTS, rows(300, 1), true, 0);
    expect(news.text.length).toBeLessThanOrEqual(SIDE_LIMITS.newsChars);
    expect(news.text).toContain("(Some of what happened since is not shown.)");
    expect(composeNews(FACTS, rows(1, 5), false, 0).text).toContain("not shown");
  });
});

describe("chatTurns", () => {
  it("leads the first question with the digest and marks the cache there and at the newest", () => {
    const turns = chatTurns("DIGEST", [
      { role: "user", text: "What now?", news: null },
      { role: "assistant", text: "Tests.", news: null },
      { role: "user", text: "And then?", news: "NEWS" },
    ]);
    expect(turns).toEqual([
      {
        role: "user",
        text: "<session_record>\nDIGEST\n</session_record>\n\n<question>\nWhat now?\n</question>",
        cacheMark: true,
      },
      { role: "assistant", text: "Tests." },
      {
        role: "user",
        text: "<since_last_question>\nNEWS\n</since_last_question>\n\n<question>\nAnd then?\n</question>",
        cacheMark: true,
      },
    ]);
  });

  it("stands a missing answer as a short note, so the turns alternate", () => {
    const turns = chatTurns("D", [
      { role: "user", text: "Q1", news: null },
      { role: "assistant", text: "  ", news: null },
    ]);
    expect(turns[1]).toEqual({ role: "assistant", text: "(No answer.)" });
    expect(turns).toHaveLength(2);
  });

  it("is nothing for nothing", () => {
    expect(chatTurns("D", [])).toEqual([]);
  });
});

describe("the digest of each recorded session", () => {
  /** Rows as the object reads them: newest first, numbered in order. */
  function rowsOf(envelopes: readonly string[]): DigestRow[] {
    return envelopes.map((envelope, index) => ({ sequence: index + 1, envelope })).reverse();
  }
  const lines = (raw: string) => raw.split("\n").filter((line) => line.trim() !== "");
  const SESSIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["good-stream", lines(goodStream)],
    ["approval-flow", lines(approvalFlow)],
    ["permission-flow", lines(permissionFlow)],
    ["question-flow", lines(questionFlow)],
    ["subagents", lines(subagents)],
    ["resume-after-replacement", lines(resumeAfterReplacement)],
    ["large-log-artifact", lines(largeLog)],
    ["review", reviewFixtureEvents().map((event) => JSON.stringify(event))],
    ["subagent tree", subagentFixtureEvents().map((event) => JSON.stringify(event))],
  ];

  it.each(SESSIONS)("tells %s within its bound, the same bytes each time", (_name, envelopes) => {
    expect(envelopes.length).toBeGreaterThan(0);
    const rows = rowsOf(envelopes);
    const digest = composeDigest(FACTS, rows, true);
    expect(digest.text.length).toBeLessThanOrEqual(SIDE_LIMITS.digestChars);
    // Something of the record beyond the facts is told.
    expect(digest.text.length).toBeGreaterThan(renderFacts(FACTS).length);
    expect(composeDigest(FACTS, rows, true).text).toBe(digest.text);
  });
});
