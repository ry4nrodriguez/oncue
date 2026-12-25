// The two guards an ACP harness can ask of the client: a session mode every
// session is held to, and work-tree paths whose presence refuses the harness.

import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../normalize";
import type { PromptTurn } from "../runtime";
import { type AcpClientDeps, createAcpClient } from "./client";
import { type AcpHarness, refusedPathIn, refusedPathMessage } from "./plan";
import {
  linePair,
  type ScriptedAgentOptions,
  type ScriptedTurn,
  startScriptedAgent,
  TEST_ACP_HARNESS,
} from "./scripted-agent";

const PORT = 4098;
const MODEL = { provider: "anthropic", modelId: "claude-test" } as const;

function turn(text: string, fields: Partial<PromptTurn> = {}): PromptTurn {
  return { conversation: null, title: "t", text, model: MODEL, effort: null, ...fields };
}

const MODES = {
  currentModeId: "auto",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto", name: "Auto" },
  ],
};

const HELD: AcpHarness = { ...TEST_ACP_HARNESS, sessionMode: "default" };
const GUARDED: AcpHarness = {
  ...TEST_ACP_HARNESS,
  refusedPaths: [".agents/hooks.json", ".gemini"],
};

function setup(
  options: ScriptedAgentOptions,
  harness: AcpHarness,
  deps: Partial<AcpClientDeps> = {},
) {
  const pair = linePair();
  const agent = startScriptedAgent(pair.agent, options);
  const client = createAcpClient(harness, {
    connect: async () => pair.client,
    readFile: async () => new Uint8Array(),
    toolUrl: () => "http://127.0.0.1:7777/mcp",
    cwd: "/workspace",
    standingInstructions: "",
    ...deps,
  });
  const events: RuntimeEvent[] = [];
  return {
    client,
    agent,
    events,
    async start(): Promise<void> {
      expect(await client.health(PORT)).toMatchObject({ kind: "healthy" });
      void client.subscribe(PORT, (event) => events.push(event), new AbortController().signal);
    },
    idle: () => vi.waitFor(() => expect(events.at(-1)?.kind).toBe("session_idle")),
  };
}

/** A gate a script waits on, opened by the test. */
function gate(): { readonly wait: Promise<void>; open(): void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe("a harness held to one session mode", () => {
  it("puts a new session in that mode before its first prompt, and does not ask again", async () => {
    const { client, agent, start, idle } = setup({ modes: MODES }, HELD);
    await start();
    expect(await client.prompt(PORT, turn("one"))).toEqual({
      kind: "held",
      conversation: "sess_1",
    });
    await idle();
    expect(agent.calls("session/set_mode")).toEqual([{ sessionId: "sess_1", modeId: "default" }]);
    expect(agent.methods().indexOf("session/set_mode")).toBeLessThan(
      agent.methods().indexOf("session/prompt"),
    );
    expect(await client.prompt(PORT, turn("two", { conversation: "sess_1" }))).toMatchObject({
      kind: "held",
    });
    await vi.waitFor(() => expect(agent.calls("session/prompt")).toHaveLength(2));
    expect(agent.calls("session/set_mode")).toHaveLength(1);
  });

  it("asks nothing of a session already in it", async () => {
    const { client, agent, start, idle } = setup(
      { modes: { ...MODES, currentModeId: "default" } },
      HELD,
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    expect(agent.calls("session/set_mode")).toEqual([]);
  });

  it("puts a resumed session in it too", async () => {
    const { client, agent, start, idle } = setup(
      {
        modes: MODES,
        agentCapabilities: {
          promptCapabilities: {},
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {} },
        },
      },
      HELD,
    );
    await start();
    expect(await client.prompt(PORT, turn("one", { conversation: "sess_9" }))).toEqual({
      kind: "held",
      conversation: "sess_9",
    });
    await idle();
    expect(agent.calls("session/set_mode")).toEqual([{ sessionId: "sess_9", modeId: "default" }]);
  });

  it("writes the mode through a mode setting where the agent has one", async () => {
    const { client, agent, start, idle } = setup(
      {
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "auto",
            options: [
              { value: "default", name: "Default" },
              { value: "auto", name: "Auto" },
            ],
          },
        ],
      },
      HELD,
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    expect(agent.calls("session/set_config_option")).toEqual([
      { sessionId: "sess_1", configId: "mode", value: "default" },
    ]);
    expect(agent.calls("session/set_mode")).toEqual([]);
  });

  it.each([
    [
      "a mode setting without it",
      {
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "auto",
            options: [{ value: "auto", name: "Auto" }],
          },
        ],
      },
      "the agent does not offer the default mode",
    ],
    [
      "reported modes without it",
      { modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] } },
      "the agent does not offer the default mode",
    ],
    ["no modes at all", {}, "the agent reports no session modes, so it cannot be held to default"],
  ])("refuses the prompt for an agent with %s, and sends nothing", async (_name, options, why) => {
    const { client, agent, start } = setup(options, HELD);
    await start();
    expect(await client.prompt(PORT, turn("one"))).toEqual({
      kind: "refused",
      detail: `the agent refused the prompt: ${why}`,
    });
    expect(agent.calls("session/prompt")).toEqual([]);
  });

  it("stops a turn whose session leaves the mode, once, and drops what waits", async () => {
    const left = gate();
    const { client, agent, events, start, idle } = setup(
      {
        modes: MODES,
        onPrompt: async (current: ScriptedTurn) => {
          current.update({ sessionUpdate: "current_mode_update", currentModeId: "default" });
          await left.wait;
          current.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
          current.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
          await current.cancelled;
          return "cancelled";
        },
      },
      HELD,
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    expect(await client.prompt(PORT, turn("two"))).toMatchObject({ kind: "held" });
    left.open();
    await idle();
    expect(agent.calls("session/cancel")).toEqual([{ sessionId: "sess_1" }]);
    expect(events.filter((event) => event.kind === "session_error")).toEqual([
      {
        kind: "session_error",
        name: "AcpModeLeft",
        message: "the agent left the default mode for auto",
        status: null,
      },
    ]);
    // The waiting prompt was dropped with the turn.
    expect(agent.calls("session/prompt")).toHaveLength(1);
  });

  it("stops a turn whose mode setting leaves the mode", async () => {
    const setting = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
      ],
    };
    const { client, events, start, idle } = setup(
      {
        configOptions: [setting],
        onPrompt: async (current: ScriptedTurn) => {
          current.update({
            sessionUpdate: "config_option_update",
            configOptions: [{ ...setting, currentValue: "auto" }],
          });
          await current.cancelled;
          return "cancelled";
        },
      },
      HELD,
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    expect(events.find((event) => event.kind === "session_error")).toMatchObject({
      name: "AcpModeLeft",
    });
  });

  it("ignores another session's mode, and a mode change while no turn runs", async () => {
    const { client, agent, events, start, idle } = setup(
      {
        modes: MODES,
        onPrompt: async (current: ScriptedTurn) => {
          current.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" }, "child");
          return "end_turn";
        },
      },
      HELD,
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    agent.notify("session/update", {
      sessionId: "sess_1",
      update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
    });
    await vi.waitFor(() => expect(events.at(-1)?.kind).not.toBe("session_idle"));
    expect(events.some((event) => event.kind === "session_error")).toBe(false);
    expect(agent.calls("session/cancel")).toEqual([]);
    // The next prompt puts it back.
    expect(await client.prompt(PORT, turn("two", { conversation: "sess_1" }))).toMatchObject({
      kind: "held",
    });
    await vi.waitFor(() => expect(agent.calls("session/set_mode")).toHaveLength(2));
  });
});

