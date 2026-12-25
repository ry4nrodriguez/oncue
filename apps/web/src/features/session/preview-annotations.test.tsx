import type { PreviewTicketResult } from "@oncue/client";
import { annotation } from "@oncue/client/testing";
import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { requestPreviewTicket } from "@/lib/api/preview";
import { ANNOTATE_MARK } from "./annotations/frame-messages";
import { type AnnotationsApi, useAnnotations } from "./annotations/use-annotations";
import { PreviewPane } from "./PreviewPane";

afterEach(cleanup);

const ORIGIN = "http://127.0.0.1:51300";

type Step = Parameters<typeof makeCommittedEvent>;

function runningApp() {
  const steps: Step[] = [
    ["sandbox.provisioning", { sandboxGeneration: 1 }],
    ["sandbox.attached", { sandboxGeneration: 1 }],
    [
      "runtime.connected",
      { sandboxGeneration: 1, payload: { capabilities: ["model_switch", "terminal", "preview"] } },
    ],
    ["runtime.ready", { sandboxGeneration: 1 }],
    [
      "environment.preview",
      {
        sandboxGeneration: 1,
        payload: { relay: "available", declared: true, port: 5173, source: "start" },
      },
    ],
    [
      "environment.app",
      {
        payload: {
          appRunId: "app_1",
          state: "ready",
          port: 5173,
          durationMs: null,
          exitCode: null,
          reason: null,
          outputTail: null,
        },
      },
    ],
  ];
  return foldEvents(
    steps.map(([type, overrides], index) =>
      makeCommittedEvent(type, overrides, { sessionSequence: index + 1 }),
    ),
  );
}

const request = vi.fn(
  async (): Promise<PreviewTicketResult> => ({
    kind: "issued",
    url: `${ORIGIN}/__oncue/enter?ticket=t1`,
    generation: 1,
  }),
) as unknown as typeof requestPreviewTicket;

/** The pane with the session screen's annotations, which the test reads back. */
function Harness({ onSend, seen }: { onSend: () => void; seen: { api: AnnotationsApi | null } }) {
  const api = useAnnotations();
  seen.api = api;
  return (
    <PreviewPane
      view={runningApp()}
      sessionId="sess_1"
      requestTicket={request}
      annotations={{ api, onSend }}
    />
  );
}

async function mount() {
  const seen: { api: AnnotationsApi | null } = { api: null };
  const onSend = vi.fn();
  render(<Harness onSend={onSend} seen={seen} />);
  const frame = (await screen.findByTestId("preview-frame")) as HTMLIFrameElement;
  const win = frame.contentWindow as Window;
  const posted: Array<[Record<string, unknown>, string]> = [];
  vi.spyOn(win, "postMessage").mockImplementation((data: unknown, target?: unknown) => {
    posted.push([data as Record<string, unknown>, target as string]);
  });
  const fromFrame = (
    data: Record<string, unknown>,
    options: { source?: Window | null; origin?: string } = {},
  ) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { mark: ANNOTATE_MARK, ...data },
          origin: options.origin ?? ORIGIN,
          source: options.source === undefined ? win : options.source,
        }),
      );
    });
  const api = () => seen.api as AnnotationsApi;
  return { frame, win, posted, fromFrame, api, onSend };
}

