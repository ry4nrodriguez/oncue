// `start_browser` and `stop_browser` at every layer the bridge owns: the wire,
// the review, the client, and the dev host's stand-in. The supervisor's own
// handling is in `supervisor.test.ts`, beside its recording io.

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalSupervisor, type LocalSupervisorOptions } from "./local-supervisor";
import {
  createSupervisorClient,
  QUIESCE_TIMEOUT_MS,
  START_TERMINAL_TIMEOUT_MS,
  type SupervisorChannel,
} from "./supervisor-client";
import {
  AGENT_UID,
  BROWSER_ENV,
  BROWSER_EXECUTABLE,
  BROWSER_HOME,
  BROWSER_HOST_PATH,
  BROWSER_UID,
  browserArgv,
  browserEnv,
  encodeResponse,
  imageHasBrowser,
  NODE_BINARY,
  PREVIEW_RELAY_PORT,
  parseRequest,
  parseResponse,
  reviewRequest,
  reviewStartBrowser,
  type SupervisorRequest,
} from "./supervisor-protocol";

const KEY = "0123456789abcdef".repeat(4);
const START: Extract<SupervisorRequest, { op: "start_browser" }> = {
  op: "start_browser",
  requestId: "b1",
  port: 41000,
  key: KEY,
};

describe("start_browser and stop_browser on the wire", () => {
  it("parses the port and key and nothing else, so an argv, environment, or user cannot reach the spawn", () => {
    const line = JSON.stringify({
      ...START,
      argv: ["/bin/sh", "-c", "id"],
      env: { LD_PRELOAD: "/tmp/x.so" },
      uid: 0,
      cwd: "/",
    });
    expect(parseRequest(line)).toEqual(START);
    expect(parseRequest(JSON.stringify({ op: "stop_browser", requestId: "s", uid: 0 }))).toEqual({
      op: "stop_browser",
      requestId: "s",
    });
  });

  it.each([
    ["no port", { ...START, port: undefined }],
    ["a string port", { ...START, port: "41000" }],
    ["no key", { ...START, key: undefined }],
    ["a numeric key", { ...START, key: 7 }],
  ])("refuses to parse %s", (_name, request) => {
    expect(parseRequest(JSON.stringify(request))).toBeNull();
  });

  it("parses each answer, and refuses one without its number", () => {
    expect(
      parseResponse(
        encodeResponse({ requestId: "b1", ok: true, result: { op: "start_browser", pid: 7 } }),
      ),
    ).toEqual({ requestId: "b1", ok: true, result: { op: "start_browser", pid: 7 } });
    expect(
      parseResponse(JSON.stringify({ requestId: "b1", ok: true, result: { op: "start_browser" } })),
    ).toBeNull();
    expect(
      parseResponse(
        encodeResponse({ requestId: "s", ok: true, result: { op: "stop_browser", remaining: 0 } }),
      ),
    ).toEqual({ requestId: "s", ok: true, result: { op: "stop_browser", remaining: 0 } });
    expect(
      parseResponse(
        JSON.stringify({ requestId: "s", ok: true, result: { op: "stop_browser", remaining: -1 } }),
      ),
    ).toBeNull();
    for (const detail of ["browser_port_not_allowed", "browser_key_not_allowed"]) {
      expect(
        parseResponse(
          JSON.stringify({
            requestId: "b1",
            ok: false,
            refusal: { reason: "not_permitted", detail },
          }),
        ),
      ).toEqual({ requestId: "b1", ok: false, refusal: { reason: "not_permitted", detail } });
    }
  });
});

