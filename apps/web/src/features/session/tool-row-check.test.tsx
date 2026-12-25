import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ToolActionRow } from "./Timeline";

afterEach(() => {
  cleanup();
});

function toolWith(check: Record<string, unknown> | null) {
  const view = foldEvents([
    makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
    makeCommittedEvent(
      "tool.requested",
      {
        payload: {
          toolCallId: "tc_1",
          category: "shell",
          title: "pnpm test",
          runtimeName: "bash",
          input: { command: "pnpm test" },
          inputComplete: true,
          approvalId: null,
        },
      } as never,
      { sessionSequence: 2 },
    ),
    makeCommittedEvent(
      "tool.completed",
      {
        payload: {
          toolCallId: "tc_1",
          durationMs: 1_500,
          exitCode: 1,
          result: { kind: "none", summary: "pnpm test" },
          ...(check === null ? {} : { check }),
        },
      } as never,
      { sessionSequence: 3 },
    ),
  ]);
  return view.tools.get("tc_1" as never);
}

// An older bridge marked a call as one of the repository's checks; the row reads as any other command.
describe("a tool row for a call whose event carries a check", () => {
  it("reads as an ordinary row, with no result or reporter of the agent's own", () => {
    const tool = toolWith({
      category: "test",
      matchedBy: "package_script",
      exit: "code",
      result: "failed",
      masked: true,
      droppedChars: 0,
    });
    expect(tool).not.toHaveProperty("check");
    render(<ToolActionRow tool={tool as NonNullable<typeof tool>} />);
    const row = screen.getByTestId("row-tool");
    const trigger = row.querySelector("button") as HTMLElement;
    expect(trigger.getAttribute("aria-label")).toBe("Ran pnpm test, completed");
    expect(trigger.textContent).toBe("Ran pnpm test1.5s");
    expect(screen.getByTestId("action-meta").textContent).toBe("1.5s");
    expect(row.textContent).not.toContain("test failed");
    expect(row.textContent).not.toContain("Run by the agent");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("action-details-trigger"));

    expect(screen.getByTestId("action-details").textContent).toContain("bash");
    expect(row.textContent).not.toContain("test failed");
    expect(row.textContent).not.toContain("Run by the agent");
    // The exit code is the harness's own fact about the call, shown as on any command.
    expect(screen.getByTestId("action-panel").textContent).toContain("Exit code");
  });

  it("reads the same for a call that carries none", () => {
    const tool = toolWith(null);
    render(<ToolActionRow tool={tool as NonNullable<typeof tool>} />);
    const row = screen.getByTestId("row-tool");
    expect((row.querySelector("button") as HTMLElement).textContent).toBe("Ran pnpm test1.5s");
    expect(row.textContent).not.toContain("test failed");
  });
});
