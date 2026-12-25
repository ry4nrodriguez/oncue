import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { nodeLineChannel } from "../codex-client";
import type { RuntimeEvent } from "../normalize";
import { AGENT_UID, NODE_BINARY, RUNTIME_HOST_PATH } from "../supervisor-protocol";
import { createAcpClient } from "./client";
import {
  ACP_PROTOCOL_VERSION,
  acpBaseEnv,
  acpRuntimePlan,
  acpToolCategory,
  plannedAcpSpawn,
} from "./plan";
import { TEST_ACP_HARNESS } from "./scripted-agent";

const SPAWN_OPTIONS = {
  port: 4098,
  spawnId: "spawn_1",
  relayPort: 4300,
  toolPort: 4301,
  model: { provider: "anthropic", modelId: "claude-test" },
  modelSpec: null,
} as const;

describe("an ACP harness's plan", () => {
  it("speaks protocol version 1", () => {
    expect(ACP_PROTOCOL_VERSION).toBe(1);
  });

  it("starts the harness under the runtime host as the agent user, with the base environment and its own", () => {
    expect(plannedAcpSpawn(TEST_ACP_HARNESS, SPAWN_OPTIONS)).toEqual({
      runtime: "acp-test",
      argv: [
        NODE_BINARY,
        RUNTIME_HOST_PATH,
        "--port",
        "4098",
        "--",
        "/opt/acp-test/bin/agent",
        "acp",
      ],
      cwd: "/workspace",
      env: {
        ...acpBaseEnv("/home/oncue-agent"),
        ACP_TEST_BASE_URL: "http://127.0.0.1:4300",
        ACP_TEST_API_KEY: "oncue-relay",
      },
      uid: AGENT_UID,
    });
  });

  it("takes the dev host's binary, work tree, home, and host paths", () => {
    const planned = plannedAcpSpawn(TEST_ACP_HARNESS, {
      ...SPAWN_OPTIONS,
      binary: "/dev/agent",
      cwd: "/tmp/work",
      home: "/tmp/home",
      hostPaths: { node: "/usr/bin/node", host: "/tmp/host.mjs" },
    });
    expect(planned.argv.slice(0, 6)).toEqual([
      "/usr/bin/node",
      "/tmp/host.mjs",
      "--port",
      "4098",
      "--",
      "/dev/agent",
    ]);
    expect(planned.cwd).toBe("/tmp/work");
    expect(planned.env.HOME).toBe("/tmp/home");
    expect(planned.env.XDG_CACHE_HOME).toBe("/tmp/home/.cache");
  });

  it("carries the definition's facts into the profile, and never lets the agent's subagents run", () => {
    const plan = acpRuntimePlan(TEST_ACP_HARNESS);
    expect(plan).toMatchObject({
      id: "acp-test",
      pinnedVersion: "0.0.1",
      providers: ["anthropic"],
      defaultPort: 4098,
      systemInstructionsConfirmed: false,
      rejectSettlesOtherAsks: false,
      subagents: null,
      profile: {
        control: "stdio-json-rpc",
        toolDelivery: "loopback-mcp",
        steerIsOnePrompt: false,
        holdsToolCalls: "permission_gate",
        images: true,
        modelSwitch: "none",
      },
    });
    expect(plan.planSpawn(SPAWN_OPTIONS).runtime).toBe("acp-test");
    expect(plan.presentToolName("commit")).toBe("oncue__commit");
    expect(plan.standingInstructions).toContain("oncue__");
    const other = acpRuntimePlan({
      ...TEST_ACP_HARNESS,
      definition: {
        ...TEST_ACP_HARNESS.definition,
        holdsToolCalls: false,
        liveModelSwitch: true,
        images: false,
      },
    });
    expect(other.profile).toMatchObject({
      holdsToolCalls: "none",
      modelSwitch: "per_prompt",
      images: false,
    });
  });

  it("names a tool's category by the harness's own list, then by ACP's kind", () => {
    const plan = acpRuntimePlan(TEST_ACP_HARNESS);
    expect(plan.toolCategory("Shell")).toBe("shell");
    expect(plan.toolCategory("read")).toBe("file_read");
    expect(plan.toolCategory("Mystery")).toBe("other");
    expect(plan.toolCategory("toString")).toBe("other");
    expect(
      acpToolCategory((({ toolCategories: _unused, ...rest }) => rest)(TEST_ACP_HARNESS), "Shell"),
    ).toBe("other");
  });

  it("classifies its asks by the call's kind and paths", () => {
    const plan = acpRuntimePlan(TEST_ACP_HARNESS);
    expect(
      plan.classifyAsk(
        {
          permission: "read",
          patterns: [".env"],
          metadata: { kind: "read" },
          input: null,
          tool: "read",
        },
        { cwd: "/workspace", toolCategory: plan.toolCategory },
      ),
    ).toMatchObject({ category: "secret_file" });
  });
});

describe("the scripted agent as a real process under the runtime host", () => {
  const host = fileURLToPath(new URL("../runtime-host-main.ts", import.meta.url));
  const agent = fileURLToPath(new URL("./scripted-agent-main.ts", import.meta.url));
  const tsx = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
  const started: ChildProcess[] = [];
  afterEach(() => {
    for (const child of started.splice(0)) {
      child.kill("SIGKILL");
    }
  });

  async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return typeof address === "object" && address !== null ? address.port : 0;
  }

  it("runs a turn, holds a call for the user, and ends every subscription when the agent dies", async () => {
    const port = await freePort();
    const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) };
    const child = spawn(tsx, [host, "--port", String(port), "--", tsx, agent], {
      stdio: ["ignore", "ignore", "pipe"],
      env,
    });
    started.push(child);
    const exited = new Promise<number | null>((resolve) =>
      child.once("close", (code) => resolve(code)),
    );
    const client = createAcpClient(TEST_ACP_HARNESS, {
      connect: nodeLineChannel,
      readFile: async () => new Uint8Array(),
      toolUrl: () => "http://127.0.0.1:1/mcp",
      cwd: "/workspace",
      standingInstructions: "",
    });
    let health = await client.health(port);
    for (let attempt = 0; health.kind !== "healthy" && attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      health = await client.health(port);
    }
    expect(health).toEqual({ kind: "healthy", version: "0.0.1" });
    const events: RuntimeEvent[] = [];
    const ended = client.subscribe(
      port,
      (event) => events.push(event),
      new AbortController().signal,
    );
    const idles = () => events.filter((event) => event.kind === "session_idle").length;
    const waitFor = async (check: () => boolean) => {
      for (let attempt = 0; !check() && attempt < 200; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(check()).toBe(true);
    };

    const turn = { title: "t", model: SPAWN_OPTIONS.model, effort: null } as const;
    expect(await client.prompt(port, { ...turn, conversation: null, text: "hello" })).toEqual({
      kind: "held",
      conversation: "sess_1",
    });
    await waitFor(() => idles() === 1);
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "text_delta", text: "echo: hello" }),
    );

    await client.prompt(port, { ...turn, conversation: "sess_1", text: "ask" });
    await waitFor(() => events.some((event) => event.kind === "permission_asked"));
    expect(await client.replyHeld(port, "acp_req_1", "once", null)).toBe(true);
    await waitFor(() => idles() === 2);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "text_delta",
        text: 'outcome: {"outcome":{"outcome":"selected","optionId":"allow"}}',
      }),
    );

    await client.prompt(port, { ...turn, conversation: "sess_1", text: "crash" });
    await ended;
    expect(await exited).toBe(3);
    expect(await client.health(port)).toMatchObject({ kind: "not_yet" });
  }, 60_000);
});