describe("start_browser's review", () => {
  it.each([
    [1024, KEY, null],
    [65_535, KEY, null],
    [1023, KEY, "browser_port_not_allowed"],
    [65_536, KEY, "browser_port_not_allowed"],
    [PREVIEW_RELAY_PORT, KEY, "browser_port_not_allowed"],
    [41000.5, KEY, "browser_port_not_allowed"],
    [41000, KEY.toUpperCase(), "browser_key_not_allowed"],
    [41000, KEY.slice(1), "browser_key_not_allowed"],
    [41000, `${KEY}\n`, "browser_key_not_allowed"],
    [41000, "", "browser_key_not_allowed"],
  ])("port %s, key %j: %s", (port, key, denial) => {
    expect(reviewStartBrowser({ port, key })).toBe(denial);
    expect(reviewRequest({ ...START, port, key })).toEqual(
      denial === null
        ? { kind: "allowed", request: { ...START, port, key } }
        : { kind: "refused", denial },
    );
  });

  it("always allows a stop, which only ever ends the browser user's processes", () => {
    expect(reviewRequest({ op: "stop_browser", requestId: "s" })).toEqual({
      kind: "allowed",
      request: { op: "stop_browser", requestId: "s" },
    });
  });

  it("runs exactly the image's Node on the host bundle, as its own user", () => {
    expect(browserArgv()).toEqual([NODE_BINARY, BROWSER_HOST_PATH]);
    expect(browserArgv({ node: "/dev/node", host: "/dev/host.mjs" })).toEqual([
      "/dev/node",
      "/dev/host.mjs",
    ]);
    expect(BROWSER_UID).not.toBe(AGENT_UID);
    expect(BROWSER_HOME).toBe("/home/oncue-browser");
  });

  it("gives the host only its port, its key, and a fixed environment with no secret", () => {
    expect(browserEnv({ port: 41000, key: KEY })).toEqual({
      ...BROWSER_ENV,
      ONCUE_BROWSER_PORT: "41000",
      ONCUE_BROWSER_KEY: KEY,
    });
    expect(browserEnv({ port: 1, key: "k" }, { HOME: "/x" })).toEqual({
      HOME: "/x",
      ONCUE_BROWSER_PORT: "1",
      ONCUE_BROWSER_KEY: "k",
    });
    for (const name of Object.keys(BROWSER_ENV)) {
      expect(name).not.toMatch(/^ONCUE_|TOKEN$|KEY$|SECRET$|PASSWORD$/);
    }
  });

  it("finds the browser in an image only when both its host and its pinned shell are there", () => {
    expect(imageHasBrowser(() => true)).toBe(true);
    expect(imageHasBrowser((path) => path === BROWSER_HOST_PATH)).toBe(false);
    expect(imageHasBrowser((path) => path === BROWSER_EXECUTABLE)).toBe(false);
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

describe("the client's browser verbs", () => {
  it("sends the port and key and reads the pid back, and reads how many a stop left", async () => {
    const channel = fakeChannel();
    let id = 0;
    const client = createSupervisorClient(channel, () => `r${++id}`);
    const started = client.startBrowser({ port: 41000, key: KEY });
    expect(JSON.parse(channel.written[0] as string)).toEqual({ ...START, requestId: "r1" });
    channel.answer(
      encodeResponse({ requestId: "r1", ok: true, result: { op: "start_browser", pid: 9 } }),
    );
    await expect(started).resolves.toEqual({ kind: "ok", value: { pid: 9 } });
    const stopped = client.stopBrowser();
    expect(JSON.parse(channel.written[1] as string)).toEqual({
      op: "stop_browser",
      requestId: "r2",
    });
    channel.answer(
      encodeResponse({ requestId: "r2", ok: true, result: { op: "stop_browser", remaining: 1 } }),
    );
    await expect(stopped).resolves.toEqual({ kind: "ok", value: { remaining: 1 } });
  });

  it("turns another op's answer into a failure", async () => {
    const channel = fakeChannel();
    let id = 0;
    const client = createSupervisorClient(channel, () => `r${++id}`);
    const started = client.startBrowser({ port: 41000, key: KEY });
    channel.answer(encodeResponse({ requestId: "r1", ok: true, result: { op: "signal" } }));
    await expect(started).resolves.toEqual({
      kind: "failed",
      detail: "supervisor answered with signal",
    });
    const stopped = client.stopBrowser();
    channel.answer(encodeResponse({ requestId: "r2", ok: true, result: { op: "signal" } }));
    await expect(stopped).resolves.toMatchObject({ kind: "failed" });
  });

  it("is bounded, because a tool call waits on it", () => {
    expect(START_TERMINAL_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(QUIESCE_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});

class FakeChild extends EventEmitter {
  // Above Linux's largest pid, so a group kill can never reach a real process.
  pid = 4_194_400;
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly kills: string[] = [];
  kill(signal: string): boolean {
    this.kills.push(signal);
    return true;
  }
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

function localOptions(overrides: Partial<LocalSupervisorOptions> = {}): LocalSupervisorOptions {
  const root = mkdtempSync(join(tmpdir(), "oncue-browser-test-"));
  homes.push(root);
  return {
    binary: "/dev/opencode",
    workspaceDir: join(root, "workspace"),
    checkOutputDir: join(root, "checks"),
    baseTreeRoot: join(root, "base"),
    secretsDir: join(root, "secrets"),
    attachmentsRoot: join(root, "attachments"),
    browser: {
      node: "/dev/node",
      host: "/dev/browser-host.mjs",
      executable: "/dev/chrome-headless-shell",
      home: join(root, "browser"),
    },
    ...overrides,
  };
}

describe("the dev host's browser verbs", () => {
  function host(options = localOptions(), fail = false) {
    const spawned: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
    const children: FakeChild[] = [];
    const spawnImpl = (command: string, args: readonly string[], spawnOptions: SpawnOptions) => {
      spawned.push({ command, args, options: spawnOptions });
      const child = new FakeChild();
      children.push(child);
      const failing = fail && children.length > 1;
      queueMicrotask(() =>
        failing ? child.emit("error", new Error("ENOENT")) : child.emit("spawn"),
      );
      return child as unknown as ChildProcess;
    };
    return { supervisor: createLocalSupervisor(options, spawnImpl), spawned, children, options };
  }

  async function withAgent(options = localOptions(), fail = false) {
    const made = host(options, fail);
    const started = await made.supervisor.startAgent({
      argv: ["/dev/opencode", "serve"],
      cwd: options.workspaceDir,
      env: {},
      uid: 1001,
    });
    expect(started.kind).toBe("ok");
    return made;
  }

  it("applies the image's review, and refuses before an agent or without a browser", async () => {
    const { supervisor } = host();
    await expect(supervisor.startBrowser({ port: 80, key: KEY })).resolves.toEqual({
      kind: "refused",
      denial: "browser_port_not_allowed",
    });
    await expect(supervisor.startBrowser({ port: 41000, key: KEY })).resolves.toEqual({
      kind: "refused",
      denial: "no_such_agent",
    });
    const { browser: _none, ...without } = localOptions();
    const noBrowser = await withAgent(without);
    await expect(noBrowser.supervisor.startBrowser({ port: 41000, key: KEY })).resolves.toEqual({
      kind: "refused",
      denial: "no_such_agent",
    });
  });

  it("starts the host in its own group and home with the fixed environment, one at a time", async () => {
    const { supervisor, spawned, children, options } = await withAgent();
    await expect(supervisor.startBrowser({ port: 41000, key: KEY })).resolves.toEqual({
      kind: "ok",
      value: { pid: 4_194_400 },
    });
    const started = spawned[1];
    const home = options.browser?.home as string;
    expect(started?.command).toBe("/dev/node");
    expect(started?.args).toEqual(["/dev/browser-host.mjs"]);
    expect(started?.options.cwd).toBe(home);
    expect(started?.options.detached).toBe(true);
    expect(started?.options.env).toEqual({
      ...BROWSER_ENV,
      HOME: home,
      TMPDIR: home,
      ONCUE_BROWSER_PORT: "41000",
      ONCUE_BROWSER_KEY: KEY,
      ONCUE_BROWSER_EXECUTABLE: "/dev/chrome-headless-shell",
    });
    expect(statSync(home).mode & 0o777).toBe(0o700);
    await expect(supervisor.startBrowser({ port: 41001, key: KEY })).resolves.toEqual({
      kind: "refused",
      denial: "already_running",
    });
    children[1]?.emit("exit", 0, null);
    await expect(supervisor.startBrowser({ port: 41002, key: KEY })).resolves.toMatchObject({
      kind: "ok",
    });
    // The group is gone already in this test, so the stop falls back to the child.
    await expect(supervisor.stopBrowser()).resolves.toEqual({
      kind: "ok",
      value: { remaining: 0 },
    });
    expect(children[2]?.kills).toEqual(["SIGKILL"]);
    await expect(supervisor.stopBrowser()).resolves.toEqual({
      kind: "ok",
      value: { remaining: 0 },
    });
  });

  it("ends the browser at quiesce and at close", async () => {
    const first = await withAgent();
    await first.supervisor.startBrowser({ port: 41000, key: KEY });
    first.children[0]?.emit("exit", 0, null);
    await first.supervisor.wait();
    await expect(first.supervisor.quiesceAgent()).resolves.toMatchObject({ kind: "ok" });
    expect(first.children[1]?.kills).toEqual(["SIGKILL"]);
    await expect(first.supervisor.quiesceAgent()).resolves.toMatchObject({ kind: "ok" });

    const second = await withAgent();
    await second.supervisor.startBrowser({ port: 41000, key: KEY });
    second.supervisor.close();
    expect(second.children[1]?.kills).toEqual(["SIGKILL"]);
  });

  it("reports a spawn that failed and forgets it, and a home it could not make", async () => {
    const { supervisor } = await withAgent(localOptions(), true);
    await expect(supervisor.startBrowser({ port: 41000, key: KEY })).resolves.toEqual({
      kind: "failed",
      detail: "ENOENT",
    });
    const options = localOptions();
    // A home beneath a plain file cannot be made.
    const file = join(options.attachmentsRoot, "..", "file");
    writeFileSync(file, "");
    const blocked = await withAgent({
      ...options,
      browser: {
        ...(options.browser as NonNullable<LocalSupervisorOptions["browser"]>),
        home: join(file, "home"),
      },
    });
    await expect(blocked.supervisor.startBrowser({ port: 41000, key: KEY })).resolves.toMatchObject(
      {
        kind: "failed",
      },
    );
  });
});
