/**
 * Each pinned harness's real client against the guarded listeners: OnCue's
 * tool server, the model relay, and the runtime host or OpenCode's own port. A
 * scripted model (`scripts/messages-stub.ts`, `scripts/responses-stub.ts`)
 * sits behind the real relay, through a stand-in for the broker's forward
 * route, and asks for one of OnCue's tools. Each harness runs only where its
 * binary is named (`ONCUE_TEST_OPENCODE_BIN`, `ONCUE_TEST_CLAUDE_BIN`,
 * `ONCUE_TEST_PI_BIN` with a built `dist/pi-extension.mjs`, and
 * `ONCUE_TEST_CODEX_BIN`), since the repository ships none.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type MessagesStub, startMessagesStub } from "../scripts/messages-stub";
import { type ResponsesStub, startResponsesStub } from "../scripts/responses-stub";
import type { PolicyToolCall } from "./agent";
import { plannedClaudeSpawn } from "./claude";
import { createClaudeClient } from "./claude-client";
import { plannedCodexSpawn } from "./codex";
import { createCodexClient, nodeLineChannel } from "./codex-client";
import type { RuntimeEvent } from "./normalize";
import {
  agentTmpDir,
  createOpenCodeClient,
  opencodeInstructionsFile,
  plannedRuntimeSpawn,
} from "./opencode";
import { plannedPiSpawn } from "./pi";
import { createPiClient } from "./pi-client";
import { RELAY_MESSAGES_PATH, RELAY_RESPONSES_PATH } from "./relay";
import { type RelayServer, startRelayServer } from "./relay-server";
import type { RuntimeClient } from "./runtime";
import { callOnCueTool, startToolServer, type ToolHandlers, type ToolServer } from "./tool-server";

const BIN = {
  opencode: process.env.ONCUE_TEST_OPENCODE_BIN,
  claude: process.env.ONCUE_TEST_CLAUDE_BIN,
  pi: process.env.ONCUE_TEST_PI_BIN,
  codex: process.env.ONCUE_TEST_CODEX_BIN,
};
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const HOST = fileURLToPath(new URL("./runtime-host-main.ts", import.meta.url));
const PI_EXTENSION = fileURLToPath(new URL("../dist/pi-extension.mjs", import.meta.url));
const ANTHROPIC = { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" } as const;
const OPENAI = { provider: "openai", modelId: "gpt-6-sol" } as const;

interface World {
  readonly tools: ToolServer;
  readonly relay: RelayServer;
  readonly proposals: PolicyToolCall[];
  readonly handlers: ToolHandlers;
  readonly forwarded: string[];
  readonly work: string;
  readonly home: string;
}

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

async function until(check: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The broker's forward route, passing each request on to the scripted model's own path. */
async function startBroker(
  stubPort: number,
  stubPath: string,
  forwarded: string[],
): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      forwarded.push(req.url ?? "");
      void fetch(`http://127.0.0.1:${stubPort}${stubPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: Buffer.concat(chunks),
      }).then(async (answer) => {
        res.writeHead(answer.status, {
          "content-type": answer.headers.get("content-type") ?? "application/json",
        });
        res.end(Buffer.from(await answer.arrayBuffer()));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  return server;
}

async function world(stubPort: number, stubPath = RELAY_MESSAGES_PATH): Promise<World> {
  const proposals: PolicyToolCall[] = [];
  const handlers: ToolHandlers = {
    onPropose: (call) => proposals.push(call),
    onDescribe: () => {},
    onCommit: async () => ({ text: "Committed.", isError: false }),
    secretAnswer: () => ({ text: "not supplied", isError: true }),
  };
  const tools = await startToolServer(handlers);
  closers.push(() => tools.close());
  const forwarded: string[] = [];
  const broker = await startBroker(stubPort, stubPath, forwarded);
  const relay = await startRelayServer({
    sessionId: "sess_1",
    fetchImpl: fetch,
    onFailure: () => {},
    log: () => {},
  });
  closers.push(() => relay.close());
  const address = broker.address();
  const brokerPort = typeof address === "object" && address !== null ? address.port : 0;
  relay.setToken(
    "ot1.local",
    new Date(Date.now() + 3_600_000).toISOString(),
    `http://127.0.0.1:${brokerPort}`,
  );
  const work = realpathSync(mkdtempSync(join(tmpdir(), "oncue-guard-w-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "oncue-guard-h-")));
  mkdirSync(agentTmpDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(join(work, "README.md"), "# widgets\n");
  return { tools, relay, proposals, handlers, forwarded, work, home };
}

function launch(plan: {
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}): ChildProcess {
  // Only the planned environment and this Node: nothing from the shell that started the tests.
  const child = spawn(plan.argv[0] as string, plan.argv.slice(1), {
    cwd: plan.cwd,
    env: { ...plan.env, PATH: `${dirname(process.execPath)}:${plan.env.PATH}` },
    stdio: ["ignore", "ignore", "ignore"],
  });
  closers.push(() => {
    child.kill("SIGKILL");
  });
  return child;
}

async function healthy(client: RuntimeClient, port: number): Promise<void> {
  let health = await client.health(port);
  const deadline = Date.now() + 60_000;
  while (health.kind !== "healthy" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    health = await client.health(port);
  }
  expect(health).toMatchObject({ kind: "healthy" });
}

/** One run that calls OnCue's policy tool; resolves once the harness is idle again. */
async function runOnce(
  client: RuntimeClient,
  port: number,
  model: { provider: string; modelId: string },
): Promise<void> {
  const events: RuntimeEvent[] = [];
  const stop = new AbortController();
  closers.push(() => stop.abort());
  void client.subscribe(port, (event) => events.push(event), stop.signal);
  const outcome = await client.prompt(port, {
    conversation: null,
    title: "OnCue run run_1",
    text: "Stop pushing.",
    model,
    effort: "low",
  });
  expect(outcome.kind).toBe("held");
  await until(() => events.some((event) => event.kind === "session_idle"), "idle");
}

function freePort(): number {
  return 4600 + Math.floor(Math.random() * 400);
}

const PROPOSAL = { push: "never", rationale: "The user said stop." } as const;

describe.skipIf(BIN.opencode === undefined)("OpenCode against the guarded listeners", () => {
  it("lists and calls OnCue's tools and reaches the model, and its own port refuses a page", async () => {
    const stub: MessagesStub = await startMessagesStub();
    closers.push(() => stub.close());
    const w = await world(stub.port);
    const port = freePort();
    const attachmentsDir = join(w.home, "attachments");
    const instructions = opencodeInstructionsFile({ attachmentsDir });
    mkdirSync(instructions.dir, { recursive: true });
    writeFileSync(instructions.path, instructions.text);
    const plan = plannedRuntimeSpawn({
      port,
      spawnId: "guard",
      relayPort: w.relay.port,
      toolPort: w.tools.port,
      model: ANTHROPIC,
      modelSpec: null,
      binary: BIN.opencode,
      cwd: w.work,
      home: w.home,
      attachmentsDir,
      secretsDir: join(w.home, "secrets"),
    });
    launch(plan);
    const client = createOpenCodeClient(fetch);
    await healthy(client, port);

    // A page's request, and the bridge's own without the password, are refused.
    const page = await fetch(`http://127.0.0.1:${port}/session`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8", origin: "http://localhost:3000" },
      body: '{"title":"from a page"}',
    });
    // OpenCode's CORS answer comes before its password check, so a page can
    // read that it was refused, and nothing else.
    expect(page.status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/session`)).status).toBe(401);

    stub.push(
      { kind: "call", name: "oncue_policy_propose", args: PROPOSAL },
      { kind: "text", text: "Proposed." },
    );
    await runOnce(client, port, ANTHROPIC);
    expect(w.proposals).toEqual([{ ...PROPOSAL, commit: undefined, pullRequest: undefined }]);
    expect(w.forwarded.length).toBeGreaterThan(0);
  }, 120_000);
});

describe.skipIf(BIN.claude === undefined)("Claude Code against the guarded listeners", () => {
  it("lists and calls OnCue's tools over MCP and reaches the model", async () => {
    const stub: MessagesStub = await startMessagesStub();
    closers.push(() => stub.close());
    const w = await world(stub.port);
    const port = freePort();
    launch(
      plannedClaudeSpawn({
        port,
        spawnId: "guard",
        relayPort: w.relay.port,
        toolPort: w.tools.port,
        model: ANTHROPIC,
        modelSpec: null,
        binary: BIN.claude,
        cwd: w.work,
        home: w.home,
        hostPaths: { node: TSX, host: HOST },
      }),
    );
    const client = createClaudeClient({
      connect: nodeLineChannel,
      readFile: () => Promise.reject(new Error("no attachments")),
    });
    await healthy(client, port);
    stub.push(
      { kind: "call", name: "mcp__oncue__policy_propose", args: PROPOSAL },
      { kind: "text", text: "Proposed." },
    );
    await runOnce(client, port, ANTHROPIC);
    expect(w.proposals).toEqual([{ ...PROPOSAL, commit: undefined, pullRequest: undefined }]);
    expect(w.forwarded.length).toBeGreaterThan(0);
  }, 120_000);
});

describe.skipIf(BIN.pi === undefined || !existsSync(PI_EXTENSION))(
  "Pi against the guarded listeners",
  () => {
    it("calls OnCue's tools through its extension's fetch and reaches the model", async () => {
      const stub: MessagesStub = await startMessagesStub();
      closers.push(() => stub.close());
      const w = await world(stub.port);
      const port = freePort();
      launch(
        plannedPiSpawn({
          port,
          spawnId: "guard",
          relayPort: w.relay.port,
          toolPort: w.tools.port,
          model: ANTHROPIC,
          modelSpec: {
            name: "Claude Sonnet 4.5",
            contextWindow: 200_000,
            maxOutput: 64_000,
            effortLevels: ["low", "medium", "high"],
            imageInput: true,
          },
          binary: BIN.pi,
          cwd: w.work,
          home: w.home,
          hostPaths: { node: TSX, host: HOST },
          extensionPath: PI_EXTENSION,
        }),
      );
      const client = createPiClient({
        connect: nodeLineChannel,
        readFile: () => Promise.reject(new Error("no attachments")),
      });
      await healthy(client, port);
      stub.push(
        { kind: "call", name: "oncue_policy_propose", args: PROPOSAL },
        { kind: "text", text: "Proposed." },
      );
      await runOnce(client, port, ANTHROPIC);
      expect(w.proposals).toEqual([{ ...PROPOSAL, commit: undefined, pullRequest: undefined }]);
      expect(w.forwarded.length).toBeGreaterThan(0);
    }, 120_000);
  },
);

describe.skipIf(BIN.codex === undefined)("Codex against the guarded listeners", () => {
  it("reaches the model through the relay and OnCue's tools through the runtime host", async () => {
    const stub: ResponsesStub = await startResponsesStub();
    closers.push(() => stub.close());
    const w = await world(stub.port, RELAY_RESPONSES_PATH);
    const port = freePort();
    mkdirSync(join(w.home, ".codex"), { mode: 0o700 });
    launch(
      plannedCodexSpawn({
        port,
        spawnId: "guard",
        relayPort: w.relay.port,
        toolPort: w.tools.port,
        model: OPENAI,
        modelSpec: null,
        binary: BIN.codex,
        cwd: w.work,
        home: w.home,
        hostPaths: { node: TSX, host: HOST },
        pathPrefix: "/usr/local/bin",
      }),
    );
    const client = createCodexClient({
      connect: nodeLineChannel,
      callTool: (name, args) => callOnCueTool(name, args, w.handlers),
      cwd: w.work,
    });
    await healthy(client, port);
    stub.push(
      { kind: "call", name: "oncue_policy_propose", args: PROPOSAL },
      { kind: "text", text: "Proposed." },
    );
    await runOnce(client, port, OPENAI);
    expect(w.proposals).toEqual([{ ...PROPOSAL, commit: undefined, pullRequest: undefined }]);
    expect(w.forwarded.length).toBeGreaterThan(0);
    expect(stub.requests.length).toBeGreaterThan(0);
  }, 120_000);
});
