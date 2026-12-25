// The runtime host's entry point (`dist/runtime-host.mjs`): wires Node's spawn,
// server, and signals to `runtime-host.ts` and exits with the harness's code.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import {
  createFreshDirs,
  parseRuntimeHostArgs,
  seedFreshDirs,
  startRuntimeHost,
} from "./runtime-host";

const args = parseRuntimeHostArgs(process.argv.slice(2));
if (args === null) {
  process.stderr.write("usage: runtime-host.mjs --port N -- <binary> [args...]\n");
  process.exit(64);
}
// Not recursive, so a directory that already exists is an error, not a reuse.
const refused =
  createFreshDirs(process.env, (path) => mkdirSync(path, { mode: 0o700 })) ??
  seedFreshDirs(process.env, {
    mkdir: (path) => mkdirSync(path, { mode: 0o700 }),
    writeNew: (path, content) => writeFileSync(path, content, { mode: 0o600, flag: "wx" }),
    symlink: (target, path) => symlinkSync(target, path),
    exists: (path) => existsSync(path),
  });
if (refused !== null) {
  process.stderr.write(`runtime host: ${refused}\n`);
  process.exit(73);
}
const host = startRuntimeHost(args, {
  spawn: (command, argv, options) => spawn(command, [...argv], options),
  createServer: (onConnection) => createServer(onConnection),
  log: (line) => process.stderr.write(`${line}\n`),
  setTimer: (run, ms) => {
    setTimeout(run, ms).unref();
  },
});
process.on("SIGTERM", () => host.signal("SIGTERM"));
process.on("SIGINT", () => host.signal("SIGINT"));
process.exit(await host.exited);
