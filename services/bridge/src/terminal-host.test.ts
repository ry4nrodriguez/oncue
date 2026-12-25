// The relay against the real terminal host through the dev host's supervisor:
// a real pseudo-terminal, a real login shell, real loopback sockets. The
// shell's environment is the one the supervisor names, never the runner's.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BridgeTerminalFrame, parseBridgeTerminalFrame } from "@oncue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalSupervisor } from "./local-supervisor";
import { connectNodeHost, createTerminalRelay, freeTerminalPort } from "./terminal-relay";

const HOST = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "sandbox-controller",
  "sandbox",
  "terminal_host.py",
);

function python(): string | null {
  try {
    return execFileSync("/bin/sh", ["-c", "command -v python3"], {
      env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" },
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the relay and the real terminal host", () => {
  const interpreter = python();
  it.skipIf(interpreter === null)(
    "opens a shell, relays typing and output, and reports the close",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "oncue-terminal-"));
      roots.push(root);
      const workspace = join(root, "workspace");
      mkdirSync(workspace);
      const supervisor = createLocalSupervisor({
        binary: "/bin/sleep",
        workspaceDir: workspace,
        checkOutputDir: join(root, "checks"),
        baseTreeRoot: join(root, "base"),
        secretsDir: join(root, "secrets"),
        attachmentsRoot: join(root, "attachments"),
        terminal: { python: interpreter as string, host: HOST, home: root, path: "/usr/bin:/bin" },
      });
      const agent = await supervisor.startAgent({
        argv: ["/bin/sleep", "60"],
        cwd: workspace,
        env: {},
        uid: 1001,
      });
      expect(agent.kind).toBe("ok");
      const frames: BridgeTerminalFrame[] = [];
      let screen = "";
      const relay = createTerminalRelay({
        supervisor,
        pickPort: freeTerminalPort,
        connectHost: connectNodeHost,
        nowMs: () => Date.now(),
        setTimer: (run, ms) => {
          const handle = setTimeout(run, ms);
          return () => clearTimeout(handle);
        },
        log: () => {},
      });
      relay.linkUp({
        send: (text) => {
          const frame = parseBridgeTerminalFrame(text);
          expect(frame).not.toBeNull();
          if (frame === null) {
            return;
          }
          frames.push(frame);
          if (frame.type === "terminal.output") {
            screen += Buffer.from(frame.data, "base64").toString("utf8");
            // Acknowledged later, as a browser's ack arrives on its own message.
            const offset = frame.offset + Buffer.from(frame.data, "base64").length;
            setTimeout(() => relay.handle({ action: "ack", terminalId: "t1", offset }), 0);
          }
        },
        bufferedAmount: () => 0,
      });
      const until = async (done: () => boolean, withinMs = 10_000): Promise<void> => {
        const deadline = Date.now() + withinMs;
        while (!done()) {
          if (Date.now() > deadline) {
            throw new Error(`timed out; screen ends ${JSON.stringify(screen.slice(-300))}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      relay.handle({ action: "open", terminalId: "t1", rows: 24, cols: 80 });
      await until(() => frames.some((frame) => frame.type === "terminal.started"));
      relay.handle({
        action: "attach",
        terminalId: "t1",
        viewerId: "v1",
        rows: 30,
        cols: 100,
        resumeFrom: null,
      });
      relay.handle({ action: "input", terminalId: "t1", data: "echo relay-$((6*7))\r" });
      await until(() => screen.includes("relay-42"));
      // Asked until it answers: under load the shell can read the size before the attach's resize lands.
      for (let attempt = 0; ; attempt += 1) {
        relay.handle({ action: "input", terminalId: "t1", data: "stty size\r" });
        try {
          await until(() => screen.includes("30 100"), 1_000);
          break;
        } catch (error) {
          if (attempt === 19) {
            throw error;
          }
        }
      }
      relay.handle({ action: "input", terminalId: "t1", data: "pwd\r" });
      await until(() => screen.includes(workspace.split("/").at(-1) as string));
      relay.handle({ action: "close", terminalId: "t1" });
      await until(() => frames.some((frame) => frame.type === "terminal.exited"));
      expect(relay.snapshot()).toBeNull();
      supervisor.close();
    },
    30_000,
  );
});
