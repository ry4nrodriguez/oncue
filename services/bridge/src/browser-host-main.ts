/**
 * The browser host's process (record 02): started by the supervisor as
 * `oncue-browser` with the bridge's loopback port and a one-time key, it dials
 * the bridge, proves itself with the key, and answers one request at a time
 * until the bridge closes the connection, then exits. The key is removed from
 * the environment before Chromium starts, so no page process inherits it.
 */

import { connect } from "node:net";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";
import { startGateProxy } from "./browser-gate";
import { createBrowserHost } from "./browser-host";
import type { HostRequest } from "./browser-wire";
import { BROWSER_EXECUTABLE } from "./supervisor-protocol";

const port = Number(process.env.ONCUE_BROWSER_PORT);
const key = process.env.ONCUE_BROWSER_KEY ?? "";
const executablePath = process.env.ONCUE_BROWSER_EXECUTABLE ?? BROWSER_EXECUTABLE;
delete process.env.ONCUE_BROWSER_KEY;

const log = (line: string) => process.stderr.write(`${line}\n`);

if (!Number.isInteger(port) || port <= 0 || key === "") {
  log("browser host: started without its port and key");
  process.exit(2);
}

const host = createBrowserHost({
  launch: (options) =>
    chromium.launch({
      executablePath: options.executablePath,
      args: [...options.args],
      chromiumSandbox: options.chromiumSandbox,
      headless: true,
    }),
  executablePath,
  startGate: (rules, onRefusal) => startGateProxy({ rules, onRefusal }),
  log,
});

const socket = connect(port, "127.0.0.1", () => {
  socket.write(`${JSON.stringify({ type: "hello", key })}\n`);
});
socket.setNoDelay(true);

async function stop(code: number): Promise<never> {
  await host.close();
  process.exit(code);
}

socket.on("error", () => void stop(1));
socket.on("close", () => void stop(0));

// One at a time: the bridge never sends the next request before this answers.
const lines = createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });
let queue = Promise.resolve();
lines.on("line", (line) => {
  queue = queue.then(async () => {
    let request: HostRequest;
    try {
      request = JSON.parse(line) as HostRequest;
    } catch {
      return;
    }
    const answered = await host.handle(request);
    socket.write(`${JSON.stringify(answered)}\n`);
  });
});