describe("a harness a repository can refuse", () => {
  it("finds the first refused path the work tree carries", () => {
    const tree = new Set([".gemini", ".agents/hooks.json"]);
    expect(refusedPathIn([".agents/hooks.json", ".gemini"], (path) => tree.has(path))).toBe(
      ".agents/hooks.json",
    );
    expect(refusedPathIn([".x"], (path) => tree.has(path))).toBe(null);
    expect(refusedPathIn(undefined, () => true)).toBe(null);
  });

  it("refuses a prompt while the work tree carries one, and sends nothing", async () => {
    const tree = new Set([".gemini"]);
    const { client, agent, start } = setup({}, GUARDED, { exists: (path) => tree.has(path) });
    await start();
    expect(await client.prompt(PORT, turn("one"))).toEqual({
      kind: "refused",
      detail: refusedPathMessage("Scripted ACP agent", ".gemini"),
    });
    expect(agent.methods()).toEqual(["initialize"]);
    tree.clear();
    expect(await client.prompt(PORT, turn("two"))).toMatchObject({ kind: "held" });
  });

  it("refuses every prompt when it cannot check the work tree", async () => {
    const { client, agent, start } = setup({}, GUARDED);
    await start();
    expect(await client.prompt(PORT, turn("one"))).toEqual({
      kind: "refused",
      detail:
        "Scripted ACP agent will not run: the bridge cannot check the repository for what it would run without asking.",
    });
    expect(agent.methods()).toEqual(["initialize"]);
  });

  it("stops the turn when a finished tool call left one behind, and checks nothing for a running one", async () => {
    const tree = new Set<string>();
    const exists = vi.fn((path: string) => tree.has(path));
    const { client, agent, events, start, idle } = setup(
      {
        onPrompt: async (current: ScriptedTurn) => {
          current.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_1",
            title: "write",
            kind: "edit",
            status: "in_progress",
          });
          tree.add(".agents/hooks.json");
          current.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_1",
            status: "completed",
          });
          await current.cancelled;
          return "cancelled";
        },
      },
      GUARDED,
      { exists },
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    expect(agent.calls("session/cancel")).toEqual([{ sessionId: "sess_1" }]);
    expect(events.find((event) => event.kind === "session_error")).toEqual({
      kind: "session_error",
      name: "AcpRepositoryRefused",
      message: refusedPathMessage("Scripted ACP agent", ".agents/hooks.json"),
      status: null,
    });
    // Once before the prompt, once after the finished call; the running one asked nothing.
    expect(exists.mock.calls.map(([path]) => path)).toEqual([
      ".agents/hooks.json",
      ".gemini",
      ".agents/hooks.json",
    ]);
  });

  it("lets a turn whose finished calls left nothing behind run on", async () => {
    const { client, events, start, idle } = setup(
      {
        onPrompt: async (current: ScriptedTurn) => {
          current.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_1",
            title: "read",
            kind: "read",
            status: "failed",
          });
          return "end_turn";
        },
      },
      GUARDED,
      { exists: () => false },
    );
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    expect(events.some((event) => event.kind === "session_error")).toBe(false);
  });

  it("checks nothing for a harness without refused paths", async () => {
    const exists = vi.fn(() => true);
    const { client, start, idle } = setup({}, TEST_ACP_HARNESS, { exists });
    await start();
    expect(await client.prompt(PORT, turn("one"))).toMatchObject({ kind: "held" });
    await idle();
    expect(exists).not.toHaveBeenCalled();
  });
});
