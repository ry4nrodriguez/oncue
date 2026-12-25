import type { PreviewState, PreviewTicketResult } from "@oncue/client";
import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { requestPreviewTicket } from "@/lib/api/preview";
import { PREVIEW_FRAME_SANDBOX, PreviewOpenPage, PreviewPane } from "./PreviewPane";

afterEach(cleanup);

type Step = Parameters<typeof makeCommittedEvent>;

/** A session's events up to a point: a sandbox, its runtime, and what the bridge said about the preview. */
function viewOf(
  extra: ReadonlyArray<Step> = [],
  options: { capabilities?: string[]; generation?: number } = {},
) {
  const generation = options.generation ?? 1;
  const base: Step[] = [
    ["sandbox.provisioning", { sandboxGeneration: generation }],
    ["sandbox.attached", { sandboxGeneration: generation }],
    [
      "runtime.connected",
      {
        sandboxGeneration: generation,
        payload: {
          capabilities: options.capabilities ?? ["model_switch", "terminal", "preview"],
        },
      },
    ],
    ["runtime.ready", { sandboxGeneration: generation }],
  ];
  return foldEvents(
    [...base, ...extra].map(([type, overrides], index) =>
      makeCommittedEvent(type, overrides, { sessionSequence: index + 1 }),
    ),
  );
}

const declared = (port: number | null = 5173, generation = 1): Step => [
  "environment.preview",
  {
    sandboxGeneration: generation,
    payload: {
      relay: "available",
      declared: port !== null,
      port,
      source: port === null ? null : "start",
    },
  },
];

const app = (
  state: "starting" | "ready" | "failed" | "exited" | "stopped",
  fields: Record<string, unknown> = {},
): Step => [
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
      ...fields,
    },
  },
];

function ticketing(result: PreviewTicketResult = issued()) {
  const calls: Array<[string, string, string]> = [];
  const request = vi.fn(async (sessionId: string, mode: string, path: string) => {
    calls.push([sessionId, mode, path]);
    return result;
  }) as unknown as typeof requestPreviewTicket;
  return { request, calls };
}

function issued(n = 1): PreviewTicketResult {
  return {
    kind: "issued",
    url: `http://127.0.0.1:51300/__oncue/enter?ticket=t${n}`,
    generation: 1,
  };
}

