// `start_terminal` at every layer the bridge owns: the wire, the review, the
// client, and the dev host's stand-in. The supervisor's own handling is in
// `supervisor.test.ts`, beside its recording io.

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createLocalSupervisor, type LocalSupervisorOptions } from "./local-supervisor";
import {
  createSupervisorClient,
  START_TERMINAL_TIMEOUT_MS,
  type SupervisorChannel,
} from "./supervisor-client";
import {
  encodeResponse,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_PORT,
  PYTHON_BINARY,
  parseRequest,
  parseResponse,
  reviewRequest,
  reviewStartTerminal,
  type SupervisorRequest,
  TERMINAL_ENV,
  TERMINAL_HOST_PATH,
  terminalArgv,
} from "./supervisor-protocol";

const START: Extract<SupervisorRequest, { op: "start_terminal" }> = {
  op: "start_terminal",
  requestId: "t1",
  port: 41000,
  rows: 24,
  cols: 80,
};

describe("start_terminal on the wire", () => {
  it("parses the three numbers and nothing else, so an argv or environment cannot reach the spawn", () => {
    const line = JSON.stringify({
      ...START,
      argv: ["/bin/sh", "-c", "id"],
      env: { LD_PRELOAD: "/tmp/x.so" },
      uid: 0,
      cwd: "/",
    });
    expect(parseRequest(line)).toEqual(START);
  });

  it.each([
    ["no port", { ...START, port: undefined }],
    ["a string port", { ...START, port: "41000" }],
    ["a fractional row count", { ...START, rows: 24.5 }],
    ["no cols", { ...START, cols: undefined }],
    ["no request id", { ...START, requestId: "" }],
  ])("refuses to parse %s", (_name, request) => {
    expect(parseRequest(JSON.stringify(request))).toBeNull();
  });

  it("parses its answer, and refuses one without a pid", () => {
    expect(
      parseResponse(
        encodeResponse({ requestId: "t1", ok: true, result: { op: "start_terminal", pid: 7 } }),
      ),
    ).toEqual({ requestId: "t1", ok: true, result: { op: "start_terminal", pid: 7 } });
    expect(
      parseResponse(
        JSON.stringify({ requestId: "t1", ok: true, result: { op: "start_terminal" } }),
      ),
    ).toBeNull();
    for (const detail of ["terminal_port_not_allowed", "terminal_size_not_allowed"]) {
      expect(
        parseResponse(
          JSON.stringify({
            requestId: "t1",
            ok: false,
            refusal: { reason: "not_permitted", detail },
          }),
        ),
      ).toEqual({ requestId: "t1", ok: false, refusal: { reason: "not_permitted", detail } });
    }
  });
});

describe("start_terminal's review", () => {
  it.each([
    [MIN_TERMINAL_PORT, 1, 1, null],
    [65_535, MAX_TERMINAL_ROWS, MAX_TERMINAL_COLS, null],
    [MIN_TERMINAL_PORT - 1, 24, 80, "terminal_port_not_allowed"],
    [65_536, 24, 80, "terminal_port_not_allowed"],
    [0, 24, 80, "terminal_port_not_allowed"],
    [41000, 0, 80, "terminal_size_not_allowed"],
    [41000, MAX_TERMINAL_ROWS + 1, 80, "terminal_size_not_allowed"],
    [41000, 24, 0, "terminal_size_not_allowed"],
    [41000, 24, MAX_TERMINAL_COLS + 1, "terminal_size_not_allowed"],
    [41000.5, 24, 80, "terminal_port_not_allowed"],
  ])("port %s, rows %s, cols %s: %s", (port, rows, cols, denial) => {
    expect(reviewStartTerminal({ port, rows, cols })).toBe(denial);
    const review = reviewRequest({ ...START, port, rows, cols });
    expect(review).toEqual(
      denial === null
        ? { kind: "allowed", request: { ...START, port, rows, cols } }
        : { kind: "refused", denial },
    );
  });

  it("runs exactly the image's Python on the host file, isolated from what the agent can write", () => {
    expect(terminalArgv(START)).toEqual([
      PYTHON_BINARY,
      "-I",
      "-S",
      "-B",
      TERMINAL_HOST_PATH,
      "--port",
      "41000",
      "--rows",
      "24",
      "--cols",
      "80",
    ]);
    expect(
      terminalArgv(START, { python: "/dev/python3", host: "/dev/host.py" }).slice(0, 5),
    ).toEqual(["/dev/python3", "-I", "-S", "-B", "/dev/host.py"]);
  });

  it("gives the shell no secret, no OnCue setting, and no history file", () => {
    expect(TERMINAL_ENV.HISTFILE).toBe("");
    expect(TERMINAL_ENV.HOME).toBe("/home/oncue-agent");
    for (const key of Object.keys(TERMINAL_ENV)) {
      expect(key).not.toMatch(/^ONCUE_|TOKEN$|KEY$|SECRET$|PASSWORD$/);
    }
  });
});

function fakeChannel(): SupervisorChannel & {
  readonly written: string[];
  answer(line: string): void;
} {
  const written: string[] = [];
  let listener: (line: string) => void = () => {};
  return {
    written,
    write: (line) => written.push(line),
    onLine: (l) => {
      listener = l;
    },
    onClose: () => {},
    close: () => {},
    answer: (line) => listener(line),
  };
}

