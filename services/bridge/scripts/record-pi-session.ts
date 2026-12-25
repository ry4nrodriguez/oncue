/**
 * Records one Pi RPC session into `fixtures/pi-session-recorded.jsonl`: every
 * line in both directions, in order, with marker lines naming each phase. The
 * Pi adapter's parser is built from Pi's documentation
 * (`fixtures/pi-rpc-docs-derived.jsonl`); this recording checks it against
 * Pi's own wire.
 *
 * It drives a real Pi against a scripted model (`messages-stub.ts`): no key,
 * no model credit, no network beyond loopback. Pi starts as the supervisor
 * starts it, under the runtime host with `plannedPiSpawn`'s argv and
 * environment and OnCue's built extension (`pnpm --filter @oncue/bridge
 * build` first), in a temporary work tree and home, with its configuration
 * directory new for the start as the runtime host makes it. It starts a coding
 * agent on the machine, so a person runs it:
 *
 *   ONCUE_RECORD_PI_BIN=/path/to/pi pnpm --filter @oncue/bridge exec tsx scripts/record-pi-session.ts
 */

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type LineChannel, nodeLineChannel } from "../src/codex-client";
import type { RuntimeEvent } from "../src/normalize";
import { agentTmpDir } from "../src/opencode";
import { piStateDir, plannedPiSpawn } from "../src/pi";
import { createPiClient } from "../src/pi-client";
import { startToolServer } from "../src/tool-server";
import { startMessagesStub } from "./messages-stub";

