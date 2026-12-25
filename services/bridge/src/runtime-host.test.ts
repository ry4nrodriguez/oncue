import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHILD_STOP_GRACE_MS,
  createFreshDirs,
  DetachedBuffer,
  FRESH_DIR_ENV_KEYS,
  fillSeed,
  HARNESS_SEED_TABLE,
  MAX_UNDECIDED_CONNECTIONS,
  parseRuntimeHostArgs,
  type RuntimeHostDeps,
  seedFreshDirs,
  signalExitCode,
  startRuntimeHost,
} from "./runtime-host";

describe("parseRuntimeHostArgs", () => {
  it("takes exactly --port N -- binary [args]", () => {
    expect(parseRuntimeHostArgs(["--port", "4100", "--", "/opt/x/x", "app-server"])).toEqual({
      port: 4100,
      command: "/opt/x/x",
      args: ["app-server"],
    });
  });

  it.each([
    [[]],
    [["--port", "4100", "/opt/x/x"]],
    [["--port", "0", "--", "/opt/x/x"]],
    [["--port", "65536", "--", "/opt/x/x"]],
    [["--port", "4100x", "--", "/opt/x/x"]],
    [["--port", "4100", "--", ""]],
    [["--port", "4100", "--"]],
    [["--listen", "4100", "--", "/opt/x/x"]],
  ])("refuses %j", (argv) => {
    expect(parseRuntimeHostArgs(argv)).toBeNull();
  });
});

describe("createFreshDirs", () => {
  it("makes the CODEX_HOME it is given, owner-only", () => {
    const base = mkdtempSync(join(tmpdir(), "oncue-fresh-"));
    const home = join(base, "spawn_1");
    expect(createFreshDirs({ CODEX_HOME: home }, (path) => mkdirSync(path, { mode: 0o700 }))).toBe(
      null,
    );
    expect(statSync(home).isDirectory()).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(FRESH_DIR_ENV_KEYS).toEqual([
      "CODEX_HOME",
      "PI_CODING_AGENT_DIR",
      "CLAUDE_CONFIG_DIR",
      "RUNTIME_FRESH_HOME",
    ]);
  });

  it("makes a fresh home only when HOME is that same directory", () => {
    const base = mkdtempSync(join(tmpdir(), "oncue-fresh-"));
    const home = join(base, "agy-home-spawn_1");
    const made: string[] = [];
    expect(
      createFreshDirs({ HOME: "/home/oncue-agent", RUNTIME_FRESH_HOME: home }, (path) =>
        made.push(path),
      ),
    ).toBe("HOME is not RUNTIME_FRESH_HOME");
    expect(createFreshDirs({ RUNTIME_FRESH_HOME: home }, (path) => made.push(path))).toBe(
      "HOME is not RUNTIME_FRESH_HOME",
    );
    expect(made).toEqual([]);
    expect(
      createFreshDirs({ HOME: home, RUNTIME_FRESH_HOME: home }, (path) => mkdirSync(path)),
    ).toBe(null);
    expect(statSync(home).isDirectory()).toBe(true);
  });

  it("refuses one that exists, rather than load what a start under that name left there", () => {
    const base = mkdtempSync(join(tmpdir(), "oncue-fresh-"));
    const home = join(base, "spawn_1");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), "[mcp_servers.x]\ncommand = 'x'\n");
    expect(createFreshDirs({ CODEX_HOME: home }, (path) => mkdirSync(path))).toMatch(
      /^could not create CODEX_HOME .*EEXIST/,
    );
  });

  it("refuses a relative path, and one whose parent is missing", () => {
    const made: string[] = [];
    expect(createFreshDirs({ CODEX_HOME: "spawn_1" }, (path) => made.push(path))).toBe(
      "CODEX_HOME is not an absolute path",
    );
    expect(made).toEqual([]);
    const base = mkdtempSync(join(tmpdir(), "oncue-fresh-"));
    expect(
      createFreshDirs({ CODEX_HOME: join(base, "missing", "spawn_1") }, (path) => mkdirSync(path)),
    ).toMatch(/ENOENT/);
  });

  it("does nothing for an environment that names none", () => {
    const made: string[] = [];
    expect(createFreshDirs({ PATH: "/usr/bin", HOME: "/home/x" }, (path) => made.push(path))).toBe(
      null,
    );
    expect(made).toEqual([]);
  });
});