describe("the client's startTerminal", () => {
  it("sends the three numbers and reads the pid back", async () => {
    const channel = fakeChannel();
    const client = createSupervisorClient(channel, () => "r1");
    const started = client.startTerminal({ port: 41000, rows: 24, cols: 80 });
    expect(JSON.parse(channel.written[0] as string)).toEqual({ ...START, requestId: "r1" });
    channel.answer(
      encodeResponse({ requestId: "r1", ok: true, result: { op: "start_terminal", pid: 9 } }),
    );
    await expect(started).resolves.toEqual({ kind: "ok", value: { pid: 9 } });
  });

  it("turns a refusal or another op's answer into an outcome", async () => {
    const channel = fakeChannel();
    let id = 0;
    const client = createSupervisorClient(channel, () => `r${++id}`);
    const refused = client.startTerminal({ port: 41000, rows: 24, cols: 80 });
    channel.answer(
      encodeResponse({ requestId: "r1", ok: false, refusal: { reason: "already_running" } }),
    );
    await expect(refused).resolves.toEqual({ kind: "refused", denial: "already_running" });
    const wrong = client.startTerminal({ port: 41000, rows: 24, cols: 80 });
    channel.answer(encodeResponse({ requestId: "r2", ok: true, result: { op: "signal" } }));
    await expect(wrong).resolves.toEqual({
      kind: "failed",
      detail: "supervisor answered with signal",
    });
  });

  it("is bounded, because the owner's open waits on it", () => {
    expect(START_TERMINAL_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });
});

class FakeChild extends EventEmitter {
  pid = 4321;
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly kills: string[] = [];
  kill(signal: string): boolean {
    this.kills.push(signal);
    return true;
  }
}

function localOptions(overrides: Partial<LocalSupervisorOptions> = {}): LocalSupervisorOptions {
  return {
    binary: "/dev/opencode",
    workspaceDir: "/tmp/oncue-terminal-test/workspace",
    checkOutputDir: "/tmp/oncue-terminal-test/checks",
    baseTreeRoot: "/tmp/oncue-terminal-test/base",
    secretsDir: "/tmp/oncue-terminal-test/secrets",
    attachmentsRoot: "/tmp/oncue-terminal-test/attachments",
    terminal: {
      python: "/dev/python3",
      host: "/dev/terminal_host.py",
      home: "/tmp/oncue-terminal-test",
      path: "/usr/bin:/bin",
    },
    ...overrides,
  };
}

describe("the dev host's startTerminal", () => {
  function host(options = localOptions()) {
    const spawned: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
    const children: FakeChild[] = [];
    const spawnImpl = (command: string, args: readonly string[], spawnOptions: SpawnOptions) => {
      spawned.push({ command, args, options: spawnOptions });
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.emit("spawn"));
      return child as unknown as ChildProcess;
    };
    return { supervisor: createLocalSupervisor(options, spawnImpl), spawned, children };
  }

  async function withAgent(options = localOptions()) {
    const made = host(options);
    const started = await made.supervisor.startAgent({
      argv: ["/dev/opencode", "serve"],
      cwd: options.workspaceDir,
      env: {},
      uid: 1001,
    });
    expect(started.kind).toBe("ok");
    return made;
  }

  it("applies the image's review, and refuses before an agent or without a host", async () => {
    const { supervisor } = host();
    await expect(supervisor.startTerminal({ port: 80, rows: 24, cols: 80 })).resolves.toEqual({
      kind: "refused",
      denial: "terminal_port_not_allowed",
    });
    await expect(supervisor.startTerminal({ port: 41000, rows: 24, cols: 80 })).resolves.toEqual({
      kind: "refused",
      denial: "no_such_agent",
    });
    const { terminal: _none, ...withoutHost } = localOptions();
    const noHost = await withAgent(withoutHost);
    await expect(
      noHost.supervisor.startTerminal({ port: 41000, rows: 24, cols: 80 }),
    ).resolves.toEqual({ kind: "refused", denial: "no_such_agent" });
  });

  it("starts the host in the workspace with the fixed environment, one at a time", async () => {
    const { supervisor, spawned, children } = await withAgent();
    await expect(supervisor.startTerminal({ port: 41000, rows: 24, cols: 80 })).resolves.toEqual({
      kind: "ok",
      value: { pid: 4321 },
    });
    const terminal = spawned[1];
    expect(terminal?.command).toBe("/dev/python3");
    expect(terminal?.args).toEqual(
      terminalArgv(START, { python: "/dev/python3", host: "/dev/terminal_host.py" }).slice(1),
    );
    expect(terminal?.options.cwd).toBe("/tmp/oncue-terminal-test/workspace");
    expect(terminal?.options.env).toEqual({
      ...TERMINAL_ENV,
      HOME: "/tmp/oncue-terminal-test",
      TMPDIR: "/tmp/oncue-terminal-test/.tmp",
      PATH: "/usr/bin:/bin",
    });
    await expect(supervisor.startTerminal({ port: 41001, rows: 24, cols: 80 })).resolves.toEqual({
      kind: "refused",
      denial: "already_running",
    });
    children[1]?.emit("exit", 0, null);
    await expect(supervisor.startTerminal({ port: 41002, rows: 24, cols: 80 })).resolves.toEqual({
      kind: "ok",
      value: { pid: 4321 },
    });
    supervisor.close();
    expect(children[2]?.kills).toEqual(["SIGKILL"]);
  });

  it("reports a spawn that failed and forgets it", async () => {
    const options = localOptions();
    const children: FakeChild[] = [];
    const supervisor = createLocalSupervisor(options, () => {
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() =>
        child.emit(children.length === 1 ? "spawn" : "error", new Error("ENOENT")),
      );
      return child as unknown as ChildProcess;
    });
    await supervisor.startAgent({
      argv: ["/dev/opencode"],
      cwd: options.workspaceDir,
      env: {},
      uid: 1001,
    });
    await expect(supervisor.startTerminal({ port: 41000, rows: 24, cols: 80 })).resolves.toEqual({
      kind: "failed",
      detail: "ENOENT",
    });
  });
});