const PI_BIN = process.env.ONCUE_RECORD_PI_BIN;
if (PI_BIN === undefined) {
  throw new Error("set ONCUE_RECORD_PI_BIN to a pi binary");
}
const OUT_DIR = fileURLToPath(new URL("../fixtures/", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const HOST = fileURLToPath(new URL("../src/runtime-host-main.ts", import.meta.url));
const EXTENSION = fileURLToPath(new URL("../dist/pi-extension.mjs", import.meta.url));
const PORT = 4793;
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" } as const;
const MODEL_SPEC = {
  name: "Claude Sonnet 4.5",
  contextWindow: 200_000,
  maxOutput: 64_000,
  effortLevels: ["low", "medium", "high"],
  imageInput: true,
} as const;

interface Line {
  readonly at: string;
  readonly dir?: "in" | "out";
  readonly message?: unknown;
  readonly marker?: { readonly phase: string; readonly note: string };
}

const recorded: Line[] = [];
const now = (): string => new Date().toISOString();
const mark = (phase: string, note: string): void => {
  recorded.push({ at: now(), marker: { phase, note } });
  process.stdout.write(`[${phase}] ${note}\n`);
};

const stub = await startMessagesStub();
const tools = await startToolServer({
  onPropose: () => {},
  onDescribe: () => {},
  onCommit: async () => ({ text: "Committed.", isError: false }),
  secretAnswer: (name) => ({ text: `${name} is in a file only you can read.`, isError: false }),
});
const work = realpathSync(mkdtempSync(join(tmpdir(), "oncue-pi-w-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "oncue-pi-h-")));
// The agent's temporary directory, which the image makes; Pi's configuration directory goes inside it.
mkdirSync(agentTmpDir(home), { mode: 0o700 });
const agentDir = piStateDir(home, "record");
writeFileSync(join(work, "README.md"), "# widgets\n");

const plan = plannedPiSpawn({
  port: PORT,
  spawnId: "record",
  relayPort: stub.port,
  toolPort: tools.port,
  model: MODEL,
  modelSpec: MODEL_SPEC,
  binary: PI_BIN,
  cwd: work,
  home,
  hostPaths: { node: TSX, host: HOST },
  extensionPath: EXTENSION,
});
const host = spawn(plan.argv[0] as string, plan.argv.slice(1), {
  cwd: plan.cwd,
  // This Node first, as the image's pinned Node is: Pi's launcher runs whichever `node` it finds.
  env: {
    ...plan.env,
    PATH: `${dirname(process.execPath)}:${plan.env.PATH}:${process.env.PATH ?? ""}`,
  },
  stdio: ["ignore", "ignore", "inherit"],
});
// A run that fails still stops Pi, so the next one does not find its port taken.
process.on("exit", () => host.kill("SIGTERM"));

/** The same channel the bridge uses, with every line copied into the recording. */
async function recordingChannel(port: number): Promise<LineChannel | null> {
  const channel = await nodeLineChannel(port);
  if (channel === null) {
    return null;
  }
  channel.onLine((line) => recorded.push({ at: now(), dir: "in", message: JSON.parse(line) }));
  return {
    ...channel,
    send: (line) => {
      recorded.push({ at: now(), dir: "out", message: JSON.parse(line) });
      channel.send(line);
    },
  };
}

const events: RuntimeEvent[] = [];
const client = createPiClient({
  connect: recordingChannel,
  readFile: () => Promise.reject(new Error("no attachments in the recording")),
});

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!check()) {
    if (Date.now() > deadline) {
      // The last lines say what Pi did instead.
      for (const line of recorded.slice(-12)) {
        process.stderr.write(`${JSON.stringify(line)}\n`);
      }
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

let health = await client.health(PORT);
const started = Date.now();
while (health.kind !== "healthy") {
  if (Date.now() - started > 60_000) {
    throw new Error(`pi never became healthy: ${health.detail}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  health = await client.health(PORT);
}
void client.subscribe(PORT, (event) => events.push(event), new AbortController().signal);
mark("setup", `pi ${health.version} under the runtime host, scripted model, no key`);

let conversation: string | null = null;
async function turn(text: string, effort: "low" | "high" | null = "low"): Promise<void> {
  const from = events.length;
  const outcome = await client.prompt(PORT, {
    conversation,
    title: "OnCue run",
    text,
    model: MODEL,
    effort,
  });
  if (outcome.kind !== "held") {
    throw new Error(outcome.detail);
  }
  conversation = outcome.conversation;
  await until(() => events.slice(from).some((event) => event.kind === "session_idle"), "idle");
}

mark("answer", "a plain answer");
stub.push({ kind: "text", text: "Hello from the scripted model." });
await turn("Say hello.");

mark("edit", "a shell command that writes a file, then an answer");
stub.push(
  { kind: "call", name: "bash", args: { command: "printf ok > health.txt && cat health.txt" } },
  { kind: "text", text: "Wrote health.txt." },
);
await turn("Write health.txt.", "high");

mark("tool", "one of OnCue's tools through the extension");
stub.push(
  { kind: "call", name: "oncue_policy_propose", args: { push: "auto", rationale: "asked" } },
  { kind: "text", text: "Proposed pushing." },
);
await turn("Push this.");

mark("held", "secret_request held by the extension, and the bridge answers after a while");
stub.push(
  { kind: "call", name: "oncue_secret_request", args: { name: "STRIPE_TEST_KEY" } },
  { kind: "text", text: "Thanks." },
);
{
  const from = events.length;
  await client.prompt(PORT, {
    conversation,
    title: "t",
    text: "Ask for the key.",
    model: MODEL,
    effort: null,
  });
  await until(
    () => events.slice(from).some((event) => event.kind === "permission_asked"),
    "the ask",
  );
  const asked = events.slice(from).find((event) => event.kind === "permission_asked");
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  await client.replyHeld(
    PORT,
    asked?.kind === "permission_asked" ? asked.requestId : "",
    "once",
    null,
  );
  await until(() => events.slice(from).some((event) => event.kind === "session_idle"), "idle");
}

mark("interrupt", "a turn that hangs, a second message into it, then an abort");
stub.push({ kind: "hang" });
{
  const from = events.length;
  const before = stub.requests.length;
  await client.prompt(PORT, {
    conversation,
    title: "t",
    text: "Take your time.",
    model: MODEL,
    effort: null,
  });
  await until(() => stub.requests.length > before, "the hanging request");
  await client.prompt(PORT, {
    conversation,
    title: "t",
    text: "Also check the README.",
    model: MODEL,
    effort: null,
  });
  await client.abort(PORT, conversation ?? "");
  await until(() => events.slice(from).some((event) => event.kind === "session_idle"), "idle");
  // Long enough for a message left queued behind the abort to run, if one would.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
}

mark("follow_up", "a new turn after the abort");
stub.push({ kind: "text", text: "Still here." });
await turn("Are you there?");

host.kill("SIGTERM");
await stub.close();
await tools.close();
const agentDirAfter = readdirSync(agentDir);

// Pi names its own install in the system prompt; the image keeps it under `/opt/pi`.
const piBin = realpathSync(PI_BIN);
const piRoot = piBin.slice(0, piBin.indexOf("/node_modules/"));
const scrub = (text: string): string =>
  text
    .split(work)
    .join("/workspace")
    .split(home)
    .join("/home/oncue-agent")
    .split(piRoot)
    .join("/opt/pi")
    .split(hostname())
    .join("sandbox");
const written = `${recorded.map((line) => scrub(JSON.stringify(line))).join("\n")}\n`;
if (
  written.includes(tmpdir()) ||
  written.includes(homedir()) ||
  written.includes(userInfo().username)
) {
  throw new Error("refusing to write: a machine path survived the scrub");
}
writeFileSync(join(OUT_DIR, "pi-session-recorded.jsonl"), written);
writeFileSync(
  join(OUT_DIR, "pi-session-recorded.meta.json"),
  `${JSON.stringify(
    {
      recordedAt: now(),
      piVersion: health.version,
      model: "scripted (scripts/messages-stub.ts); not a real model",
      // What Pi wrote in its configuration directory for the start.
      agentDirAfter,
      requests: stub.requests.map((request) => ({
        method: request.method,
        path: request.path,
        status: request.status,
        scripted: request.scripted,
        headerNames: request.headerNames,
        model: request.body?.model ?? null,
        bodyKeys: request.body === null ? null : Object.keys(request.body).sort(),
        outputConfig: request.body?.output_config ?? null,
        thinking: request.body?.thinking ?? null,
      })),
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`recorded ${recorded.length} lines\n`);
process.exit(0);