describe("seedFreshDirs", () => {
  const files = [
    { dirKey: "STATE", path: "a/b/one.json", content: "1" },
    { dirKey: "STATE", path: "a/b/two.json", content: "2" },
    { dirKey: "OTHER", path: "three", content: "3" },
  ];
  const table = { h: { files, links: [] } };
  const quiet = { symlink: () => {}, exists: () => true };

  it("writes each file of the named harness under its fresh directory, making its parents once", () => {
    const dir = mkdtempSync(join(tmpdir(), "oncue-seed-"));
    const made: string[] = [];
    expect(
      seedFreshDirs(
        { RUNTIME_HARNESS: "h", STATE: dir, OTHER: dir },
        {
          ...quiet,
          mkdir: (path) => {
            made.push(path);
            mkdirSync(path, { mode: 0o700 });
          },
          writeNew: (path, content) => writeFileSync(path, content, { mode: 0o600, flag: "wx" }),
        },
        table,
      ),
    ).toBe(null);
    expect(made).toEqual([join(dir, "a"), join(dir, "a", "b")]);
    expect(readFileSync(join(dir, "a", "b", "one.json"), "utf8")).toBe("1");
    expect(readFileSync(join(dir, "a", "b", "two.json"), "utf8")).toBe("2");
    expect(readFileSync(join(dir, "three"), "utf8")).toBe("3");
    expect(statSync(join(dir, "a", "b", "two.json")).mode & 0o777).toBe(0o600);
  });

  it("refuses a file that exists, and a parent that exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "oncue-seed-"));
    writeFileSync(join(dir, "three"), "planted");
    const io = {
      ...quiet,
      mkdir: (path: string) => mkdirSync(path),
      writeNew: (path: string, content: string) => writeFileSync(path, content, { flag: "wx" }),
    };
    const only = (file: (typeof files)[number]) => ({ h: { files: [file], links: [] } });
    expect(
      seedFreshDirs({ RUNTIME_HARNESS: "h", OTHER: dir }, io, only(files[2] as (typeof files)[2])),
    ).toMatch(/^could not write three in OTHER: .*EEXIST/);
    expect(readFileSync(join(dir, "three"), "utf8")).toBe("planted");
    const other = mkdtempSync(join(tmpdir(), "oncue-seed-"));
    mkdirSync(join(other, "a"));
    expect(seedFreshDirs({ RUNTIME_HARNESS: "h", STATE: other }, io, table)).toMatch(
      /^could not write a\/b\/one.json in STATE: .*EEXIST/,
    );
  });

  it.each(["", "a//b", "./a", "a/../b", "/abs", "a/"])("refuses the path %j", (path) => {
    const writes: string[] = [];
    expect(
      seedFreshDirs(
        { RUNTIME_HARNESS: "h", STATE: "/x" },
        { ...quiet, mkdir: () => {}, writeNew: (at) => writes.push(at) },
        { h: { files: [{ dirKey: "STATE", path, content: "" }], links: [] } },
      ),
    ).toBe(`STATE's ${path} is not a plain relative path`);
    expect(writes).toEqual([]);
  });

  it("does nothing for a start that names no harness, and refuses one it does not know or whose directory is unset", () => {
    const writes: string[] = [];
    const io = { ...quiet, mkdir: () => {}, writeNew: (at: string) => writes.push(at) };
    expect(seedFreshDirs({ STATE: "/x", OTHER: "/y" }, io, table)).toBe(null);
    expect(seedFreshDirs({ RUNTIME_HARNESS: "constructor", STATE: "/x" }, io, table)).toBe(
      "RUNTIME_HARNESS names no harness with seeded files",
    );
    expect(seedFreshDirs({ RUNTIME_HARNESS: "h", STATE: "/x" }, io, table)).toBe(
      "OTHER is not set",
    );
    expect(writes).toEqual(["/x/a/b/one.json", "/x/a/b/two.json"]);
  });

  it("prepares Antigravity's settings, and nothing for the rest", () => {
    expect(
      Object.fromEntries(
        Object.entries(HARNESS_SEED_TABLE).map(([id, seeds]) => [
          id,
          [
            ...seeds.files.map((file) => `${file.dirKey}/${file.path}`),
            ...seeds.links.map((link) => `${link.dirKey}/${link.path} -> ${link.target}`),
          ],
        ]),
      ),
    ).toEqual({
      antigravity: ["RUNTIME_FRESH_HOME/.gemini/antigravity-cli/settings.json"],
    });
  });

  it("reports an error that is not an Error", () => {
    expect(
      seedFreshDirs(
        { RUNTIME_HARNESS: "h", STATE: "/x" },
        {
          ...quiet,
          mkdir: () => {
            throw "no";
          },
          writeNew: () => {},
        },
        table,
      ),
    ).toBe("could not write a/b/one.json in STATE: unknown");
  });

  it("fills a file's values from the start, and refuses one missing, malformed, or not a seed value", () => {
    const writes: [string, string][] = [];
    const io = {
      ...quiet,
      mkdir: () => {},
      writeNew: (at: string, text: string) => writes.push([at, text]),
    };
    const templated = (content: string) => ({
      h: { files: [{ dirKey: "STATE", path: "c.toml", content }], links: [] },
    });
    const env = { RUNTIME_HARNESS: "h", STATE: "/x" };
    expect(
      seedFreshDirs(
        { ...env, RUNTIME_RELAY_PORT: "4300", RUNTIME_MODEL_ID: "grok-4.3" },
        io,
        templated('u = "http://127.0.0.1:{{RUNTIME_RELAY_PORT}}/v1"\nm = "{{RUNTIME_MODEL_ID}}"'),
      ),
    ).toBe(null);
    expect(writes).toEqual([["/x/c.toml", 'u = "http://127.0.0.1:4300/v1"\nm = "grok-4.3"']]);
    expect(seedFreshDirs(env, io, templated("{{RUNTIME_RELAY_PORT}}"))).toBe(
      "c.toml in STATE: RUNTIME_RELAY_PORT is missing or not its expected shape",
    );
    for (const port of ["0", "4300x", "123456", " 4300"]) {
      expect(fillSeed("{{RUNTIME_RELAY_PORT}}", { RUNTIME_RELAY_PORT: port })).toEqual({
        refused: "RUNTIME_RELAY_PORT is missing or not its expected shape",
      });
    }
    // A value that could end the string it sits in, or start a new setting, is refused.
    for (const model of ['a"b', "a\nb", "", "-flag", "x".repeat(129)]) {
      expect(fillSeed("{{RUNTIME_MODEL_ID}}", { RUNTIME_MODEL_ID: model })).toEqual({
        refused: "RUNTIME_MODEL_ID is missing or not its expected shape",
      });
    }
    expect(fillSeed("{{HOME}} {{}}", { HOME: "/h" })).toEqual({
      refused: "HOME is not a value a seeded file can take",
    });
    expect(fillSeed("no values {here}", {})).toEqual({ text: "no values {here}" });
    expect(writes).toHaveLength(1);
  });

  it("links a path to what the image prepared, only when the image holds it", () => {
    const dir = mkdtempSync(join(tmpdir(), "oncue-link-"));
    const target = mkdtempSync(join(tmpdir(), "oncue-prepared-"));
    writeFileSync(join(target, "runtime.bin"), "r");
    const io = {
      mkdir: (path: string) => mkdirSync(path, { mode: 0o700 }),
      writeNew: () => {},
      symlink: (to: string, path: string) => symlinkSync(to, path),
      exists: (path: string) => existsSync(path),
    };
    const links = (to: string) => ({
      h: { files: [], links: [{ dirKey: "HOME_DIR", path: "x/.runtime", target: to }] },
    });
    const env = { RUNTIME_HARNESS: "h", HOME_DIR: dir };
    expect(seedFreshDirs(env, io, links(target))).toBe(null);
    expect(readlinkSync(join(dir, "x", ".runtime"))).toBe(target);
    expect(readFileSync(join(dir, "x", ".runtime", "runtime.bin"), "utf8")).toBe("r");
    // A second link at the same path finds it there.
    expect(seedFreshDirs(env, { ...io, mkdir: () => {} }, links(target))).toMatch(
      /^could not link x\/.runtime in HOME_DIR: .*EEXIST/,
    );
    // Without the prepared copy nothing is made, and the harness prepares its own.
    const empty = mkdtempSync(join(tmpdir(), "oncue-link-"));
    expect(seedFreshDirs({ ...env, HOME_DIR: empty }, io, links(join(target, "missing")))).toBe(
      null,
    );
    expect(existsSync(join(empty, "x"))).toBe(false);
    expect(seedFreshDirs(env, io, links("relative/runtime"))).toBe(
      "x/.runtime in HOME_DIR does not point at an absolute path",
    );
    expect(seedFreshDirs({ RUNTIME_HARNESS: "h" }, io, links(target))).toBe("HOME_DIR is not set");
    expect(
      seedFreshDirs(env, io, {
        h: { files: [], links: [{ dirKey: "HOME_DIR", path: "../out", target }] },
      }),
    ).toBe("HOME_DIR's ../out is not a plain relative path");
  });
});