describe("annotating the preview", () => {
  it("has no Annotate button without annotations", async () => {
    render(<PreviewPane view={runningApp()} sessionId="sess_1" requestTicket={request} />);
    await screen.findByTestId("preview-frame");
    expect(screen.queryByTestId("preview-annotate")).toBeNull();
  });

  it("turns annotation mode on and off from a pressed toolbar button", async () => {
    const { api } = await mount();
    const button = screen.getByRole("button", { name: "Annotate" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    expect(api().mode).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(api().mode).toBe(false);
  });

  it("talks to the picker once it is ready, on the preview's origin only", async () => {
    const { posted, fromFrame } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
    expect(posted).toEqual([]);
    fromFrame({ type: "ready" });
    expect(posted).toEqual([
      [{ mark: ANNOTATE_MARK, type: "mode", on: true, theme: "dark" }, ORIGIN],
      [{ mark: ANNOTATE_MARK, type: "sync", annotations: [] }, ORIGIN],
    ]);
    // A page in the frame that loads again is told again.
    posted.length = 0;
    fromFrame({ type: "ready" });
    expect(posted.map(([data]) => data.type)).toEqual(["mode", "sync"]);
  });

  it("tells the picker OnCue's theme, and again when it changes", async () => {
    document.documentElement.dataset.theme = "light";
    try {
      const { posted, fromFrame } = await mount();
      fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
      fromFrame({ type: "ready" });
      expect(posted[0]?.[0]).toMatchObject({ type: "mode", on: true, theme: "light" });
      posted.length = 0;
      document.documentElement.dataset.theme = "dark";
      await waitFor(() =>
        expect(posted.map(([data]) => data)).toContainEqual({
          mark: ANNOTATE_MARK,
          type: "mode",
          on: true,
          theme: "dark",
        }),
      );
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });

  it("ignores another window, another origin, and malformed messages", async () => {
    const { posted, fromFrame, api } = await mount();
    fromFrame({ type: "ready" }, { origin: "https://evil.modal.host" });
    fromFrame({ type: "ready" }, { source: window });
    fromFrame({ type: "ready" }, { source: null });
    fromFrame({ type: "add", annotation: { ...annotation(), note: "" } });
    fromFrame({ type: "add", annotation: annotation() }, { origin: "https://evil.modal.host" });
    expect(posted).toEqual([]);
    expect(api().list).toEqual([]);
  });

  it("keeps what the picker adds, edits and removes, and shows the bar while annotating", async () => {
    const { posted, fromFrame, api, onSend } = await mount();
    fromFrame({ type: "ready" });
    fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
    expect(screen.queryByTestId("annotation-bar")).toBeNull();
    fromFrame({ type: "add", annotation: annotation() });
    fromFrame({ type: "add", annotation: annotation({ id: "a2", note: "second" }) });
    expect(api().list.map((one) => one.id)).toEqual(["a1", "a2"]);
    expect(screen.getByTestId("annotation-bar-count").textContent).toBe("Annotating · 2");
    // The list goes back to the picker, numbered. An effect posts it, so it is
    // waited for rather than read in the same tick as the list.
    await waitFor(() => {
      const sync = posted.filter(([data]) => data.type === "sync").at(-1)?.[0];
      const numbered = (sync?.annotations ?? []) as Array<{ number: number }>;
      expect(numbered.map((one) => one.number)).toEqual([1, 2]);
    });
    fromFrame({ type: "update", id: "a2", note: "edited" });
    expect(api().list[1]?.note).toBe("edited");
    fromFrame({ type: "remove", id: "a1" });
    expect(screen.getByTestId("annotation-bar-count").textContent).toBe("Annotating · 1");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    // Leaving keeps the annotations.
    fireEvent.click(screen.getByRole("button", { name: "Leave annotation mode" }));
    expect(api().mode).toBe(false);
    expect(api().list).toHaveLength(1);
    expect(screen.queryByTestId("annotation-bar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove all annotations" }));
    expect(api().list).toEqual([]);
    expect(posted.at(-1)?.[0]).toEqual({ mark: ANNOTATE_MARK, type: "sync", annotations: [] });
  });

  it("asks the picker to open a pin for editing, once", async () => {
    const { posted, fromFrame, api } = await mount();
    fromFrame({ type: "add", annotation: annotation() });
    act(() => api().requestEdit("a1"));
    expect(posted).toEqual([]);
    fromFrame({ type: "ready" });
    expect(posted.map(([data]) => data.type)).toEqual(["mode", "sync", "edit"]);
    expect(posted.at(-1)?.[0]).toEqual({ mark: ANNOTATE_MARK, type: "edit", id: "a1" });
    posted.length = 0;
    fromFrame({ type: "ready" });
    expect(posted.map(([data]) => data.type)).toEqual(["mode", "sync"]);
  });

  it("says when a loaded page never answers", async () => {
    const { frame, fromFrame } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
    expect(screen.queryByTestId("preview-annotate-unavailable")).toBeNull();
    fireEvent.load(frame);
    await waitFor(() => expect(screen.getByTestId("preview-annotate-unavailable")).not.toBeNull());
    fromFrame({ type: "ready" });
    expect(screen.queryByTestId("preview-annotate-unavailable")).toBeNull();
  });
});
