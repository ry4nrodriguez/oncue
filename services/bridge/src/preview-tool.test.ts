import { describe, expect, it } from "vitest";
import {
  PREVIEW_TOOL_DEFINITION,
  PREVIEW_TOOL_NAME,
  type PreviewToolStatus,
  parsePreviewToolCall,
  previewToolAnswer,
  sameStart,
} from "./preview-tool";
import {
  DEFAULT_READY_TIMEOUT_SECONDS,
  MAX_SETUP_COMMAND_BYTES,
  type ProjectFileStart,
} from "./repo-config";

const START: ProjectFileStart = { command: "npx vite --host 127.0.0.1 --port 5173", port: 5173 };

describe("the preview_start definition", () => {
  it("is named as the tool server dispatches it, and asks for a command and a port", () => {
    expect(PREVIEW_TOOL_DEFINITION.name).toBe(PREVIEW_TOOL_NAME);
    expect(PREVIEW_TOOL_DEFINITION.inputSchema.required).toEqual(["command", "port"]);
    expect(PREVIEW_TOOL_DEFINITION.description).toContain("Preview tab");
  });
});

describe("parsePreviewToolCall", () => {
  it.each([
    [
      "a command and a port",
      { command: "pnpm dev", port: 3000 },
      { command: "pnpm dev", port: 3000 },
    ],
    [
      "a readyPath too",
      { command: "pnpm dev", port: 3000, readyPath: "/health?x=1" },
      { command: "pnpm dev", port: 3000, ready_path: "/health?x=1" },
    ],
    [
      "a command with space around it, trimmed",
      { command: "  \tpnpm dev  ", port: 1024 },
      { command: "pnpm dev", port: 1024 },
    ],
    ["the highest port", { command: "x", port: 65535 }, { command: "x", port: 65535 }],
    [
      "a command at the byte limit",
      { command: "a".repeat(MAX_SETUP_COMMAND_BYTES), port: 3000 },
      { command: "a".repeat(MAX_SETUP_COMMAND_BYTES), port: 3000 },
    ],
  ])("takes %s", (_label, args, start) => {
    expect(parsePreviewToolCall(args)).toEqual({ ok: true, start });
  });

  const NO_COMMAND = "Not started: give the command that starts the app.";
  const NO_PORT =
    "Not started: give the port the app listens on, a whole number from 1024 to 65535.";
  const BAD_PATH = 'Not started: readyPath is a path starting with "/", with no spaces.';

  it.each([
    ["no command", { port: 3000 }, NO_COMMAND],
    ["an empty command", { command: "", port: 3000 }, NO_COMMAND],
    ["a command of spaces", { command: "   ", port: 3000 }, NO_COMMAND],
    ["a command that is not a string", { command: 7, port: 3000 }, NO_COMMAND],
    [
      "a multi-line command",
      { command: "pnpm i\npnpm dev", port: 3000 },
      "Not started: the command must be one command on one line.",
    ],
    [
      "a command with a carriage return",
      { command: "pnpm i\rpnpm dev", port: 3000 },
      "Not started: the command must be one command on one line.",
    ],
    [
      "a command over the byte limit",
      // Two bytes a character: under the limit in characters, over it in bytes.
      { command: "é".repeat(MAX_SETUP_COMMAND_BYTES / 2 + 1), port: 3000 },
      `Not started: the command may be at most ${MAX_SETUP_COMMAND_BYTES} bytes.`,
    ],
    ["no port", { command: "x" }, NO_PORT],
    ["a port as a string", { command: "x", port: "3000" }, NO_PORT],
    ["a fractional port", { command: "x", port: 3000.5 }, NO_PORT],
    ["a port below 1024", { command: "x", port: 1023 }, NO_PORT],
    ["a port above 65535", { command: "x", port: 65536 }, NO_PORT],
    ["a NaN port", { command: "x", port: Number.NaN }, NO_PORT],
    ["a readyPath that is not a string", { command: "x", port: 3000, readyPath: 1 }, BAD_PATH],
    ["a readyPath with a space", { command: "x", port: 3000, readyPath: "/a b" }, BAD_PATH],
    ["a readyPath without a slash", { command: "x", port: 3000, readyPath: "health" }, BAD_PATH],
    ["an empty readyPath", { command: "x", port: 3000, readyPath: "" }, BAD_PATH],
    ["no arguments", undefined, NO_COMMAND],
    ["null", null, NO_COMMAND],
    ["a string", "pnpm dev", NO_COMMAND],
    ["an array", [{ command: "pnpm dev", port: 3000 }], NO_COMMAND],
  ])("refuses %s", (_label, args, why) => {
    expect(parsePreviewToolCall(args)).toEqual({ ok: false, why });
  });

  it("lets an app take the ports the harnesses no longer use", () => {
    for (const port of [4099, 4100]) {
      expect(parsePreviewToolCall({ command: "x", port })).toMatchObject({ ok: true });
    }
  });

  it.each([4096, 4097, 4098, 5432, 6379])("refuses OnCue's own port %i", (port) => {
    expect(parsePreviewToolCall({ command: "x", port })).toEqual({
      ok: false,
      why: `Not started: port ${port} is used by OnCue in the sandbox. Start the app on another port.`,
    });
  });
});

