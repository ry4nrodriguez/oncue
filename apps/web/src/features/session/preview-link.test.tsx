import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { previewLinkOf } from "./preview-link";
import { Timeline } from "./Timeline";

afterEach(cleanup);

type Step = Parameters<typeof makeCommittedEvent>;

/** A sandbox whose bridge offers a preview and whose project declares an app, then `extra`. */
function viewOf(extra: ReadonlyArray<Step> = []) {
  const base: Step[] = [
    ["sandbox.provisioning", {}],
    ["sandbox.attached", {}],
    ["runtime.connected", { payload: { capabilities: ["model_switch", "terminal", "preview"] } }],
    ["runtime.ready", {}],
    [
      "environment.preview",
      { payload: { relay: "available", declared: true, port: 5173, source: "start" } },
    ],
  ];
  return foldEvents(
    [...base, ...extra].map(([type, overrides], index) =>
      makeCommittedEvent(type, overrides, { sessionSequence: index + 1 }),
    ),
  );
}

/** A run queued and started; `run_1` is the default run of every run-scoped event. */
const runOf = (runId = "run_1", messageId = "msg_user_1"): Step[] => [
  [
    "run.queued",
    {
      runId: runId as never,
      payload: {
        commandId: `cmd_${runId}` as never,
        instruction: { messageId: messageId as never, text: "Start the app.", attachments: [] },
      },
    },
  ],
  ["run.started", { runId: runId as never }],
];

/** A tool call the agent made in `runId`, under the harness's name for it. */
const toolCall = (runtimeName: string, runId = "run_1", toolCallId = "tool_preview"): Step[] => [
  [
    "tool.requested",
    {
      runId: runId as never,
      payload: {
        toolCallId: toolCallId as never,
        category: "other",
        title: runtimeName,
        runtimeName,
        input: {},
      },
    },
  ],
  ["tool.started", { runId: runId as never, payload: { toolCallId: toolCallId as never } }],
  ["tool.completed", { runId: runId as never, payload: { toolCallId: toolCallId as never } }],
];

const app = (state: "starting" | "ready" | "failed" | "exited" | "stopped"): Step => [
  "environment.app",
  {
    payload: {
      appRunId: "app_1",
      state,
      port: 5173,
      durationMs: null,
      exitCode: null,
      reason: null,
      outputTail: null,
    },
  },
];

describe("previewLinkOf", () => {
  it("is null with no run", () => {
    expect(previewLinkOf(foldEvents([]))).toBeNull();
    expect(previewLinkOf(viewOf([app("ready")]))).toBeNull();
  });

  it("is null when the newest run made no preview tool call, though the app is ready", () => {
    const view = viewOf([...runOf(), ...toolCall("bash"), app("ready")]);
    expect(view.tools.size).toBe(1);
    expect(previewLinkOf(view)).toBeNull();
  });

  it("is starting, then ready, as the app comes up", () => {
    const called = [...runOf(), ...toolCall("preview_start")];
    expect(previewLinkOf(viewOf(called))).toBeNull();
    expect(previewLinkOf(viewOf([...called, app("starting")]))).toEqual({ state: "starting" });
    expect(previewLinkOf(viewOf([...called, app("starting"), app("ready")]))).toEqual({
      state: "ready",
    });
  });

  it.each(["failed", "exited", "stopped"] as const)("is null when the app %s", (state) => {
    const view = viewOf([...runOf(), ...toolCall("preview_start"), app("starting"), app(state)]);
    expect(previewLinkOf(view)).toBeNull();
  });

  it.each(["preview_start", "oncue_preview_start", "mcp__oncue__preview_start"])(
    "matches the harness name %s",
    (name) => {
      const view = viewOf([...runOf(), ...toolCall(name), app("ready")]);
      expect(previewLinkOf(view)).toEqual({ state: "ready" });
    },
  );

  it.each(["preview_started", "my_preview_start_x", "previewstart", "xpreview_start"])(
    "does not match the near miss %s",
    (name) => {
      const view = viewOf([...runOf(), ...toolCall(name), app("ready")]);
      expect(previewLinkOf(view)).toBeNull();
    },
  );

  it("is dropped by a later run that does not call the tool", () => {
    const first = [...runOf(), ...toolCall("preview_start"), app("ready")];
    expect(previewLinkOf(viewOf(first))).toEqual({ state: "ready" });
    const later = viewOf([...first, ["run.completed", {}], ...runOf("run_2", "msg_user_2")]);
    expect(later.run?.runId).toBe("run_2");
    expect(previewLinkOf(later)).toBeNull();
    // The same later run calling it again brings the line back.
    const again = viewOf([
      ...first,
      ["run.completed", {}],
      ...runOf("run_2", "msg_user_2"),
      ...toolCall("preview_start", "run_2", "tool_preview_2"),
    ]);
    expect(previewLinkOf(again)).toEqual({ state: "ready" });
  });
});

describe("Timeline's preview line", () => {
  beforeAll(() => {
    // `Timeline` composes use-stick-to-bottom, which needs ResizeObserver.
    if (!("ResizeObserver" in globalThis)) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
  });

  const ready = () => viewOf([...runOf(), ...toolCall("preview_start"), app("ready")]);

  it("says the app is running and opens the Preview tab once per click", () => {
    const onOpenPreview = vi.fn();
    render(<Timeline view={ready()} sessionId="sess_1" onOpenPreview={onOpenPreview} />);
    const line = screen.getByTestId("preview-link");
    expect(line.getAttribute("data-state")).toBe("ready");
    expect(line.textContent).toContain("The app is running in the Preview tab.");
    const open = screen.getByTestId("preview-link-open");
    expect(open.textContent).toBe("Open preview");
    fireEvent.click(open);
    expect(onOpenPreview).toHaveBeenCalledTimes(1);
  });

  it("says the app is starting while it comes up", () => {
    const view = viewOf([...runOf(), ...toolCall("preview_start"), app("starting")]);
    render(<Timeline view={view} sessionId="sess_1" onOpenPreview={() => {}} />);
    const line = screen.getByTestId("preview-link");
    expect(line.getAttribute("data-state")).toBe("starting");
    expect(line.textContent).toContain("The app is starting in the Preview tab.");
  });

  it("draws nothing without the prop, or without a link", () => {
    render(<Timeline view={ready()} sessionId="sess_1" />);
    expect(screen.queryByTestId("preview-link")).toBeNull();
    cleanup();
    render(
      <Timeline
        view={viewOf([...runOf(), ...toolCall("bash"), app("ready")])}
        sessionId="sess_1"
        onOpenPreview={() => {}}
      />,
    );
    expect(screen.queryByTestId("preview-link")).toBeNull();
  });
});
