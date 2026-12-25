/**
 * The Preview tab (records 09 and 13): the session's app, running in its
 * sandbox, framed from the sandbox's own tunnel host. The frame's code is the
 * repository's and untrusted: it is sandboxed with no way to navigate this
 * tab, open an unsandboxed window, or use a device, and it is cross-site, so
 * it reaches nothing of OnCue's. Each load asks for a single-use ticket; the
 * relay in the sandbox, not this pane, decides who may see the app.
 */

import {
  failureSentence,
  type PreviewState,
  type PreviewTicketResult,
  previewPath,
  previewStateOf,
  shouldAutoStart,
  stoppedSentence,
} from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import {
  ExternalLink,
  Globe,
  Maximize2,
  Minimize2,
  MousePointerClick,
  RotateCw,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { ROW_ACTION } from "@/components/ui/button-classes";
import { TONE_TEXT_CLASS } from "@/features/status-tone";
import { requestPreviewTicket } from "@/lib/api/preview";
import { cn } from "@/lib/utils";
import { AnnotationBar } from "./annotations/AnnotationBar";
import {
  frameMessageOf,
  fromPreviewFrame,
  postToFrame,
  syncMessage,
} from "./annotations/frame-messages";
import type { AnnotationsApi } from "./annotations/use-annotations";
import { PANE_EMPTY_ACTION, PaneEmpty } from "./PaneEmpty";

/**
 * What the frame may do. `allow-same-origin` keeps the app's own origin, so
 * its cookies, storage, and the relay's cookie work; it is safe only because
 * the frame is cross-site with this page. Everything that could reach this
 * tab or a device is left out.
 */
export const PREVIEW_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups";

/** What the person can send the agent from here; it fills the composer and sends nothing. */
export const ADD_START_MESSAGE =
  "Add a `start` entry to `.oncue/project.yaml` (command, port, ready_path) so the app can run in the Preview tab. The app must listen on 127.0.0.1.";
export const FIX_START_MESSAGE =
  "The app in the Preview tab didn't start. Look at why and fix the `start` entry in `.oncue/project.yaml` or the app.";

export const START_EXAMPLE = `start:
  command: pnpm dev --host 127.0.0.1 --port 5173
  port: 5173
  ready_path: /`;

export type PreviewPaneProps = {
  readonly view: SessionView;
  readonly sessionId: string | null;
  /** Sends `app.start`; absent on a surface that cannot (an archived session). */
  readonly onStartApp?: (() => void) | undefined;
  readonly onStopApp?: (() => void) | undefined;
  /** Fills the composer with a message for the agent; sends nothing. */
  readonly onAskAgent?: ((text: string) => void) | undefined;
  /** For tests; the real request by default. */
  readonly requestTicket?: typeof requestPreviewTicket;
  /** Pointing at things in the running app; absent hides the Annotate button. */
  readonly annotations?: PreviewAnnotations | undefined;
};

/** OnCue's own theme as the root element carries it; dark when it says nothing. */
function appTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export type PreviewAnnotations = {
  readonly api: AnnotationsApi;
  /** Sends the composer's text, or a default message, with the annotations. */
  readonly onSend: () => void;
};

function ticketProblem(result: Exclude<PreviewTicketResult, { kind: "issued" }>): string {
  if (result.kind === "denied") {
    return "You're signed out. Sign in again to see the preview.";
  }
  if (result.kind === "unreachable") {
    return "OnCue couldn't reach the server. Try again.";
  }
  switch (result.reason) {
    case "rate_limited":
      return "Too many reloads in a minute. Wait a moment and try again.";
    case "bridge_unavailable":
      return "The sandbox didn't answer. Try again in a moment.";
    case "preview_unsupported":
      return "This sandbox has no preview.";
    case "no_sandbox":
    case "sandbox_starting":
      return "The sandbox isn't running.";
  }
}

function Message({
  title,
  children,
  actions,
  testId,
  wide = false,
}: {
  title: string;
  children?: React.ReactNode;
  /** The one thing to press from here, under the words. */
  actions?: React.ReactNode;
  testId: string;
  /** Room for an example or the app's output under the words. */
  wide?: boolean;
}) {
  return (
    <PaneEmpty
      icon={<Globe aria-hidden="true" />}
      title={title}
      actions={actions}
      testId={testId}
      wide={wide}
    >
      {children}
    </PaneEmpty>
  );
}

/** The panel's words and buttons for every state but a running app. */
function StateMessage({
  state,
  onStartApp,
  onStopApp,
  onAskAgent,
}: {
  state: Exclude<PreviewState, { kind: "app_ready" }>;
  onStartApp: (() => void) | undefined;
  onStopApp: (() => void) | undefined;
  onAskAgent: ((text: string) => void) | undefined;
}) {
  switch (state.kind) {
    case "no_sandbox":
      return (
        <Message title="No sandbox yet" testId="preview-no-sandbox">
          <p>The preview runs in the session's sandbox. Send a message to start one.</p>
        </Message>
      );
    case "starting":
      return <Message title="Starting the sandbox…" testId="preview-starting" />;
    case "stopped":
      return (
        <Message title="The sandbox has stopped" testId="preview-stopped">
          <p>{stoppedSentence(state.why)}</p>
        </Message>
      );
    case "unavailable":
      return (
        <Message title="No preview for this sandbox" testId="preview-unavailable">
          <p>
            This sandbox was started without a preview: previews are off on this deployment, or the
            sandbox predates them. The next sandbox may have one.
          </p>
        </Message>
      );
    case "reading":
      return <Message title="Reading the project…" testId="preview-reading" />;
    case "not_declared":
      return (
        <Message
          title="This repository doesn't say how to start its app"
          testId="preview-not-declared"
          wide
        >
          <p>Add a `start` entry to `.oncue/project.yaml`, for example:</p>
          <pre className="overflow-x-auto rounded-md border border-border-soft bg-surface p-2 text-left font-mono text-[12px] text-text">
            {START_EXAMPLE}
          </pre>
          <p>The app must listen on 127.0.0.1.</p>
          <div className="flex flex-wrap justify-center gap-2 pt-2">
            {onAskAgent === undefined ? null : (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={() => onAskAgent(ADD_START_MESSAGE)}
                data-testid="preview-ask-agent"
              >
                Ask the agent to add it
              </button>
            )}
            {onStartApp === undefined ? null : (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={onStartApp}
                data-testid="preview-check-again"
              >
                Check again
              </button>
            )}
          </div>
        </Message>
      );
    case "idle":
      return (
        <Message
          title={state.stopped ? "The app is stopped" : "Starting your app…"}
          testId="preview-idle"
          actions={
            state.stopped && onStartApp !== undefined ? (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={onStartApp}
                data-testid="preview-start"
              >
                Start app
              </button>
            ) : null
          }
        >
          {state.stopped ? <p>Start it again to see it here.</p> : null}
        </Message>
      );
    case "app_starting":
      return (
        <Message
          title={`Starting your app on port ${state.port}…`}
          testId="preview-app-starting"
          actions={
            onStopApp === undefined ? null : (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={onStopApp}
                data-testid="preview-stop"
              >
                Stop
              </button>
            )
          }
        />
      );
    case "app_failed":
      return (
        <Message title="Your app didn't start" testId="preview-app-failed" wide>
          <p>{failureSentence(state)}</p>
          {state.outputTail === null ? null : (
            // The app's own output, redacted by the bridge: shown verbatim, never as a label.
            <pre className="max-h-48 overflow-auto rounded-md border border-border-soft bg-surface p-2 text-left font-mono text-[12px] text-text">
              {state.outputTail}
            </pre>
          )}
          <div className="flex flex-wrap justify-center gap-2 pt-2">
            {onStartApp === undefined ? null : (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={onStartApp}
                data-testid="preview-retry"
              >
                Try again
              </button>
            )}
            {onAskAgent === undefined ? null : (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={() => onAskAgent(FIX_START_MESSAGE)}
                data-testid="preview-ask-fix"
              >
                Ask the agent to fix it
              </button>
            )}
          </div>
        </Message>
      );
    case "app_exited":
      return (
        <Message
          title={
            state.exitCode === null
              ? "Your app stopped"
              : `Your app stopped (exit code ${state.exitCode})`
          }
          testId="preview-app-exited"
          actions={
            onStartApp === undefined ? null : (
              <button
                type="button"
                className={PANE_EMPTY_ACTION}
                onClick={onStartApp}
                data-testid="preview-start-again"
              >
                Start again
              </button>
            )
          }
        />
      );
  }
}

/**
 * The conversation with the annotation picker inside the frame: what it
 * reports goes into the session's annotations, and the mode, the list and an
 * edit ask go back to it, again each time a page in the frame says it is
 * ready. Only this frame's window, on the origin its ticket named, is heard.
 */
function useFrameAnnotations(
  annotations: PreviewAnnotations | undefined,
  src: string | null,
  frameRef: React.RefObject<HTMLIFrameElement | null>,
): { readonly ready: boolean } {
  const [readySeq, setReadySeq] = useState(0);
  const origin = src === null ? null : new URL(src).origin;
  const api = annotations?.api;
  const add = api?.add;
  const update = api?.update;
  const remove = api?.remove;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new frame starts unready; `src` is what names it
  useEffect(() => {
    setReadySeq(0);
  }, [src]);

  useEffect(() => {
    if (origin === null || add === undefined || update === undefined || remove === undefined) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      if (!fromPreviewFrame(event, frameRef.current?.contentWindow ?? null, origin)) {
        return;
      }
      const message = frameMessageOf(event.data);
      switch (message?.type) {
        case "ready":
          setReadySeq((seq) => seq + 1);
          return;
        case "add":
          add(message.annotation);
          return;
        case "update":
          update(message.id, message.note);
          return;
        case "remove":
          remove(message.id);
          return;
        default:
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin, add, update, remove, frameRef]);

  // OnCue's light or dark, re-read when it changes so the picker's bubbles follow it.
  const [theme, setTheme] = useState(appTheme);
  useEffect(() => {
    const watch = new MutationObserver(() => setTheme(appTheme()));
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => watch.disconnect();
  }, []);

  const ready = readySeq > 0 && origin !== null && api !== undefined;
  const post = (message: Parameters<typeof postToFrame>[2]) =>
    postToFrame(frameRef.current?.contentWindow ?? null, origin ?? "", message);
  const mode = api?.mode ?? false;
  const list = api?.list;
  const edit = api?.edit ?? null;
  const editSent = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: sent again whenever a page in the frame is ready
  useEffect(() => {
    if (ready) {
      post({ type: "mode", on: mode, theme: appTheme() });
    }
  }, [ready, readySeq, mode, theme]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: sent again whenever a page in the frame is ready
  useEffect(() => {
    if (ready && list !== undefined) {
      post(syncMessage(list));
    }
  }, [ready, readySeq, list]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each ask is sent once, to a ready page
  useEffect(() => {
    if (ready && edit !== null && edit.seq > editSent.current) {
      editSent.current = edit.seq;
      post({ type: "edit", id: edit.id });
    }
  }, [ready, readySeq, edit]);

  return { ready };
}

/** The running app: a toolbar, and the frame on a fresh ticket for every load. */
function AppFrame({
  sessionId,
  generation,
  appKey,
  onStopApp,
  requestTicket,
  annotations,
}: {
  sessionId: string;
  generation: number;
  /** Changes when the app restarts, which loads the frame again. */
  appKey: string;
  onStopApp: (() => void) | undefined;
  requestTicket: typeof requestPreviewTicket;
  annotations: PreviewAnnotations | undefined;
}) {
  const [path, setPath] = useState("/");
  const [load, setLoad] = useState(0);
  const [frame, setFrame] = useState<{ readonly src: string; readonly host: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const pathRef = useRef(path);
  pathRef.current = path;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { ready } = useFrameAnnotations(annotations, frame?.src ?? null, frameRef);
  const api = annotations?.api;
  const annotating = api?.mode === true;
  const count = api?.list.length ?? 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new frame has not loaded yet
  useEffect(() => {
    setLoaded(false);
  }, [frame?.src]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new generation, app, or reload loads the frame again; the path is read when it does
  useEffect(() => {
    let current = true;
    setProblem(null);
    void requestTicket(sessionId, "frame", previewPath(pathRef.current)).then((result) => {
      if (!current) {
        return;
      }
      if (result.kind === "issued") {
        setFrame({ src: result.url, host: new URL(result.url).host });
      } else {
        setFrame(null);
        setProblem(ticketProblem(result));
      }
    });
    return () => {
      current = false;
    };
  }, [sessionId, generation, appKey, load, requestTicket]);

  function go(event: FormEvent) {
    event.preventDefault();
    setLoad((value) => value + 1);
  }

  // The preview over the whole window, for looking at a page at its real
  // width. The frame is the same element either way, so the app is not reloaded.
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    if (!filled) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setFilled(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filled]);

  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col", filled ? "fixed inset-0 z-50 bg-canvas" : "")}
      data-testid="preview-app"
      data-filled={filled}
    >
      {/* A container, so the toolbar can drop the Annotate label when the panel is narrow. */}
      <form
        className="@container flex items-center gap-1 border-border border-b px-2 py-1.5"
        onSubmit={go}
      >
        {/* The tunnel's host is long and says little, so it is the part that
            gives way: capped, cut with an ellipsis, and whole in its tooltip. */}
        <span
          className="min-w-0 max-w-32 shrink truncate text-[12px] text-faint"
          title={frame?.host ?? undefined}
          data-testid="preview-host"
        >
          {frame?.host ?? ""}
        </span>
        <input
          aria-label="Path in your app"
          value={path}
          onChange={(event) => setPath(event.target.value)}
          className="min-w-12 flex-1 rounded-md bg-transparent px-1 py-0.5 font-mono text-[12px] text-text outline-none focus-visible:outline-2 focus-visible:outline-accent"
          data-testid="preview-path"
        />
        <button
          type="submit"
          aria-label="Reload the preview"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-text"
          data-testid="preview-reload"
        >
          <RotateCw className="size-3.5" aria-hidden="true" />
        </button>
        <a
          href={`/sessions/${encodeURIComponent(sessionId)}/preview/open?path=${encodeURIComponent(previewPath(path))}`}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open the preview in a new tab"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-text"
          data-testid="preview-open-tab"
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
        {api === undefined ? null : (
          <button
            type="button"
            aria-label="Annotate"
            aria-pressed={annotating}
            title="Point at things in the app and describe the change"
            onClick={() => api.setMode(!annotating)}
            className={cn(
              "flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-[12px]",
              annotating ? "bg-accent/15 text-accent" : "text-faint hover:bg-hover hover:text-text",
            )}
            data-testid="preview-annotate"
          >
            <MousePointerClick className="size-3.5" aria-hidden="true" />
            <span className="@[24rem]:inline hidden">Annotate</span>
          </button>
        )}
        <button
          type="button"
          aria-label={filled ? "Leave full screen" : "Fill the screen with the preview"}
          title={filled ? "Leave full screen (Esc)" : "Fill the screen"}
          aria-pressed={filled}
          onClick={() => setFilled((value) => !value)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-text"
          data-testid="preview-fill"
        >
          {filled ? (
            <Minimize2 className="size-3.5" aria-hidden="true" />
          ) : (
            <Maximize2 className="size-3.5" aria-hidden="true" />
          )}
        </button>
        {onStopApp === undefined ? null : (
          <button
            type="button"
            className={cn(ROW_ACTION, "shrink-0 whitespace-nowrap text-[12px]")}
            onClick={onStopApp}
            data-testid="preview-stop-app"
          >
            Stop app
          </button>
        )}
      </form>
      {problem === null ? null : (
        <p className={cn("px-3 py-2 text-[12px]", TONE_TEXT_CLASS.danger)} role="alert">
          {problem}
        </p>
      )}
      {annotating && loaded && !ready ? (
        <p
          className="px-3 py-2 text-[12px] text-muted-foreground"
          data-testid="preview-annotate-unavailable"
        >
          This page can't be annotated yet. A page whose own security policy blocks scripts can't be
          annotated at all.
        </p>
      ) : null}
      {frame === null ? null : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <iframe
            ref={frameRef}
            key={frame.src}
            src={frame.src}
            title="Preview of your app"
            sandbox={PREVIEW_FRAME_SANDBOX}
            referrerPolicy="no-referrer"
            allow=""
            onLoad={() => setLoaded(true)}
            className="min-h-0 w-full flex-1 border-0 bg-white"
            data-testid="preview-frame"
          />
          {api !== undefined && annotating && count > 0 ? (
            <AnnotationBar
              count={count}
              onClear={api.clear}
              onSend={annotations?.onSend ?? (() => undefined)}
              onClose={() => api.setMode(false)}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

export function PreviewPane({
  view,
  sessionId,
  onStartApp,
  onStopApp,
  onAskAgent,
  requestTicket = requestPreviewTicket,
  annotations,
}: PreviewPaneProps) {
  const state = previewStateOf(view);
  const generation = view.sandbox.generation;
  // Opening the tab starts the declared app, once per generation.
  const autoStarted = useRef<number | null>(null);
  useEffect(() => {
    if (shouldAutoStart(state) && onStartApp !== undefined && autoStarted.current !== generation) {
      autoStarted.current = generation;
      onStartApp();
    }
  }, [state, generation, onStartApp]);

  if (state.kind === "app_ready" && sessionId !== null) {
    return (
      <AppFrame
        sessionId={sessionId}
        generation={generation}
        appKey={view.preview?.app?.appRunId ?? ""}
        onStopApp={onStopApp}
        requestTicket={requestTicket}
        annotations={annotations}
      />
    );
  }
  if (state.kind === "app_ready") {
    return <Message title="Your app is running" testId="preview-read-only" />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="panel-preview">
      <StateMessage
        state={state}
        onStartApp={onStartApp}
        onStopApp={onStopApp}
        onAskAgent={onAskAgent}
      />
    </div>
  );
}

function replaceLocation(url: string): void {
  window.location.replace(url);
}

/**
 * The page "Open in new tab" lands on: it asks for a ticket for a page of its
 * own and replaces itself with the preview, so the ticket's URL does not stay
 * in history and the new tab keeps no link back to OnCue.
 */
export function PreviewOpenPage({
  sessionId,
  path,
  requestTicket = requestPreviewTicket,
  navigate = replaceLocation,
}: {
  sessionId: string;
  path: string;
  requestTicket?: typeof requestPreviewTicket;
  navigate?: (url: string) => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void requestTicket(sessionId, "tab", previewPath(path)).then((result) => {
      if (!current) {
        return;
      }
      if (result.kind === "issued") {
        navigate(result.url);
      } else {
        setProblem(ticketProblem(result));
      }
    });
    return () => {
      current = false;
    };
  }, [sessionId, path, requestTicket, navigate]);
  return (
    <main className="p-6" data-testid="preview-open-page">
      <p className="text-[13px] text-muted-foreground">{problem ?? "Opening the preview…"}</p>
    </main>
  );
}
