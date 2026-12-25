/**
 * The runtime host (record 02). The supervisor starts the agent with inherited
 * stdio, so the bridge can never read its pipes; a harness that talks over
 * stdin and stdout (Codex's app-server, Pi's RPC mode) runs under this program
 * instead, which the supervisor starts as the agent user and which serves the
 * child's stdin and stdout on one loopback TCP port.
 *
 * A connection becomes the client only once its first byte opens a JSON
 * message, which the bridge's clients always send first. A web page in the
 * sandbox can reach this port too, but a browser can only speak HTTP, whose
 * first byte is a method name's, so a page never gets the child's output or
 * its stdin, nor the one client slot.
 *
 * It holds no credential, so it sits on the agent's side of the Unix-user
 * boundary, as OpenCode's own server does. It serves one client at a time and,
 * while nobody is attached, keeps the child's output up to a bound and then
 * stops reading it until a client attaches. It exits with the child and forwards SIGTERM and SIGINT to it; a
 * SIGKILL closes the child's stdin, which the stdio harnesses treat as end of
 * input.
 */

import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { Server, Socket } from "node:net";
import { constants } from "node:os";
import {
  FRESH_HOME_KEY,
  FRESH_STATE_DIR_KEYS,
  HARNESS_ENV_KEY,
  HARNESS_SEEDS,
  type HarnessSeeds,
  SEED_VALUE_PATTERNS,
} from "@oncue/protocol/harnesses";

/** While nobody is attached, the child's output is kept up to this many bytes, then the child waits. */
export const DETACHED_BUFFER_BYTES = 1024 * 1024;
/** After a forwarded SIGTERM, how long before the child is killed outright. */
export const CHILD_STOP_GRACE_MS = 5_000;
/** How long a connection may stay silent before its first byte decides it. */
export const FIRST_BYTE_TIMEOUT_MS = 5_000;
/** Connections waiting for their first byte at once; more are closed at once. */
export const MAX_UNDECIDED_CONNECTIONS = 4;
/** The first byte of every message the bridge's clients send: each is a JSON object. */
const JSON_OBJECT_START = 0x7b;

export interface RuntimeHostArgs {
  readonly port: number;
  readonly command: string;
  readonly args: readonly string[];
}

/** `--port N -- <binary> [args...]`, exactly; anything else is `null`. */
export function parseRuntimeHostArgs(argv: readonly string[]): RuntimeHostArgs | null {
  const [flag, portText, separator, command, ...args] = argv;
  if (flag !== "--port" || separator !== "--" || command === undefined || command.length === 0) {
    return null;
  }
  if (portText === undefined || !/^[1-9][0-9]{0,4}$/.test(portText)) {
    return null;
  }
  const port = Number(portText);
  return port > 65_535 ? null : { port, command, args };
}

/**
 * State directories a harness loads configuration from, which must be new at
 * every start. The agent can write in them, so one left from an earlier start
 * could change how the next one runs; the host creates each one named in its
 * environment, owner-only, and refuses to start the harness if it exists.
 */
export const FRESH_DIR_ENV_KEYS: readonly string[] = FRESH_STATE_DIR_KEYS;

/**
 * Creates every fresh directory `env` names with `mkdir`, which must fail on
 * one that exists. Returns why it could not, or null.
 */
export function createFreshDirs(
  env: Readonly<Record<string, string | undefined>>,
  mkdir: (path: string) => void,
): string | null {
  const freshHome = env[FRESH_HOME_KEY];
  if (freshHome !== undefined && env.HOME !== freshHome) {
    return `HOME is not ${FRESH_HOME_KEY}`;
  }
  for (const key of FRESH_DIR_ENV_KEYS) {
    const path = env[key];
    if (path === undefined) {
      continue;
    }
    if (!path.startsWith("/")) {
      return `${key} is not an absolute path`;
    }
    try {
      mkdir(path);
    } catch (error) {
      return `could not create ${key} ${path}: ${error instanceof Error ? error.message : "unknown"}`;
    }
  }
  return null;
}

/** Each harness's seeded files and links, by id. */
export const HARNESS_SEED_TABLE: Readonly<Record<string, HarnessSeeds>> = HARNESS_SEEDS;