describe("sameStart", () => {
  it("is the same app only when command, port and ready path agree", () => {
    expect(sameStart(START, { ...START })).toBe(true);
    expect(sameStart({ ...START, ready_path: "/" }, { ...START, ready_path: "/" })).toBe(true);
    expect(sameStart(START, { ...START, command: "pnpm dev" })).toBe(false);
    expect(sameStart(START, { ...START, port: 5174 })).toBe(false);
    expect(sameStart(START, { ...START, ready_path: "/" })).toBe(false);
    expect(sameStart({ ...START, ready_path: "/" }, START)).toBe(false);
    expect(sameStart({ ...START, ready_path: "/a" }, { ...START, ready_path: "/b" })).toBe(false);
  });

  it("is never the same as no app", () => {
    expect(sameStart(null, START)).toBe(false);
    expect(sameStart(undefined, START)).toBe(false);
  });
});

describe("previewToolAnswer", () => {
  const answer = (status: PreviewToolStatus) => previewToolAnswer(status, START);

  it("tells the model a ready app is in the Preview tab, and not to give a localhost address", () => {
    const ready = answer({ kind: "ready", port: 5173 });
    expect(ready.isError).toBe(false);
    expect(ready.text).toContain("Preview tab");
    expect(ready.text).toContain("port 5173");
    expect(ready.text).toContain("do not give them a localhost address");
  });

  it("says a starting app is still starting, how long OnCue waits, and to call again", () => {
    const starting = answer({ kind: "starting" });
    expect(starting.isError).toBe(false);
    expect(starting.text).toMatch(/^Still starting/);
    expect(starting.text).toContain(`port ${START.port}`);
    expect(starting.text).toContain(`${DEFAULT_READY_TIMEOUT_SECONDS} seconds`);
    expect(starting.text).toContain("Call this tool again with the same arguments");
  });

  it("refuses where there is no preview, and still says not to give a localhost address", () => {
    const none = answer({ kind: "no_preview" });
    expect(none.isError).toBe(true);
    expect(none.text).toContain("no preview");
    expect(none.text).toContain("do not give them a localhost address");
  });

  it("says what to check when the app never answered", () => {
    const timedOut = answer({
      kind: "failed",
      reason: "timed_out",
      exitCode: null,
      outputTail: null,
    });
    expect(timedOut.isError).toBe(true);
    expect(timedOut.text).toContain(`127.0.0.1:${START.port}`);
    expect(timedOut.text).toContain("Check that the command listens on 127.0.0.1");
    expect(timedOut.text).toContain("stays in the foreground");
  });

  it("carries the output tail of a command that could not start, when there is one", () => {
    const withTail = answer({
      kind: "failed",
      reason: "could_not_start",
      exitCode: null,
      outputTail: "  refused: already_running \n",
    });
    expect(withTail.isError).toBe(true);
    expect(withTail.text).toBe(
      "The command could not be started. The end of its output:\nrefused: already_running",
    );
    const bare = answer({
      kind: "failed",
      reason: "could_not_start",
      exitCode: null,
      outputTail: "   ",
    });
    expect(bare.text).toBe("The command could not be started.");
    expect(
      answer({ kind: "failed", reason: "could_not_start", exitCode: null, outputTail: null }).text,
    ).toBe("The command could not be started.");
  });

  it("carries the exit code and tail of an app that exited early, and says to free the port", () => {
    const early = answer({
      kind: "failed",
      reason: "exited_early",
      exitCode: 1,
      outputTail: "Error: listen EADDRINUSE 127.0.0.1:5173",
    });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("exited before it was ready (exit code 1)");
    expect(early.text).toContain("stop whatever holds it first");
    expect(early.text).toContain("The end of its output:\nError: listen EADDRINUSE 127.0.0.1:5173");
    const noCode = answer({
      kind: "failed",
      reason: "exited_early",
      exitCode: null,
      outputTail: "",
    });
    expect(noCode.text).not.toContain("exit code");
    expect(noCode.text).not.toContain("The end of its output");
  });

  it("says an app that ran then exited should be started again, with its tail", () => {
    const exited = answer({ kind: "exited", exitCode: 0, outputTail: "bye" });
    expect(exited.isError).toBe(true);
    expect(exited.text).toContain("ran and then exited (exit code 0)");
    expect(exited.text).toContain("Call this tool again to start it.");
    expect(exited.text).toContain("The end of its output:\nbye");
    expect(answer({ kind: "exited", exitCode: null, outputTail: null }).text).toBe(
      "The app ran and then exited. Call this tool again to start it.",
    );
  });

  it("says a stopped app was stopped, and is not an error", () => {
    expect(answer({ kind: "stopped" })).toEqual({
      text: "The app was stopped. Call this tool again to start it.",
      isError: false,
    });
  });
});
