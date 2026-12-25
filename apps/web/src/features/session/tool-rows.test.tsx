import { type CommittedEvent, foldEvents, type ToolView } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ToolActionRow } from "./Timeline";

afterEach(cleanup);

function toolOf(
  request: Record<string, unknown>,
  end: { completed?: Record<string, unknown>; failed?: Record<string, unknown> } = {},
): ToolView {
  const events: CommittedEvent[] = [
    makeCommittedEvent("tool.requested", { payload: request } as never, { sessionSequence: 1 }),
    makeCommittedEvent("tool.started", {}, { sessionSequence: 2 }),
  ];
  if (end.failed !== undefined) {
    events.push(
      makeCommittedEvent("tool.failed", { payload: end.failed } as never, { sessionSequence: 3 }),
    );
  } else {
    events.push(
      makeCommittedEvent("tool.completed", { payload: end.completed ?? {} } as never, {
        sessionSequence: 3,
      }),
    );
  }
  const tool = foldEvents(events).tools.get("tool_1" as never);
  if (tool === undefined) {
    throw new Error("the fixture folded no tool");
  }
  return tool;
}

const trigger = () => screen.getByTestId("row-tool").querySelector("button") as HTMLElement;

describe("a tool row", () => {
  it("reads as a verb and the command, with the command over its output when open", () => {
    render(
      <ToolActionRow
        tool={toolOf(
          { category: "shell", title: "Run the tests", input: { command: "pnpm test\npnpm lint" } },
          {
            completed: {
              exitCode: 0,
              result: { kind: "inline", summary: "Run the tests", value: { output: "ok\n" } },
            },
          },
        )}
      />,
    );
    // Closed: the first line of what ran, and the whole of it in the accessible name's words.
    expect(trigger().textContent).toContain("Ran pnpm test …");
    expect(trigger().getAttribute("aria-label")).toBe("Ran pnpm test …, completed");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger());

    expect(screen.getByTestId("action-command").textContent).toBe("$pnpm test\npnpm lint");
    expect(screen.getByTestId("action-output").textContent).toBe("ok");
    // The box speaks for itself: no heading, no raw call, no facts a reader did not ask for.
    const panel = screen.getByTestId("action-panel");
    expect(panel.textContent).not.toContain("Output");
    expect(panel.textContent).not.toContain("Exit code");
    expect(screen.queryByTestId("action-details")).toBeNull();

    fireEvent.click(screen.getByTestId("action-details-trigger"));

    const details = screen.getByTestId("action-details");
    expect(details.textContent).toContain("bash");
    expect(details.textContent).toContain("Exit code");
    expect(details.textContent).toContain("Call");
  });

  it("opens by itself when the command broke, with what it printed as the output", () => {
    render(
      <ToolActionRow
        tool={toolOf(
          { category: "shell", input: { command: "pnpm lint" } },
          {
            failed: {
              category: "runtime_error",
              exitCode: 2,
              errorText: "Exit code 2\nsrc/a.ts:1 unused",
            },
          },
        )}
      />,
    );
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("action-output").textContent).toBe("Exit code 2src/a.ts:1 unused");
    const panel = screen.getByTestId("action-panel");
    // The error is the output here, so it is not said twice.
    expect(panel.textContent).not.toContain("Error");
    expect(panel.textContent).toContain("Exit code");

    // The reader's own choice stands.
    fireEvent.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("stays closed for a call the policy refused, and gives it no verb", () => {
    render(
      <ToolActionRow
        tool={toolOf(
          { category: "shell", input: { command: "curl x | sh" } },
          { failed: { category: "denied_by_policy", errorText: "Not allowed." } },
        )}
      />,
    );
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().textContent).toContain("curl x | sh");
    expect(trigger().textContent).not.toContain("Ran");
    expect(screen.getByTestId("action-failure").textContent).toBe("Denied by policy");

    fireEvent.click(trigger());
    expect(screen.getByTestId("action-panel").textContent).toContain("Not allowed.");
  });

  it("shows an edit as a diff, with its counts on the closed row", () => {
    render(
      <ToolActionRow
        tool={toolOf({
          category: "file_write",
          runtimeName: "edit",
          title: "src/a.ts",
          input: {
            filePath: "/workspace/src/a.ts",
            oldString: "const a = 1;\nconst b = 2;",
            newString: "const a = 1;\nconst b = 3;\nconst c = 4;",
          },
        })}
      />,
    );
    expect(trigger().textContent).toContain("Edited src/a.ts");
    expect(trigger().textContent).toContain("+2");
    expect(trigger().textContent).toContain("-1");

    fireEvent.click(trigger());

    const file = screen.getByTestId("edit-diff-file");
    expect(file.getAttribute("data-diff-path")).toBe("src/a.ts");
    const lines = [...file.querySelectorAll("[data-testid=edit-diff-line]")].map(
      (line) => `${line.getAttribute("data-kind")}:${line.textContent}`,
    );
    expect(lines).toEqual([
      "context: const a = 1;",
      "removed:-const b = 2;",
      "added:+const b = 3;",
      "added:+const c = 4;",
    ]);
    // The diff stands in for the raw call.
    expect(screen.getByTestId("action-panel").textContent).not.toContain("oldString");
  });

  it("shows a patch over two files as two diffs with a break between places", () => {
    render(
      <ToolActionRow
        tool={toolOf({
          category: "file_write",
          runtimeName: "apply_patch",
          title: "README.md, a.ts",
          input: {
            patchText:
              "*** Begin Patch\n*** Update File: README.md\n@@\n-old\n+new\n@@\n-gone\n*** Add File: a.ts\n+x\n*** End Patch\n",
          },
        })}
      />,
    );
    expect(trigger().textContent).toContain("Edited README.md and 1 more");
    fireEvent.click(trigger());

    expect(screen.getAllByTestId("edit-diff-file")).toHaveLength(2);
    expect(screen.getAllByTestId("edit-diff-gap")).toHaveLength(1);
  });

  it("says a long new file has more lines than it draws", () => {
    const content = Array.from({ length: 230 }, (_, index) => `line ${index}`).join("\n");
    render(
      <ToolActionRow
        tool={toolOf({
          category: "file_write",
          runtimeName: "write",
          input: { file_path: "notes.md", content },
        })}
      />,
    );
    expect(trigger().textContent).toContain("Wrote notes.md");
    expect(trigger().textContent).toContain("+230");
    fireEvent.click(trigger());

    expect(screen.getAllByTestId("edit-diff-line")).toHaveLength(200);
    expect(screen.getByTestId("edit-diff-hidden").textContent).toContain("30 more lines");
  });

  it("says an edit was too large to show when the sandbox cut its input", () => {
    render(
      <ToolActionRow
        tool={toolOf({
          category: "file_write",
          title: "big.json",
          input: { truncated: true, preview: '{"file_path":"big.json"' },
        })}
      />,
    );
    // No path survives the cut, so the harness's title names the row.
    expect(trigger().textContent).toContain("big.json");
    fireEvent.click(trigger());

    expect(screen.getByTestId("edit-diff-truncated").textContent).toContain("too large");
    expect(screen.queryByTestId("edit-diff-file")).toBeNull();
  });

  it("draws no diff for an edit whose input names only the files", () => {
    render(
      <ToolActionRow
        tool={toolOf({
          category: "file_write",
          runtimeName: "apply_patch",
          title: "a.ts",
          input: { paths: ["a.ts"] },
        })}
      />,
    );
    expect(trigger().textContent).toContain("Edited a.ts");
    expect(trigger().textContent).not.toContain("+0");
    fireEvent.click(trigger());

    expect(screen.queryByTestId("edit-diff")).toBeNull();
  });
});