export interface SeedIo {
  /** Creates one directory, failing if it exists. */
  readonly mkdir: (path: string) => void;
  /** Writes a new file, failing if it exists. */
  readonly writeNew: (path: string, content: string) => void;
  /** Makes `path` a symbolic link to `target`, failing if `path` exists. */
  readonly symlink: (target: string, path: string) => void;
  /** Whether the image holds `path`. */
  readonly exists: (path: string) => boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "unknown";
}

/** A seeded file's text with each `{{KEY}}` filled from `env`, or why it cannot be. */
export function fillSeed(
  content: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly text: string } | { readonly refused: string } {
  let refused: string | null = null;
  const text = content.replace(/\{\{([^{}]*)\}\}/g, (_match, key: string) => {
    const pattern = Object.hasOwn(SEED_VALUE_PATTERNS, key) ? SEED_VALUE_PATTERNS[key] : undefined;
    const value = env[key];
    if (pattern === undefined) {
      refused ??= `${key} is not a value a seeded file can take`;
    } else if (value === undefined || !pattern.test(value)) {
      refused ??= `${key} is missing or not its expected shape`;
    }
    return value ?? "";
  });
  return refused === null ? { text } : { refused };
}

/**
 * Writes the seeded files and makes the links of the harness `env` names
 * under `HARNESS_ENV_KEY`, after `createFreshDirs` made their directories.
 * Parents inside a directory are made here, so every path is new too. A link
 * is made only when the image holds its target; without it the harness
 * prepares that path itself. Returns why it could not, or null.
 */
export function seedFreshDirs(
  env: Readonly<Record<string, string | undefined>>,
  io: SeedIo,
  table: Readonly<Record<string, HarnessSeeds>> = HARNESS_SEED_TABLE,
): string | null {
  const id = env[HARNESS_ENV_KEY];
  if (id === undefined) {
    return null;
  }
  const seeds = Object.hasOwn(table, id) ? table[id] : undefined;
  if (seeds === undefined) {
    return `${HARNESS_ENV_KEY} names no harness with seeded files`;
  }
  const made = new Set<string>();
  // The directory and parts of a path inside it, with its parents made, or why not.
  const prepare = (dirKey: string, path: string): string | { readonly at: string } => {
    const dir = env[dirKey];
    if (dir === undefined) {
      return `${dirKey} is not set`;
    }
    const parts = path.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) {
      return `${dirKey}'s ${path} is not a plain relative path`;
    }
    let at = dir;
    for (const part of parts.slice(0, -1)) {
      at = `${at}/${part}`;
      if (!made.has(at)) {
        io.mkdir(at);
        made.add(at);
      }
    }
    return { at: `${dir}/${path}` };
  };
  for (const file of seeds.files) {
    const filled = fillSeed(file.content, env);
    if ("refused" in filled) {
      return `${file.path} in ${file.dirKey}: ${filled.refused}`;
    }
    try {
      const target = prepare(file.dirKey, file.path);
      if (typeof target === "string") {
        return target;
      }
      io.writeNew(target.at, filled.text);
    } catch (error) {
      return `could not write ${file.path} in ${file.dirKey}: ${errorText(error)}`;
    }
  }
  for (const link of seeds.links) {
    if (!link.target.startsWith("/")) {
      return `${link.path} in ${link.dirKey} does not point at an absolute path`;
    }
    if (!io.exists(link.target)) {
      continue;
    }
    try {
      const target = prepare(link.dirKey, link.path);
      if (typeof target === "string") {
        return target;
      }
      io.symlink(link.target, target.at);
    } catch (error) {
      return `could not link ${link.path} in ${link.dirKey}: ${errorText(error)}`;
    }
  }
  return null;
}

/**
 * The child's output while nobody is attached, kept whole and in order. Past
 * `limit` bytes it reports `full`, and the host stops reading the child, whose
 * writes then wait on the pipe: nothing is dropped, because a lost line can be
 * a JSON-RPC reply a turn waits on forever.
 */
export class DetachedBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly limit: number = DETACHED_BUFFER_BYTES) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }

  get full(): boolean {
    return this.bytes >= this.limit;
  }

  /** Everything kept, in order; the buffer is empty after. */
  take(): Buffer {
    const all = Buffer.concat(this.chunks);
    this.chunks = [];
    this.bytes = 0;
    return all;
  }
}