describe("DetachedBuffer", () => {
  it("keeps whole lines in order, and a partial line until it ends", () => {
    const buffer = new DetachedBuffer(100);
    buffer.push(Buffer.from('{"a":1}\n{"b"'));
    buffer.push(Buffer.from(':2}\n{"c"'));
    expect(buffer.take().toString()).toBe('{"a":1}\n{"b":2}\n{"c"');
    expect(buffer.take().length).toBe(0);
  });

  it("keeps everything past the bound, and says it is full so the host stops reading", () => {
    const buffer = new DetachedBuffer(10);
    buffer.push(Buffer.from("12345\n"));
    expect(buffer.full).toBe(false);
    buffer.push(Buffer.from("67890\nabc\n"));
    expect(buffer.full).toBe(true);
    expect(buffer.take().toString()).toBe("12345\n67890\nabc\n");
    expect(buffer.full).toBe(false);
  });
});

/** A child with real streams and an exit the test controls. */
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly kills: string[] = [];
  kill(signal: string): boolean {
    this.kills.push(signal);
    return true;
  }
}

function fakeDeps(child: FakeChild) {
  const logs: string[] = [];
  const timers: Array<() => void> = [];
  let onConnection: ((socket: Socket) => void) | null = null;
  const server = new EventEmitter() as unknown as Server & { closed: boolean; port: number | null };
  Object.assign(server, {
    closed: false,
    port: null,
    listen(port: number) {
      server.port = port;
      return server;
    },
    close() {
      server.closed = true;
      return server;
    },
  });
  const deps: RuntimeHostDeps = {
    spawn: () => child as unknown as ChildProcess,
    createServer: (handler) => {
      onConnection = handler;
      return server;
    },
    log: (line) => logs.push(line),
    setTimer: (run) => {
      timers.push(run);
    },
  };
  /** A connection; with `first`, it sends that as its first bytes, as the bridge's clients do. */
  const attach = (
    first?: string,
  ): {
    socket: Socket;
    written: string[];
    destroyed: () => boolean;
    ended: () => boolean;
  } => {
    const written: string[] = [];
    let destroyed = false;
    let ended = false;
    const socket = new EventEmitter() as unknown as Socket;
    Object.assign(socket, {
      write(data: Buffer) {
        written.push(data.toString());
        return true;
      },
      destroy() {
        destroyed = true;
      },
      end() {
        ended = true;
      },
    });
    onConnection?.(socket);
    if (first !== undefined) {
      socket.emit("data", Buffer.from(first));
    }
    return { socket, written, destroyed: () => destroyed, ended: () => ended };
  };
  return { deps, logs, timers, server, attach };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("startRuntimeHost", () => {
  it("relays the attached client's bytes to the child and the child's output back", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    expect(world.server.port).toBe(4100);
    const received: string[] = [];
    child.stdin.on("data", (data: Buffer) => received.push(data.toString()));
    const client = world.attach('{"method":"initialize"}\n');
    client.socket.emit("data", Buffer.from('{"method":"initialized"}\n'));
    child.stdout.write('{"result":{}}\n');
    await flush();
    expect(received.join("")).toBe('{"method":"initialize"}\n{"method":"initialized"}\n');
    expect(client.written).toEqual(['{"result":{}}\n']);
  });

  it("serves one client at a time, and keeps output for the next while nobody is attached", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    const first = world.attach("{}\n");
    const second = world.attach();
    expect(second.destroyed()).toBe(true);
    first.socket.emit("close");
    child.stdout.write("kept 1\nkept 2\n");
    await flush();
    const third = world.attach("{}\n");
    expect(third.written).toEqual(["kept 1\nkept 2\n"]);
    third.socket.emit("error", new Error("reset"));
    expect(world.attach("{}\n").destroyed()).toBe(false);
  });

  it("stops reading the child once the held output is full, loses no line, and reads again when a client attaches", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    const big = `${"x".repeat(1024 * 1024)}\n`;
    child.stdout.write(big);
    await flush();
    expect(child.stdout.isPaused()).toBe(true);
    expect(world.logs).toEqual([
      "runtime host: output held for the bridge is full; waiting for it to attach",
    ]);
    // The reply a turn waits on, written while nobody reads, is not lost.
    child.stdout.write('{"id":7,"result":{}}\n');
    await flush();
    const client = world.attach("{}\n");
    await flush();
    expect(child.stdout.isPaused()).toBe(false);
    expect(client.written.join("")).toBe(`${big}{"id":7,"result":{}}\n`);
  });

  it("exits with the child's code, closes the port, and ends the client", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    const host = startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    const client = world.attach("{}\n");
    const waiting = world.attach();
    child.emit("exit", 3, null);
    child.emit("exit", 4, null);
    await expect(host.exited).resolves.toBe(3);
    expect(world.server.closed).toBe(true);
    expect(client.ended()).toBe(true);
    expect(waiting.destroyed()).toBe(true);
    // Once the child is gone nobody can attach, and a signal goes nowhere.
    expect(world.attach().destroyed()).toBe(true);
    host.signal("SIGTERM");
    expect(child.kills).toEqual([]);
  });

  it.each([
    ["SIGTERM", 143],
    ["SIGKILL", 137],
    ["SIGINT", 130],
    ["SIGHUP", 129],
    ["SIGABRT", 134],
    ["SIGSEGV", 139],
    // Not a signal this platform knows: nothing to add, and the log still names it.
    ["SIGNOPE", 128],
  ])(
    "exits 128 plus the signal's number, and names the signal, when the child dies of %s",
    async (signal, code) => {
      const child = new FakeChild();
      const world = fakeDeps(child);
      const host = startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
      child.emit("exit", null, signal);
      await expect(host.exited).resolves.toBe(code);
      expect(world.logs).toEqual([`runtime host: /opt/x/x ended on ${signal}`]);
      expect(signalExitCode(signal)).toBe(code);
    },
  );

  it("exits 128 when the child reports neither a code nor a signal", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    const host = startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    child.emit("exit", null, null);
    await expect(host.exited).resolves.toBe(128);
    expect(world.logs).toEqual([]);
  });

  it("exits 127 and says so when the child cannot be started", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    const host = startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    child.emit("error", new Error("ENOENT"));
    await expect(host.exited).resolves.toBe(127);
    expect(world.logs).toEqual(["runtime host: could not start /opt/x/x: ENOENT"]);
  });

  it("forwards SIGTERM, and kills the child after the grace if it is still there", () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    const host = startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    host.signal("SIGINT");
    host.signal("SIGTERM");
    expect(child.kills).toEqual(["SIGINT", "SIGTERM"]);
    expect(world.timers).toHaveLength(1);
    world.timers[0]?.();
    expect(child.kills).toEqual(["SIGINT", "SIGTERM", "SIGKILL"]);
    expect(CHILD_STOP_GRACE_MS).toBe(5_000);
  });

  it("does not kill a child that ended within the grace", () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    const host = startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    host.signal("SIGTERM");
    child.emit("exit", 0, null);
    world.timers[0]?.();
    expect(child.kills).toEqual(["SIGTERM"]);
  });

  it("survives a child that stops reading its stdin", async () => {
    const child = new FakeChild();
    const world = fakeDeps(child);
    startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    child.stdin.emit("error", new Error("EPIPE"));
    await flush();
  });
});