describe("PreviewPane", () => {
  it("starts a declared app once per generation when it opens", () => {
    const onStartApp = vi.fn();
    const { rerender } = render(
      <PreviewPane view={viewOf([declared()])} sessionId="sess_1" onStartApp={onStartApp} />,
    );
    expect(onStartApp).toHaveBeenCalledTimes(1);
    rerender(
      <PreviewPane view={viewOf([declared()])} sessionId="sess_1" onStartApp={onStartApp} />,
    );
    expect(onStartApp).toHaveBeenCalledTimes(1);
    rerender(
      <PreviewPane
        view={viewOf([declared(5173, 2)], { generation: 2 })}
        sessionId="sess_1"
        onStartApp={onStartApp}
      />,
    );
    expect(onStartApp).toHaveBeenCalledTimes(2);
  });

  it("frames the running app on a fresh ticket, sandboxed, with no referrer and no device", async () => {
    const { request, calls } = ticketing();
    render(
      <PreviewPane
        view={viewOf([declared(), app("ready")])}
        sessionId="sess_1"
        requestTicket={request}
      />,
    );
    const frame = (await screen.findByTestId("preview-frame")) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe("http://127.0.0.1:51300/__oncue/enter?ticket=t1");
    expect(frame.getAttribute("sandbox")).toBe(PREVIEW_FRAME_SANDBOX);
    expect(PREVIEW_FRAME_SANDBOX).not.toContain("top-navigation");
    expect(PREVIEW_FRAME_SANDBOX).not.toContain("escape-sandbox");
    expect(PREVIEW_FRAME_SANDBOX).not.toContain("modals");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("allow")).toBe("");
    expect(calls).toEqual([["sess_1", "frame", "/"]]);
    expect(screen.getByTestId("preview-host").textContent).toBe("127.0.0.1:51300");
    // The host may be cut short to keep the buttons in view; its tooltip has all of it.
    const host = screen.getByTestId("preview-host");
    expect(host.getAttribute("title")).toBe("127.0.0.1:51300");
    expect(host.className).toContain("truncate");
    expect(host.className).not.toContain("shrink-0");
    for (const id of ["preview-reload", "preview-open-tab", "preview-fill"]) {
      expect(screen.getByTestId(id).className, id).toContain("shrink-0");
    }
    // The frame carries no caption about what it can see.
    expect(screen.queryByText(/It cannot see OnCue/)).toBeNull();
    expect(document.body.textContent).not.toContain("running in the sandbox");
  });

  it("fills the window and comes back without loading the app again", async () => {
    const { request, calls } = ticketing();
    render(
      <PreviewPane
        view={viewOf([declared(), app("ready")])}
        sessionId="sess_1"
        requestTicket={request}
      />,
    );
    const frame = await screen.findByTestId("preview-frame");
    const pane = screen.getByTestId("preview-app");
    const button = screen.getByTestId("preview-fill");
    expect(pane.dataset.filled).toBe("false");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    expect(pane.dataset.filled).toBe("true");
    expect(pane.className).toContain("fixed inset-0");
    expect(button.getAttribute("aria-label")).toBe("Leave full screen");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pane.dataset.filled).toBe("false");
    expect(pane.className).not.toContain("fixed");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(pane.dataset.filled).toBe("false");
    // The same frame element throughout, on the one ticket.
    expect(screen.getByTestId("preview-frame")).toBe(frame);
    expect(calls).toHaveLength(1);
  });

  it("reloads on a new ticket at the path typed, and opens a tab through OnCue's own page", async () => {
    const { request, calls } = ticketing();
    render(
      <PreviewPane
        view={viewOf([declared(), app("ready")])}
        sessionId="sess_1"
        requestTicket={request}
      />,
    );
    await screen.findByTestId("preview-frame");
    fireEvent.change(screen.getByTestId("preview-path"), { target: { value: "about us" } });
    fireEvent.click(screen.getByTestId("preview-reload"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual(["sess_1", "frame", "/about%20us"]);
    const link = screen.getByTestId("preview-open-tab");
    expect(link.getAttribute("href")).toBe("/sessions/sess_1/preview/open?path=%2Fabout%2520us");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it.each([
    [{ kind: "denied" } as const, "signed out"],
    [{ kind: "unreachable" } as const, "couldn't reach"],
    [{ kind: "refused", reason: "rate_limited" } as const, "Too many"],
    [{ kind: "refused", reason: "bridge_unavailable" } as const, "didn't answer"],
    [{ kind: "refused", reason: "preview_unsupported" } as const, "no preview"],
    [{ kind: "refused", reason: "no_sandbox" } as const, "isn't running"],
  ])("says why it could not load: %o", async (result, words) => {
    const { request } = ticketing(result);
    render(
      <PreviewPane
        view={viewOf([declared(), app("ready")])}
        sessionId="sess_1"
        requestTicket={request}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain(words);
    expect(screen.queryByTestId("preview-frame")).toBeNull();
  });

  it("stops the app from the toolbar, and offers the buttons each state needs", async () => {
    const onStopApp = vi.fn();
    const onStartApp = vi.fn();
    const { request } = ticketing();
    const { rerender } = render(
      <PreviewPane
        view={viewOf([declared(), app("ready")])}
        sessionId="sess_1"
        onStopApp={onStopApp}
        requestTicket={request}
      />,
    );
    fireEvent.click(await screen.findByTestId("preview-stop-app"));
    expect(onStopApp).toHaveBeenCalledTimes(1);
    const cases: Array<[Step[], string]> = [
      [[declared(), app("starting")], "preview-stop"],
      [
        [declared(), app("failed", { reason: "exited_early", outputTail: "boom" })],
        "preview-retry",
      ],
      [[declared(), app("exited")], "preview-start-again"],
      [[declared(), app("stopped")], "preview-start"],
      [[declared(null)], "preview-check-again"],
    ];
    for (const [steps, button] of cases) {
      rerender(
        <PreviewPane
          view={viewOf(steps)}
          sessionId="sess_1"
          onStartApp={onStartApp}
          onStopApp={onStopApp}
          onAskAgent={() => {}}
        />,
      );
      fireEvent.click(screen.getByTestId(button));
    }
    expect(onStopApp).toHaveBeenCalledTimes(2);
    expect(onStartApp).toHaveBeenCalledTimes(4);
  });

  it("asks the agent through the composer only when it can", () => {
    const onAskAgent = vi.fn();
    const { rerender } = render(
      <PreviewPane view={viewOf([declared(null)])} sessionId="sess_1" onAskAgent={onAskAgent} />,
    );
    fireEvent.click(screen.getByTestId("preview-ask-agent"));
    rerender(
      <PreviewPane
        view={viewOf([declared(), app("failed")])}
        sessionId="sess_1"
        onAskAgent={onAskAgent}
      />,
    );
    fireEvent.click(screen.getByTestId("preview-ask-fix"));
    expect(onAskAgent).toHaveBeenCalledTimes(2);
    rerender(<PreviewPane view={viewOf([declared(null)])} sessionId="sess_1" />);
    expect(screen.queryByTestId("preview-ask-agent")).toBeNull();
    expect(screen.queryByTestId("preview-check-again")).toBeNull();
  });

  const quiet: Array<[Step[], { capabilities?: string[] }, string]> = [
    [[], { capabilities: ["terminal"] }, "preview-unavailable"],
    [[], {}, "preview-reading"],
    [[declared(), app("exited", { exitCode: 3 })], {}, "preview-app-exited"],
  ];
  it.each(quiet)("shows its words for a state with no actions (%#)", (steps, options, testId) => {
    render(<PreviewPane view={viewOf(steps, options)} sessionId="sess_1" />);
    expect(screen.getByTestId(testId)).toBeTruthy();
  });

  it("shows a running app with no session as a line, and the starting and stopped sandbox", () => {
    const { rerender } = render(
      <PreviewPane view={viewOf([declared(), app("ready")])} sessionId={null} />,
    );
    expect(screen.getByTestId("preview-read-only")).toBeTruthy();
    rerender(
      <PreviewPane
        view={foldEvents([makeCommittedEvent("sandbox.provisioning", {}, { sessionSequence: 1 })])}
        sessionId="sess_1"
      />,
    );
    expect(screen.getByTestId("preview-starting")).toBeTruthy();
    const stopped = viewOf([
      [
        "sandbox.stopped",
        {
          payload: {
            outcome: "stopped",
            reason: "idle",
            checkpointId: null,
            unsavedWorkWarning: null,
            diagnostics: [],
          },
        },
      ],
    ]);
    rerender(<PreviewPane view={stopped} sessionId="sess_1" />);
    expect(screen.getByTestId("preview-stopped").textContent).toContain("5 minutes");
    // A pane with no app to show draws its words in the middle.
    expect(screen.getByTestId("preview-stopped").dataset.paneEmpty).toBe("true");
    expect(screen.getByTestId("panel-preview").className).toContain("flex-1");
  });
});

describe("PreviewOpenPage", () => {
  it("asks for a tab ticket and replaces itself with the preview", async () => {
    const { request, calls } = ticketing();
    const navigate = vi.fn();
    render(
      <PreviewOpenPage sessionId="sess_1" path="/x" requestTicket={request} navigate={navigate} />,
    );
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith("http://127.0.0.1:51300/__oncue/enter?ticket=t1"),
    );
    expect(calls).toEqual([["sess_1", "tab", "/x"]]);
  });

  it("says why when it cannot", async () => {
    const { request } = ticketing({ kind: "refused", reason: "no_sandbox" });
    render(
      <PreviewOpenPage sessionId="sess_1" path="/" requestTicket={request} navigate={vi.fn()} />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("preview-open-page").textContent).toContain("isn't running"),
    );
  });
});

const _typed: PreviewState = { kind: "no_sandbox" };
void _typed;
