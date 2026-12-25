/**
 * Records one Codex app-server session into
 * `fixtures/codex-session-recorded.jsonl`: every JSON-RPC line in both
 * directions, in order, with marker lines naming each phase.
 *
 * It drives a real Codex binary against a scripted model (`responses-stub.ts`):
 * no key, no model credit, no network beyond loopback. Codex starts as the
 * supervisor starts it, under the runtime host with `plannedCodexSpawn`'s argv
 * and environment, in a temporary work tree and an isolated `CODEX_HOME`.
 * Paths, the host name, and installation ids are scrubbed.
 *
 *   ONCUE_RECORD_CODEX_BIN=/path/to/codex pnpm --filter @oncue/bridge exec tsx scripts/record-codex-session.ts
 */

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { plannedCodexSpawn } from "../src/codex";
import { createCodexClient, type LineChannel, nodeLineChannel } from "../src/codex-client";
import type { RuntimeEvent } from "../src/normalize";
import { startResponsesStub } from "./responses-stub";

const CODEX_BIN = process.env.ONCUE_RECORD_CODEX_BIN;
if (CODEX_BIN === undefined) {
  throw new Error("set ONCUE_RECORD_CODEX_BIN to a codex binary");
}
const OUT_DIR = fileURLToPath(new URL("../fixtures/", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const HOST = fileURLToPath(new URL("../src/runtime-host-main.ts", import.meta.url));
const PORT = 4791;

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

const stub = await startResponsesStub();
const work = realpathSync(mkdtempSync(join(tmpdir(), "oncue-record-codex-work-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "oncue-record-codex-home-")));
mkdirSync(join(home, ".codex"), { mode: 0o700 });
execFileSync("git", ["init", "-q", work]);
writeFileSync(join(work, "README.md"), "# widgets\n");

const plan = plannedCodexSpawn({
  port: PORT,
  spawnId: randomUUID(),
  relayPort: stub.port,
  toolPort: 0,
  model: { provider: "openai", modelId: "gpt-6-sol" },
  modelSpec: null,
  binary: CODEX_BIN,
  cwd: work,
  home,
  hostPaths: { node: TSX, host: HOST },
  pathPrefix: "/usr/local/bin",
});
const host = spawn(plan.argv[0] as string, plan.argv.slice(1), {
  cwd: plan.cwd,
  env: { ...plan.env, PATH: `${plan.env.PATH}:${process.env.PATH ?? ""}` },
  stdio: ["ignore", "ignore", "inherit"],
});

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
const client = createCodexClient({
  connect: recordingChannel,
  callTool: async (name) => ({ text: `OnCue ran ${name}.`, isError: false }),
  cwd: work,
});

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

let health = await client.health(PORT);
while (health.kind !== "healthy") {
  await new Promise((resolve) => setTimeout(resolve, 200));
  health = await client.health(PORT);
}
void client.subscribe(PORT, (event) => events.push(event), new AbortController().signal);
mark("setup", `codex ${health.version} under the runtime host, scripted model, no key`);

const model = { provider: "openai", modelId: "gpt-6-sol" } as const;
async function turn(
  conversation: string | null,
  text: string,
  effort: "low" | null,
): Promise<string> {
  const from = events.length;
  const outcome = await client.prompt(PORT, {
    conversation,
    title: "OnCue run",
    text,
    model,
    effort,
  });
  if (outcome.kind !== "held") {
    throw new Error(outcome.detail);
  }
  await until(() => events.slice(from).some((event) => event.kind === "session_idle"), "idle");
  return outcome.conversation;
}

mark("answer", "a plain answer");
stub.push({ kind: "text", text: "Hello from the scripted model." });
const thread = await turn(null, "Say hello.", "low");

mark("edit", "a shell command that writes a file, then an answer");
stub.push(
  { kind: "call", name: "exec_command", args: { cmd: "printf ok > health.txt && cat health.txt" } },
  { kind: "text", text: "Wrote health.txt." },
);
await turn(thread, "Write health.txt.", null);

mark("tool", "one of OnCue's tools, answered by the bridge");
stub.push(
  { kind: "call", name: "oncue_policy_propose", args: { push: "auto", rationale: "asked" } },
  { kind: "text", text: "Proposed pushing." },
);
await turn(thread, "Push this.", null);

mark("held", "secret_request held by the bridge, then allowed");
stub.push(
  { kind: "call", name: "oncue_secret_request", args: { name: "STRIPE_TEST_KEY" } },
  { kind: "text", text: "Thanks." },
);
{
  const from = events.length;
  await client.prompt(PORT, {
    conversation: thread,
    title: "t",
    text: "Ask for the key.",
    model,
    effort: null,
  });
  await until(
    () => events.slice(from).some((event) => event.kind === "permission_asked"),
    "the ask",
  );
  const asked = events.slice(from).find((event) => event.kind === "permission_asked");
  await client.replyHeld(
    PORT,
    asked?.kind === "permission_asked" ? asked.requestId : "",
    "once",
    null,
  );
  await until(() => events.slice(from).some((event) => event.kind === "session_idle"), "idle");
}

mark("steer_and_abort", "a turn that hangs, a steer into it, then an interrupt");
stub.push({ kind: "hang" });
{
  const from = events.length;
  const before = stub.requests.length;
  await client.prompt(PORT, {
    conversation: thread,
    title: "t",
    text: "Take your time.",
    model,
    effort: null,
  });
  await until(() => stub.requests.length > before, "the hanging request");
  await client.prompt(PORT, {
    conversation: thread,
    title: "t",
    text: "Also check the README.",
    model,
    effort: null,
  });
  await client.abort(PORT, thread);
  await until(() => events.slice(from).some((event) => event.kind === "session_idle"), "idle");
}

mark("follow_up", "a new turn on the same thread after the abort");
stub.push({ kind: "text", text: "Still here." });
await turn(thread, "Are you there?", null);

// Codex's subagent tools are in its `collaboration` namespace. The stub names
// each thread by the order it first asks the model: the run's is 0, and each
// subagent's the next number, so a step goes to the thread it is written for.
const collab = (name: string, args: Record<string, unknown>, onThread: number) =>
  ({ kind: "call", name, args, namespace: "collaboration", thread: onThread }) as const;
const spawnArgs = (task: string, message: string) => ({
  task_name: task,
  message,
  fork_turns: "none",
});
const wait = (onThread: number) => collab("wait_agent", { timeout_ms: 10_000 }, onThread);
const created = (from: number): string[] =>
  events
    .slice(from)
    .flatMap((event) => (event.kind === "session_created" ? [event.sessionId] : []));

mark("subagent", "a subagent runs a command and reports, and the primary agent waits for it");
stub.push(
  collab("spawn_agent", spawnArgs("find_readme", "Find the README and say where it is."), 0),
  { kind: "call", name: "exec_command", args: { cmd: "ls" }, thread: 1 },
  { kind: "text", text: "The README is at README.md.", thread: 1 },
  wait(0),
  { kind: "text", text: "The subagent found it.", thread: 0 },
);
await turn(thread, "Find the README with a subagent.", null);

mark("subagent_nested", "a subagent starts one of its own, which OnCue would stop");
stub.push(
  collab("spawn_agent", spawnArgs("outer", "Start a helper."), 0),
  collab("spawn_agent", spawnArgs("inner", "Say hi."), 2),
  { kind: "text", text: "Hi from inner.", thread: 3 },
  wait(2),
  { kind: "text", text: "Outer done.", thread: 2 },
  wait(0),
  { kind: "text", text: "Nested done.", thread: 0 },
);
await turn(thread, "Start a subagent that starts another.", null);

mark("subagent_followup", "a follow-up task to a subagent that has ended, which OnCue would stop");
stub.push(
  collab("followup_task", { target: "find_readme", message: "Now count the files." }, 0),
  { kind: "text", text: "There are two files.", thread: 1 },
  wait(0),
  { kind: "text", text: "Followed up.", thread: 0 },
);
await turn(thread, "Ask it to count the files.", null);

mark("subagent_stopped", "a subagent stopped on its own while it waits on the model");
stub.push(
  collab("spawn_agent", spawnArgs("slow_look", "Take your time."), 0),
  { kind: "hang", thread: 4 },
  wait(0),
  { kind: "text", text: "The subagent was stopped.", thread: 0 },
);
{
  const from = events.length;
  await client.prompt(PORT, {
    conversation: thread,
    title: "t",
    text: "Start a slow subagent.",
    model,
    effort: null,
  });
  await until(
    () => created(from).length === 1 && stub.requests.some((request) => request.thread === 4),
    "the slow subagent",
  );
  await client.abort(PORT, created(from)[0] ?? "");
  await until(
    () =>
      events
        .slice(from)
        .some((event) => event.kind === "session_idle" && event.sessionId === undefined),
    "idle",
  );
}

mark("subagent_limit", "five starts while four run: Codex refuses the fifth, then each is stopped");
stub.push(
  ...["one", "two", "three", "four", "five"].map((task) =>
    collab("spawn_agent", spawnArgs(`limit_${task}`, "Take your time."), 0),
  ),
  ...[5, 6, 7, 8].map((onThread) => ({ kind: "hang", thread: onThread }) as const),
  wait(0),
  { kind: "text", text: "Four ran, one was refused.", thread: 0 },
);
{
  const from = events.length;
  const before = stub.requests.length;
  await client.prompt(PORT, {
    conversation: thread,
    title: "t",
    text: "Start five slow subagents.",
    model,
    effort: null,
  });
  // Five spawn calls, then the wait.
  await until(
    () =>
      created(from).length === 4 &&
      stub.requests.slice(before).filter((request) => request.thread === 0).length >= 6,
    "the starts and the wait",
  );
  for (const child of created(from)) {
    await client.abort(PORT, child);
  }
  await until(
    () =>
      events
        .slice(from)
        .some((event) => event.kind === "session_idle" && event.sessionId === undefined),
    "idle",
  );
}

host.kill("SIGTERM");
await stub.close();

// Scrub what names this machine: paths, the host name, installation ids.
const scrub = (text: string): string =>
  text
    .split(work)
    .join("/workspace")
    .split(home)
    .join("/home/oncue-agent")
    .split(hostname())
    .join("sandbox")
    .replace(/"installationId":"[^"]+"/g, '"installationId":"00000000-0000-0000-0000-000000000000"')
    .replace(/"processId":"\d+"/g, '"processId":"1"')
    .replace(/\((Mac OS|Linux)[^)]*\)/g, "(os)")
    // Codex runs commands through the login shell of whoever recorded; the image's is bash.
    .replace(/\/bin\/zsh -lc/g, "/bin/bash -lc")
    // Codex names its rollout file, and the dated directories above it, by
    // local time, which would put this machine's time zone beside the UTC `at`.
    .replace(
      /\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[\dT-]+?-(?=[0-9a-f]{8}-)/g,
      "/sessions/rollout-",
    );
const lines = recorded.map((line) => scrub(JSON.stringify(line))).join("\n");
writeFileSync(join(OUT_DIR, "codex-session-recorded.jsonl"), `${lines}\n`);
writeFileSync(
  join(OUT_DIR, "codex-session-recorded.meta.json"),
  `${JSON.stringify(
    {
      recordedAt: now(),
      codexVersion: health.version,
      model: "scripted (scripts/responses-stub.ts); not a real model",
      requests: stub.requests.map((request) => ({
        path: request.path,
        headerNames: request.headerNames,
        bodyKeys: Object.keys(request.body).sort(),
        tools: ((request.body.tools as Array<{ name?: string; type?: string }>) ?? []).map(
          (tool) => tool.name ?? tool.type,
        ),
        reasoning: request.body.reasoning ?? null,
      })),
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`recorded ${recorded.length} lines\n`);
process.exit(0);
