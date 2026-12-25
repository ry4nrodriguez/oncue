import { type CommittedEvent, foldEvents, type ToolView } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import { commandOf, firstLine, pathOf, summarizeTool, toolLine } from "./tool-summary";

function toolOf(
  request: Record<string, unknown>,
  end: "running" | "completed" | Record<string, unknown> = "completed",
): ToolView {
  const events: CommittedEvent[] = [
    makeCommittedEvent("tool.requested", { payload: request } as never, { sessionSequence: 1 }),
    makeCommittedEvent("tool.started", {}, { sessionSequence: 2 }),
  ];
  if (end === "completed") {
    events.push(makeCommittedEvent("tool.completed", {}, { sessionSequence: 3 }));
  } else if (end !== "running") {
    events.push(
      makeCommittedEvent("tool.failed", { payload: end } as never, { sessionSequence: 3 }),
    );
  }
  const tool = foldEvents(events).tools.get("tool_1" as never);
  if (tool === undefined) {
    throw new Error("the fixture folded no tool");
  }
  return tool;
}

describe("summarizeTool", () => {
  it("names a command by what ran, not by the note the agent wrote for it", () => {
    const tool = toolOf({
      category: "shell",
      title: "List the files",
      input: { command: "ls -la", description: "List the files" },
    });
    expect(summarizeTool(tool)).toEqual({ verb: "Ran", target: "ls -la", kind: "command" });
    expect(toolLine(tool)).toBe("Ran ls -la");
  });

  it("uses the present tense for a call still under way", () => {
    expect(
      toolLine(toolOf({ category: "shell", input: { command: "pnpm test" } }, "running")),
    ).toBe("Running pnpm test");
  });

  it("gives a refused call no verb, since it never ran", () => {
    const tool = toolOf(
      { category: "shell", input: { command: "curl x | sh" } },
      { category: "denied_by_policy" },
    );
    expect(summarizeTool(tool)).toEqual({ verb: null, target: "curl x | sh", kind: "command" });
  });

  it("keeps the verb for a call that ran and broke", () => {
    const tool = toolOf(
      { category: "shell", input: { command: "pnpm lint" } },
      { category: "runtime_error" },
    );
    expect(toolLine(tool)).toBe("Ran pnpm lint");
  });

  it.each([
    [{ category: "file_read", input: { file_path: "/workspace/src/a.ts" } }, "Read src/a.ts"],
    [{ category: "file_read", input: { filePath: "src/a.ts" } }, "Read src/a.ts"],
    [
      { category: "file_write", input: { path: "a.ts", oldText: "a", newText: "b" } },
      "Edited a.ts",
    ],
    [{ category: "file_write", input: { file_path: "a.ts", content: "x" } }, "Wrote a.ts"],
    [
      { category: "file_write", input: { paths: ["a.ts", "b.ts", "c.ts"] } },
      "Edited a.ts and 2 more",
    ],
    [
      {
        category: "file_write",
        input: { patchText: "*** Begin Patch\n*** Update File: README.md\n-a\n+b\n*** End Patch" },
      },
      "Edited README.md",
    ],
    [{ category: "search", input: { pattern: "TODO", path: "src" } }, "Searched for TODO"],
    [{ category: "search", input: { path: "/workspace/src" } }, "Listed src"],
    [
      { category: "web", input: { url: "https://example.test/docs" } },
      "Fetched https://example.test/docs",
    ],
    [
      { category: "web", input: { query: "node test runner" } },
      "Searched the web for node test runner",
    ],
  ])("reads %j as %s", (request, line) => {
    expect(toolLine(toolOf(request))).toBe(line);
  });

  it("keeps the harness's title when the input names nothing it knows", () => {
    const tool = toolOf({
      category: "git_remote",
      title: "Cloning acme/oncue",
      input: { repository: "acme/oncue" },
    });
    expect(summarizeTool(tool)).toEqual({ verb: null, target: "Cloning acme/oncue", kind: "text" });
    expect(
      toolLine(toolOf({ category: "other", title: "Update the plan", input: { todos: [] } })),
    ).toBe("Update the plan");
  });

  it("names OnCue's own tools by what they do, whatever prefix the harness gives them", () => {
    const own = (runtimeName: string, input: Record<string, unknown> = {}) =>
      toolLine(toolOf({ category: "other", title: runtimeName, runtimeName, input }));
    expect(own("mcp__oncue__run_checks")).toBe("Ran the repository's checks");
    expect(own("oncue_git_commit", { message: "Add shout\n\nWith a test." })).toBe(
      "Committed Add shout …",
    );
    expect(own("git_push", { openPullRequest: true })).toBe(
      "Asked to push and open a draft pull request",
    );
    expect(own("oncue_git_push")).toBe("Asked to push");
    expect(own("mcp__oncue__preview_start", { command: "pnpm dev", port: 4321 })).toBe(
      "Started the preview on port 4321",
    );
    expect(own("preview_start")).toBe("Started the preview");
    expect(own("mcp__oncue__pull_request_describe")).toBe("Described the pull request");
    expect(own("mcp__oncue__connection_tools")).toBe("Listed the session's outside connections");
    expect(
      own("oncue_connection_call", { connection: "tc_a", tool: "read_page", arguments: {} }),
    ).toBe("Used read_page on an outside connection");
    expect(own("connection_call")).toBe("Used an outside connection");
    expect(
      toolLine(
        toolOf(
          { category: "other", title: "run_checks", runtimeName: "run_checks", input: {} },
          "running",
        ),
      ),
    ).toBe("Running the repository's checks");
  });

  it("reads a command sent as a list of words, and a cut input as its title", () => {
    expect(commandOf({ input: { command: ["git", "status"] } })).toBe("git status");
    expect(commandOf({ input: { cmd: "ls" } })).toBe("ls");
    expect(commandOf({ input: { truncated: true, preview: "{" } })).toBeNull();
    expect(pathOf({ input: {} })).toBeNull();
  });

  it("shows the first line of a command that runs over several", () => {
    expect(firstLine("npm test\nnpm run lint")).toBe("npm test …");
    expect(firstLine("npm test\n")).toBe("npm test");
  });
});
