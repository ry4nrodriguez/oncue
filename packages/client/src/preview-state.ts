/**
 * What the Preview tab shows (records 09 and 13), worked out from the session
 * view alone: the sandbox's state, whether its bridge's relay listens, what
 * the bridge said about the project's app, and the app's latest report. The
 * panel never decides access; the relay in the sandbox does.
 */

import { NO_RUNTIME, type PayloadOf, type SessionView } from "@oncue/protocol";

type AppReport = PayloadOf<"environment.app">;

export type PreviewState =
  /** No sandbox has run in this session. */
  | { readonly kind: "no_sandbox" }
  /** A sandbox is being made, or its runtime is not ready yet. */
  | { readonly kind: "starting" }
  /** The sandbox ended; why, in the words a person acts on. */
  | { readonly kind: "stopped"; readonly why: "idle" | "user" | "lost" | "other" }
  /** The sandbox runs, and its bridge has no preview (previews off, or an older sandbox). */
  | { readonly kind: "unavailable" }
  /** The relay listens; the bridge has not said yet what the project file declares. */
  | { readonly kind: "reading" }
  /** The project file names no app to start. */
  | { readonly kind: "not_declared" }
  /** An app is declared and not running in this sandbox. */
  | { readonly kind: "idle"; readonly port: number | null; readonly stopped: boolean }
  | { readonly kind: "app_starting"; readonly port: number; readonly since: string }
  | { readonly kind: "app_ready"; readonly port: number }
  | {
      readonly kind: "app_failed";
      readonly reason: NonNullable<AppReport["reason"]>;
      readonly port: number;
      readonly exitCode: number | null;
      readonly outputTail: string | null;
    }
  | { readonly kind: "app_exited"; readonly exitCode: number | null };

const ENDED: ReadonlySet<string> = new Set(["stopped", "failed", "replaced"]);

function stoppedWhy(view: SessionView): "idle" | "user" | "lost" | "other" {
  switch (view.sandbox.stop?.reason) {
    case "idle":
    case "keepalive_expired":
      return "idle";
    case "user_requested":
      return "user";
    case "disappeared":
    case "failure":
      return "lost";
    default:
      return "other";
  }
}

export function previewStateOf(view: SessionView): PreviewState {
  const sandbox = view.sandbox;
  if (sandbox.generation === 0 || sandbox.state === null) {
    return { kind: "no_sandbox" };
  }
  if (ENDED.has(sandbox.state)) {
    return { kind: "stopped", why: stoppedWhy(view) };
  }
  // A bridge that reconnects says `runtime.connected` again with no new
  // `runtime.ready`, naming the runtime that is already up; the relay never
  // went away, so neither does the preview. Only a runtime never yet ready is
  // still starting.
  const runtime = sandbox.runtime;
  if (runtime === null || (!runtime.ready && runtime.runtimeName === NO_RUNTIME)) {
    return { kind: "starting" };
  }
  if (!runtime.capabilities.includes("preview")) {
    return { kind: "unavailable" };
  }
  const preview = view.preview;
  if (preview === null || preview.generation !== sandbox.generation || preview.relay === null) {
    return { kind: "reading" };
  }
  if (preview.relay === "unavailable") {
    return { kind: "unavailable" };
  }
  if (preview.declared !== true) {
    return { kind: "not_declared" };
  }
  const app = preview.app;
  if (app === null) {
    return { kind: "idle", port: preview.port, stopped: false };
  }
  switch (app.state) {
    case "starting":
      return { kind: "app_starting", port: app.port, since: app.at };
    case "ready":
      return { kind: "app_ready", port: preview.port ?? app.port };
    case "failed":
      return {
        kind: "app_failed",
        reason: app.reason ?? "could_not_start",
        port: app.port,
        exitCode: app.exitCode,
        outputTail: app.outputTail,
      };
    case "exited":
      return { kind: "app_exited", exitCode: app.exitCode };
    case "stopped":
      return { kind: "idle", port: preview.port, stopped: true };
  }
}

/**
 * Whether opening the tab should start the app now (record 09: opening the
 * Preview tab starts the declared app). Once per generation: a failure, an
 * exit, or the person's own stop is theirs to retry.
 */
export function shouldAutoStart(state: PreviewState): boolean {
  return state.kind === "idle" && !state.stopped;
}

/** The app's failure in a sentence. */
export function failureSentence(state: Extract<PreviewState, { kind: "app_failed" }>): string {
  switch (state.reason) {
    case "timed_out":
      return `It didn't answer on port ${state.port} in time.`;
    case "could_not_start":
      return "Its start command couldn't be run.";
    case "exited_early":
      return state.exitCode === null
        ? "It exited before it was ready."
        : `It exited before it was ready (exit code ${state.exitCode}).`;
  }
}

/** Why the sandbox stopped, said to the person looking at the preview. */
export function stoppedSentence(why: "idle" | "user" | "lost" | "other"): string {
  switch (why) {
    case "idle":
      return "The sandbox stopped after 5 minutes without activity. Send a message to resume; the preview comes back with the sandbox.";
    case "user":
      return "You stopped the sandbox. Send a message to start a new one; the preview comes back with it.";
    case "lost":
      return "The sandbox was lost. Send a message to start a new one; the preview comes back with it.";
    case "other":
      return "The sandbox has stopped. Send a message to start a new one; the preview comes back with it.";
  }
}