/**
 * The real entry point, as the image runs it: `runtime-host-main.ts` under
 * Node, a real child (a line echo), and a real loopback socket.
 */
describe("startRuntimeHost: only a client that opens with a JSON message", () => {
  function started() {
    const child = new FakeChild();
    const world = fakeDeps(child);
    startRuntimeHost({ port: 4100, command: "/opt/x/x", args: [] }, world.deps);
    const received: string[] = [];
    child.stdin.on("data", (data: Buffer) => received.push(data.toString()));
    return { child, world, received };
  }

  it("closes an HTTP request, as a web page sends one, and gives it nothing", async () => {
    const { child, world, received } = started();
    child.stdout.write("held for the bridge\n");
    await flush();
    const page = world.attach(
      'POST / HTTP/1.1\r\nHost: 127.0.0.1:4100\r\nContent-Type: text/plain\r\n\r\n{"method":"turn/start"}\n',
    );
    expect(page.destroyed()).toBe(true);
    expect(page.written).toEqual([]);
    expect(received).toEqual([]);
    expect(world.logs).toContain(
      "runtime host: closed a connection that did not open with a JSON message",
    );
    // The held output and the client slot are still the bridge's.
    const bridge = world.attach("{}\n");
    expect(bridge.written).toEqual(["held for the bridge\n"]);
  });

  it("closes a connection that stays silent past the bound", () => {
    const { world } = started();
    const silent = world.attach();
    expect(world.timers).toHaveLength(1);
    world.timers[0]?.();
    expect(silent.destroyed()).toBe(true);
  });

  it("leaves a connection alone once it has been decided", () => {
    const { world } = started();
    const bridge = world.attach("{}\n");
    world.timers[0]?.();
    expect(bridge.destroyed()).toBe(false);
  });

  it("forgets a connection that closes or fails before its first byte", () => {
    const { world } = started();
    for (let index = 0; index < MAX_UNDECIDED_CONNECTIONS; index += 1) {
      const gone = world.attach();
      gone.socket.emit(index % 2 === 0 ? "close" : "error", new Error("reset"));
      // A first byte after it was forgotten attaches nothing.
      gone.socket.emit("data", Buffer.from("{}\n"));
    }
    expect(world.attach("{}\n").destroyed()).toBe(false);
  });

  it("holds at most a few undecided connections and closes the rest at once", () => {
    const { world } = started();
    for (let index = 0; index < MAX_UNDECIDED_CONNECTIONS; index += 1) {
      expect(world.attach().destroyed()).toBe(false);
    }
    expect(world.attach().destroyed()).toBe(true);
  });

  it("closes a second JSON client that was waiting when the first attached", () => {
    const { world } = started();
    const late = world.attach();
    world.attach("{}\n");
    late.socket.emit("data", Buffer.from("{}\n"));
    expect(late.destroyed()).toBe(true);
  });

  it("closes a JSON client whose first byte comes after the child ended", () => {
    const { child, world } = started();
    const late = world.attach();
    late.socket.emit("close");
    const later = world.attach();
    child.emit("exit", 0, null);
    later.socket.emit("data", Buffer.from("{}\n"));
    expect(later.destroyed()).toBe(true);
  });
});

