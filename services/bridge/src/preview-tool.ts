// The agent's `preview_start` tool (record 09). OnCue shows a running app in
// its Preview tab only when the supervisor started it and the relay knows its
// port, so an agent that starts a server with its own shell can show nothing,
// and the address it then gives the user is the sandbox's own loopback. This
// tool is the agent's way to say "start this, on this port" for the session:
// the command runs through the same supervisor path a declared `start` takes,
// as the agent user, behind the same relay. Nothing is written to the
// repository, so there is nothing to commit.

import {
  DEFAULT_READY_TIMEOUT_SECONDS,
  MAX_SETUP_COMMAND_BYTES,
  type ProjectFileStart,
  RESERVED_APP_PORTS,
} from "./repo-config";

export const PREVIEW_TOOL_NAME = "preview_start";

export const PREVIEW_TOOL_DEFINITION = {
  name: PREVIEW_TOOL_NAME,
  description:
    "Start the repository's app or site so the user can see it in OnCue's Preview tab, beside this conversation. Call it whenever the user asks to run, start, open, see or preview the app, and call it instead of starting a server with a shell command: a server you start yourself cannot be shown to the user, and a localhost or 127.0.0.1 address means nothing to them, so never give them one. Give the one shell command that starts the app in the repository's root, and the port it listens on. The command must make the app listen on 127.0.0.1 at that port (for example by adding --host 127.0.0.1 --port 4321), and it must keep running in the foreground. If a server of your own already holds the port, stop it first. OnCue starts the command, waits for the port to answer, and shows the app; the answer says whether it is up, still starting, or why it failed, with the end of its output. Call it again with the same arguments to check on an app that is still starting, or with a different command or port to restart it. This writes nothing to the repository and lasts for this sandbox. Edits you make afterwards show in the preview as the app's own reload picks them up.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: `One shell command on one line that starts the app in the foreground, at most ${MAX_SETUP_COMMAND_BYTES} bytes. Install dependencies first with your shell if they are missing; this command only starts the app.`,
      },
      port: {
        type: "integer",
        description:
          "The port the app listens on, on 127.0.0.1, from 1024 to 65535. Not 4096 to 4098, 5432 or 6379, which OnCue uses in the sandbox.",
      },
      readyPath: {
        type: "string",
        description:
          'A path that answers once the app is ready, starting with "/". Leave it out and any answer on the port counts.',
      },
    },
    required: ["command", "port"],
    additionalProperties: false,
  },
} as const;

export type ParsedPreviewCall =
  | { readonly ok: true; readonly start: ProjectFileStart }
  | { readonly ok: false; readonly why: string };

/**
 * The tool's arguments as the `start` a project file would declare, held to
 * the same rules that file is: one command on one line, a port an app may
 * take, a printable path. Refused with the one sentence the model is told.
 */
export function parsePreviewToolCall(args: unknown): ParsedPreviewCall {
  const record =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Readonly<Record<string, unknown>>)
      : null;
  const command = typeof record?.command === "string" ? record.command.trim() : "";
  if (command.length === 0) {
    return { ok: false, why: "Not started: give the command that starts the app." };
  }
  if (/[\r\n]/.test(command)) {
    return { ok: false, why: "Not started: the command must be one command on one line." };
  }
  if (new TextEncoder().encode(command).length > MAX_SETUP_COMMAND_BYTES) {
    return {
      ok: false,
      why: `Not started: the command may be at most ${MAX_SETUP_COMMAND_BYTES} bytes.`,
    };
  }
  const port = record?.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
    return {
      ok: false,
      why: "Not started: give the port the app listens on, a whole number from 1024 to 65535.",
    };
  }
  if (RESERVED_APP_PORTS.has(port)) {
    return {
      ok: false,
      why: `Not started: port ${port} is used by OnCue in the sandbox. Start the app on another port.`,
    };
  }
  const readyPath = record?.readyPath;
  if (readyPath !== undefined && (typeof readyPath !== "string" || !/^\/[!-~]*$/.test(readyPath))) {
    return {
      ok: false,
      why: 'Not started: readyPath is a path starting with "/", with no spaces.',
    };
  }
  return {
    ok: true,
    start: { command, port, ...(readyPath === undefined ? {} : { ready_path: readyPath }) },
  };
}

/** Whether two starts are the same app: what decides between "check on it" and "restart it". */
export function sameStart(a: ProjectFileStart | null | undefined, b: ProjectFileStart): boolean {
  return (
    a !== null &&
    a !== undefined &&
    a.command === b.command &&
    a.port === b.port &&
    (a.ready_path ?? null) === (b.ready_path ?? null)
  );
}

/** Where the app the tool asked for stands, as the bridge's own state says. */
export type PreviewToolStatus =
  | { readonly kind: "no_preview" }
  | { readonly kind: "starting" }
  | { readonly kind: "ready"; readonly port: number }
  | {
      readonly kind: "failed";
      readonly reason: "timed_out" | "could_not_start" | "exited_early";
      readonly exitCode: number | null;
      readonly outputTail: string | null;
    }
  | {
      readonly kind: "exited";
      readonly exitCode: number | null;
      readonly outputTail: string | null;
    }
  | { readonly kind: "stopped" };

function withOutput(sentence: string, tail: string | null): string {
  return tail === null || tail.trim().length === 0
    ? sentence
    : `${sentence} The end of its output:\n${tail.trim()}`;
}

/** The tool's answer: one plain statement of where the app stands and what to do next. */
export function previewToolAnswer(
  status: PreviewToolStatus,
  start: ProjectFileStart,
): { readonly text: string; readonly isError: boolean } {
  switch (status.kind) {
    case "no_preview":
      return {
        text: "Not started: this sandbox has no preview. Tell the user the app cannot be shown here, and do not give them a localhost address.",
        isError: true,
      };
    case "ready":
      return {
        text: `The app is running on port ${status.port} and the user can see it in OnCue's Preview tab. Tell them it is in the Preview tab; do not give them a localhost address or a port to open.`,
        isError: false,
      };
    case "starting":
      return {
        text: `Still starting: nothing answers on port ${start.port} yet. OnCue keeps waiting for up to ${DEFAULT_READY_TIMEOUT_SECONDS} seconds and shows the app when it answers. Call this tool again with the same arguments to check.`,
        isError: false,
      };
    case "failed":
      if (status.reason === "timed_out") {
        return {
          text: `The app did not answer on 127.0.0.1:${start.port} in time, so it was stopped. Check that the command listens on 127.0.0.1 at that port and stays in the foreground, then call this tool again.`,
          isError: true,
        };
      }
      if (status.reason === "could_not_start") {
        return {
          text: withOutput("The command could not be started.", status.outputTail),
          isError: true,
        };
      }
      return {
        text: withOutput(
          `The app exited before it was ready${status.exitCode === null ? "" : ` (exit code ${status.exitCode})`}. If the port was already in use, stop whatever holds it first.`,
          status.outputTail,
        ),
        isError: true,
      };
    case "exited":
      return {
        text: withOutput(
          `The app ran and then exited${status.exitCode === null ? "" : ` (exit code ${status.exitCode})`}. Call this tool again to start it.`,
          status.outputTail,
        ),
        isError: true,
      };
    case "stopped":
      return {
        text: "The app was stopped. Call this tool again to start it.",
        isError: false,
      };
  }
}