export interface RuntimeHostDeps {
  readonly spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  readonly createServer: (onConnection: (socket: Socket) => void) => Server;
  readonly log: (line: string) => void;
  readonly setTimer: (run: () => void, ms: number) => void;
}

export interface RuntimeHost {
  /** Resolves with the exit code the host should exit with: the child's, or 128 plus its signal's number. */
  readonly exited: Promise<number>;
  /** Forwards a signal to the child, and kills it after the grace if it was a SIGTERM that did not end it. */
  signal(signal: "SIGTERM" | "SIGINT"): void;
}

/**
 * What a shell reports for a process a signal ended: 128 plus the signal's
 * number, so a crash (139 for SIGSEGV) reads differently from a stop. A name
 * this platform does not know adds nothing.
 */
export function signalExitCode(signal: string): number {
  const numbers: Readonly<Record<string, number | undefined>> = constants.signals;
  return 128 + (numbers[signal] ?? 0);
}

export function startRuntimeHost(args: RuntimeHostArgs, deps: RuntimeHostDeps): RuntimeHost {
  const child = deps.spawn(args.command, args.args, { stdio: ["pipe", "pipe", "inherit"] });
  const detached = new DetachedBuffer();
  let client: Socket | null = null;
  let childExited = false;

  const undecided = new Set<Socket>();

  function attach(socket: Socket, first: Buffer): void {
    client = socket;
    const held = detached.take();
    if (held.length > 0) {
      socket.write(held);
    }
    // Reading resumes once there is someone to hand the output to.
    child.stdout?.resume();
    child.stdin?.write(first);
    socket.on("data", (data: Buffer) => {
      child.stdin?.write(data);
    });
    const detach = (): void => {
      if (client === socket) {
        client = null;
      }
    };
    socket.on("close", detach);
    socket.on("error", detach);
  }

  const server = deps.createServer((socket) => {
    if (client !== null || childExited || undecided.size >= MAX_UNDECIDED_CONNECTIONS) {
      socket.destroy();
      return;
    }
    undecided.add(socket);
    const forget = (): void => {
      undecided.delete(socket);
    };
    socket.once("close", forget);
    socket.once("error", forget);
    deps.setTimer(() => {
      if (undecided.delete(socket)) {
        socket.destroy();
      }
    }, FIRST_BYTE_TIMEOUT_MS);
    socket.once("data", (first: Buffer) => {
      if (!undecided.delete(socket)) {
        return;
      }
      if (first[0] !== JSON_OBJECT_START || client !== null || childExited) {
        if (first[0] !== JSON_OBJECT_START) {
          deps.log("runtime host: closed a connection that did not open with a JSON message");
        }
        socket.destroy();
        return;
      }
      attach(socket, first);
    });
  });
  server.listen(args.port, "127.0.0.1");

  child.stdout?.on("data", (data: Buffer) => {
    if (client !== null) {
      client.write(data);
      return;
    }
    detached.push(data);
    if (detached.full) {
      deps.log("runtime host: output held for the bridge is full; waiting for it to attach");
      child.stdout?.pause();
    }
  });
  // A child that stops reading its stdin must not take the host down with EPIPE.
  child.stdin?.on("error", () => {});

  const exited = new Promise<number>((resolve) => {
    const finish = (code: number): void => {
      if (childExited) {
        return;
      }
      childExited = true;
      server.close();
      client?.end();
      for (const socket of undecided) {
        socket.destroy();
      }
      undecided.clear();
      resolve(code);
    };
    child.once("exit", (code, signal) => {
      if (code !== null) {
        finish(code);
        return;
      }
      if (signal === null) {
        finish(128);
        return;
      }
      // The exit code alone cannot name a signal outside this platform's table.
      deps.log(`runtime host: ${args.command} ended on ${signal}`);
      finish(signalExitCode(signal));
    });
    child.once("error", (error: Error) => {
      deps.log(`runtime host: could not start ${args.command}: ${error.message}`);
      finish(127);
    });
  });

  return {
    exited,
    signal(signal) {
      if (childExited) {
        return;
      }
      child.kill(signal);
      if (signal === "SIGTERM") {
        deps.setTimer(() => {
          if (!childExited) {
            child.kill("SIGKILL");
          }
        }, CHILD_STOP_GRACE_MS);
      }
    },
  };
}