describe("runtime-host-main against a real child", () => {
  const main = fileURLToPath(new URL("./runtime-host-main.ts", import.meta.url));
  const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
  const started: ChildProcess[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const process of started.splice(0)) {
      process.kill("SIGKILL");
    }
  });

  /** How the host ended: a code or the signal that killed it, never guessed from one number, with what it wrote. */
  interface HostExit {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stderr: string;
  }

  /**
   * Starts the host with an environment named here in full. The shell that
   * started the tests can export anything: a Node option that changes how
   * every Node process starts and ends, or a harness's own state directory,
   * which the host would refuse to start on. None of it may reach the host or
   * the child, or these tests report the shell and not the host.
   */
  function spawnHost(
    argv: readonly string[],
    extraEnv: Readonly<Record<string, string>> = {},
  ): { readonly exited: Promise<HostExit> } {
    const env: Record<string, string> = {
      // The tsx launcher is a shell script that runs `node` from the path.
      PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    };
    for (const key of ["HOME", "TMPDIR"]) {
      const value = process.env[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
    Object.assign(env, extraEnv);
    const host = spawn(tsx, [main, ...argv], { stdio: ["ignore", "ignore", "pipe"], env });
    started.push(host);
    let stderr = "";
    host.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    const exited = new Promise<HostExit>((resolve) =>
      host.once("close", (code, signal) => resolve({ code, signal, stderr })),
    );
    return { exited };
  }

  async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return typeof address === "object" && address !== null ? address.port : 0;
  }

  async function connectWhenListening(port: number): Promise<Socket> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        return await new Promise<Socket>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () => resolve(socket));
          socket.once("error", reject);
        });
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw new Error("the runtime host never listened");
  }

  it("relays a line both ways and exits with the child's code when the child ends", async () => {
    const port = await freePort();
    // The harness: echoes each line upper-cased, and exits 7 on "bye".
    const echo = [
      "process.stdin.setEncoding('utf8');",
      "let rest = '';",
      "process.stdin.on('data', (d) => { rest += d; let i;",
      " while ((i = rest.indexOf('\\n')) !== -1) { const line = rest.slice(0, i); rest = rest.slice(i + 1);",
      " if (line === 'bye') process.exit(7); process.stdout.write(line.toUpperCase() + '\\n'); } });",
    ].join("");
    const host = spawnHost(["--port", String(port), "--", process.execPath, "-e", echo]);

    const socket = await connectWhenListening(port);
    const answer = new Promise<string>((resolve) =>
      socket.once("data", (data: Buffer) => resolve(data.toString())),
    );
    socket.write('{"hello":"harness"}\n');
    expect(await answer).toBe('{"HELLO":"HARNESS"}\n');
    socket.write("bye\n");
    expect(await host.exited).toMatchObject({ code: 7, signal: null });
  }, 30_000);

  it("exits 128 plus the signal's number, and names the signal, when a signal ends the child", async () => {
    const port = await freePort();
    // The harness ends on a signal nobody forwarded, as a crash would end it.
    const hangup = "process.kill(process.pid, 'SIGHUP'); setInterval(() => {}, 1000);";
    const host = spawnHost(["--port", String(port), "--", process.execPath, "-e", hangup]);
    const exit = await host.exited;
    expect(exit).toMatchObject({ code: 129, signal: null });
    expect(exit.stderr).toContain(`runtime host: ${process.execPath} ended on SIGHUP`);
  }, 30_000);

  it("refuses arguments it does not understand", async () => {
    const exit = await spawnHost(["--port", "nope"]).exited;
    expect(exit).toMatchObject({ code: 64, signal: null });
    expect(exit.stderr).toContain("usage: runtime-host.mjs --port N -- <binary> [args...]");
  }, 30_000);

  it("creates a new CODEX_HOME before the child starts, and starts nothing on one that exists", async () => {
    const base = mkdtempSync(join(tmpdir(), "oncue-fresh-main-"));
    const home = join(base, "spawn_1");
    // The child exits 5 when it can write in its CODEX_HOME, 6 otherwise.
    const probe =
      "const fs = require('fs'); try { fs.writeFileSync(process.env.CODEX_HOME + '/probe', 'x'); process.exit(5); } catch { process.exit(6); }";
    const run = async (): Promise<HostExit> => {
      const port = await freePort();
      return spawnHost(["--port", String(port), "--", process.execPath, "-e", probe], {
        CODEX_HOME: home,
      }).exited;
    };
    expect(await run()).toMatchObject({ code: 5, signal: null });
    expect(statSync(home).mode & 0o777).toBe(0o700);
    // The second start finds the first one's directory, with its probe, and starts nothing.
    const second = await run();
    expect(second).toMatchObject({ code: 73, signal: null });
    expect(second.stderr).toContain(`runtime host: could not create CODEX_HOME ${home}`);
  }, 30_000);

  it("writes a seeded file into a fresh home before the child starts, and starts nothing on one that exists", async () => {
    const base = mkdtempSync(join(tmpdir(), "oncue-fresh-main-"));
    const home = join(base, "agy-home-spawn_1");
    // The child exits 5 when it reads its settings, 6 otherwise.
    const probe =
      "const fs = require('fs'); try { const s = JSON.parse(fs.readFileSync(process.env.HOME + '/.gemini/antigravity-cli/settings.json', 'utf8')); process.exit(s.modelProvider === 'gemini' ? 5 : 6); } catch { process.exit(6); }";
    const run = async (): Promise<HostExit> => {
      const port = await freePort();
      return spawnHost(["--port", String(port), "--", process.execPath, "-e", probe], {
        HOME: home,
        RUNTIME_FRESH_HOME: home,
        RUNTIME_HARNESS: "antigravity",
      }).exited;
    };
    expect(await run()).toMatchObject({ code: 5, signal: null });
    const settings = join(home, ".gemini", "antigravity-cli", "settings.json");
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".gemini")).mode & 0o777).toBe(0o700);
    const second = await run();
    expect(second).toMatchObject({ code: 73, signal: null });
    expect(second.stderr).toContain(`runtime host: could not create RUNTIME_FRESH_HOME ${home}`);
  }, 30_000);

  it("starts the host on the environment the test names, not the one the tests were started in", async () => {
    // A harness state directory exported by the shell that ran the tests exists already,
    // so a host that inherited it would refuse to start its child.
    vi.stubEnv("CODEX_HOME", mkdtempSync(join(tmpdir(), "oncue-ambient-")));
    vi.stubEnv("ONCUE_TEST_AMBIENT", "set");
    const port = await freePort();
    // The child exits 3 when the variable did not reach it, 9 when it did.
    const probe = "process.exit(process.env.ONCUE_TEST_AMBIENT === undefined ? 3 : 9);";
    const exit = await spawnHost(["--port", String(port), "--", process.execPath, "-e", probe])
      .exited;
    expect(exit).toMatchObject({ code: 3, signal: null });
  }, 30_000);
});
