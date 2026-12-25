import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../normalize";
import type { PromptTurn } from "../runtime";
import {
  ACP_REQUEST_TIMEOUT_MS,
  type AcpClientDeps,
  createAcpClient,
  formContent,
  formQuestions,
  MAX_EARLY_EVENTS,
  MAX_REJECTION_FOLLOW_UPS,
  MAX_WAITING_PROMPTS,
  rejectionFollowUp,
} from "./client";
import type { AcpHarness } from "./plan";
import {
  linePair,
  PERMISSION_OPTIONS,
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

function setup(
  options: ScriptedAgentOptions = {},
  harness: AcpHarness = TEST_ACP_HARNESS,
  deps: Partial<AcpClientDeps> = {},
) {
  const pair = linePair();
  const agent = startScriptedAgent(pair.agent, options);
  let connects = 0;
  const log = vi.fn();
  const client = createAcpClient(harness, {
    connect: async () => {
      connects += 1;
      return connects === 1 ? pair.client : null;
    },
    readFile: async () => new Uint8Array([1, 2, 3]),
    toolUrl: () => "http://127.0.0.1:7777/mcp",
    cwd: "/workspace",
    standingInstructions: "STANDING",
    log,
    ...deps,
  });
  const events: RuntimeEvent[] = [];
  const controller = new AbortController();
  return {
    client,
    agent,
    events,
    pair,
    log,
    controller,
    /** Checks health and subscribes; `ended` settles when the subscription does. */
    async start(): Promise<{ readonly ended: Promise<void> }> {
      expect(await client.health(PORT)).toMatchObject({ kind: "healthy" });
      return { ended: client.subscribe(PORT, (event) => events.push(event), controller.signal) };
    },
    kinds: () => events.map((event) => event.kind),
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

describe("the ACP client's connection", () => {
  it("initializes as protocol version 1, offering no file system or terminal, and reports the agent's version", async () => {
    const { client, agent } = setup();
    expect(await client.health(PORT)).toEqual({ kind: "healthy", version: "0.0.1" });
    expect(agent.calls("initialize")[0]).toEqual({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: "oncue-bridge", title: "OnCue", version: "1" },
    });
    // A second check asks nothing more of the agent.
    expect(await client.health(PORT)).toEqual({ kind: "healthy", version: "0.0.1" });
    expect(agent.methods()).toEqual(["initialize"]);
  });

  it("offers no forms to a harness whose definition takes none, and reports the pinned version when the agent names none", async () => {
    const { client, agent } = setup(
      { agentInfo: null },
      { ...TEST_ACP_HARNESS, questions: { elicitation: false } },
    );
    expect(await client.health(PORT)).toEqual({ kind: "healthy", version: "0.0.1" });
    expect(agent.calls("initialize")[0]?.clientCapabilities).not.toHaveProperty("elicitation");
  });

  it("is not ready while nothing listens", async () => {
    const client = createAcpClient(TEST_ACP_HARNESS, {
      connect: async () => null,
      readFile: async () => new Uint8Array(),
      toolUrl: () => "",
      cwd: "/workspace",
      standingInstructions: "",
    });
    expect(await client.health(PORT)).toEqual({
      kind: "not_yet",
      detail: "the runtime host is not listening yet",
    });
    expect(await client.prompt(PORT, turn("hi"))).toEqual({
      kind: "refused",
      detail: "the agent is not ready: the runtime host is not listening yet",
    });
    expect(await client.abort(PORT, "sess_1")).toBe(false);
    await expect(
      client.subscribe(PORT, () => {}, new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("is not ready with an agent of another protocol version, or one that cannot reach OnCue's tools", async () => {
    const other = setup({ protocolVersion: 2 });
    expect(await other.client.health(PORT)).toEqual({
      kind: "not_yet",
      detail: "the agent speaks ACP version 2, not 1",
    });
    const noHttp = setup({ agentCapabilities: { mcpCapabilities: { http: false } } });
    expect(await noHttp.client.health(PORT)).toEqual({
      kind: "not_yet",
      detail: "the agent cannot reach OnCue's tools: it has no HTTP MCP",
    });
  });

  it("is not ready when initialize fails or never answers", async () => {
    const failing = setup({ initializeError: "boom" });
    expect(await failing.client.health(PORT)).toEqual({
      kind: "not_yet",
      detail: "initialize failed: boom",
    });
    vi.useFakeTimers();
    try {
      const pair = linePair();
      const client = createAcpClient(TEST_ACP_HARNESS, {
        connect: async () => pair.client,
        readFile: async () => new Uint8Array(),
        toolUrl: () => "",
        cwd: "/workspace",
        standingInstructions: "",
      });
      const health = client.health(PORT);
      await vi.advanceTimersByTimeAsync(ACP_REQUEST_TIMEOUT_MS);
      expect(await health).toEqual({
        kind: "not_yet",
        detail: `initialize failed: initialize got no answer in ${ACP_REQUEST_TIMEOUT_MS} ms`,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses the agent's file system, terminal, and sign-in requests, and anything else it does not offer", async () => {
    let answers: unknown[] = [];
    const { client, start, events } = setup({
      async onPrompt(current) {
        answers = await Promise.all([
          current.request("fs/read_text_file", { path: "/etc/passwd" }),
          current.request("terminal/create", { command: "sh" }),
          current.request("_vendor/thing", {}),
        ]);
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    expect(answers).toEqual([
      { error: { code: -32601, message: "fs/read_text_file is not offered" } },
      { error: { code: -32601, message: "terminal/create is not offered" } },
      { error: { code: -32601, message: "_vendor/thing is not offered" } },
    ]);
    expect(events).toContainEqual({ kind: "homeless", wireKind: "fs/read_text_file" });
  });

  it("shows a line it cannot read as a debug row, and drops notifications it has no place for", async () => {
    const { agent, start, events } = setup();
    await start();
    agent.sendLine("not json");
    agent.notify("_vendor/progress", {});
    agent.notify("session/update", { update: { sessionUpdate: "plan", entries: [] } });
    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(events.slice(1)).toEqual([
      { kind: "unknown", wireKind: "garbled", raw: "not json" },
      { kind: "homeless", wireKind: "_vendor/progress" },
      { kind: "homeless", wireKind: "session/update/without_session" },
    ]);
  });
});

describe("a turn", () => {
  it("starts a session in the work tree with OnCue's tools and the standing instructions, and streams the answer", async () => {
    const { client, agent, start, events, idle } = setup({
      agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { systemPrompt: {} },
      },
    });
    await start();
    expect(await client.prompt(PORT, turn("hello"))).toEqual({
      kind: "held",
      conversation: "sess_1",
    });
    await idle();
    expect(agent.calls("session/new")[0]).toEqual({
      cwd: "/workspace",
      mcpServers: [{ type: "http", name: "oncue", url: "http://127.0.0.1:7777/mcp", headers: [] }],
      systemPrompt: { mode: "append", content: [{ type: "text", text: "STANDING" }] },
    });
    expect(agent.calls("session/prompt")[0]).toEqual({
      sessionId: "sess_1",
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(events).toEqual([
      { kind: "server_connected" },
      { kind: "message_started", messageId: "acp_msg_1", role: "assistant" },
      { kind: "text_delta", messageId: "acp_msg_1", partId: "acp_msg_1_text", text: "echo: hello" },
      {
        kind: "message_completed",
        messageId: "acp_msg_1",
        finish: "end_turn",
        usage: null,
        error: null,
      },
      { kind: "session_idle" },
    ]);
  });

  it("sends no system prompt to an agent that takes none", async () => {
    const { client, agent, start, idle } = setup();
    await start();
    await client.prompt(PORT, turn("hello"));
    await idle();
    expect(agent.calls("session/new")[0]).not.toHaveProperty("systemPrompt");
  });

  it("continues the run's conversation without a new session", async () => {
    const { client, agent, start, events, idle } = setup();
    await start();
    await client.prompt(PORT, turn("one"));
    await idle();
    events.length = 0;
    expect(await client.prompt(PORT, turn("two", { conversation: "sess_1" }))).toEqual({
      kind: "held",
      conversation: "sess_1",
    });
    await idle();
    expect(agent.calls("session/new")).toHaveLength(1);
    expect(agent.calls("session/prompt").map((call) => call.sessionId)).toEqual([
      "sess_1",
      "sess_1",
    ]);
  });

  it("passes the prompt's images where the agent takes them, and leaves out what it cannot read", async () => {
    const readFile = vi.fn(async (path: string) => {
      if (path.includes("gone")) {
        throw new Error("missing");
      }
      return new Uint8Array([1, 2, 3]);
    });
    const { client, agent, start, idle } = setup({}, TEST_ACP_HARNESS, { readFile });
    await start();
    await client.prompt(
      PORT,
      turn("look", {
        files: [
          { type: "file", mime: "image/png", url: "file:///att/a%20b.png", filename: "a b.png" },
          { type: "file", mime: "image/png", url: "file:///att/gone.png", filename: "gone.png" },
          { type: "file", mime: "text/plain", url: "file:///att/notes.txt", filename: "notes.txt" },
          { type: "file", mime: "image/png", url: "https://example.com/x.png", filename: "x.png" },
        ],
      }),
    );
    await idle();
    expect(readFile.mock.calls.map(([path]) => path)).toEqual(["/att/a b.png", "/att/gone.png"]);
    expect(agent.calls("session/prompt")[0]?.prompt).toEqual([
      { type: "text", text: "look" },
      { type: "image", data: "AQID", mimeType: "image/png" },
    ]);
  });

  it("sends no images to an agent that takes none", async () => {
    const { client, agent, start, idle } = setup({
      agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: false } },
    });
    await start();
    await client.prompt(
      PORT,
      turn("look", {
        files: [{ type: "file", mime: "image/png", url: "file:///a.png", filename: "a.png" }],
      }),
    );
    await idle();
    expect(agent.calls("session/prompt")[0]?.prompt).toEqual([{ type: "text", text: "look" }]);
  });

  it("refuses a prompt the agent cannot start a session for, as one that needs a sign-in", async () => {
    const { client, start } = setup({ newSessionError: "authentication required" });
    await start();
    expect(await client.prompt(PORT, turn("hi"))).toEqual({
      kind: "refused",
      detail: "the agent refused the prompt: authentication required",
    });
  });

  it("refuses a prompt when session/new names no session", async () => {
    const pair = linePair();
    pair.agent.onLine((line) => {
      const message = JSON.parse(line) as { id: number; method: string };
      const result =
        message.method === "initialize"
          ? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
          : {};
      pair.agent.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    const client = createAcpClient(TEST_ACP_HARNESS, {
      connect: async () => pair.client,
      readFile: async () => new Uint8Array(),
      toolUrl: () => "",
      cwd: "/workspace",
      standingInstructions: "",
    });
    expect(await client.prompt(PORT, turn("hi"))).toEqual({
      kind: "refused",
      detail: "the agent refused the prompt: session/new named no session",
    });
  });

  it("reports a prompt the agent fails as the session's error", async () => {
    const pair = linePair();
    pair.agent.onLine((line) => {
      const message = JSON.parse(line) as { id: number; method: string };
      const reply = (body: object) =>
        pair.agent.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
      if (message.method === "initialize") {
        reply({
          result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        });
      } else if (message.method === "session/new") {
        reply({ result: { sessionId: "s" } });
      } else {
        reply({ error: { code: -32603, message: "model overloaded" } });
      }
    });
    const client = createAcpClient(TEST_ACP_HARNESS, {
      connect: async () => pair.client,
      readFile: async () => new Uint8Array(),
      toolUrl: () => "",
      cwd: "/workspace",
      standingInstructions: "",
    });
    const events: RuntimeEvent[] = [];
    await client.health(PORT);
    void client.subscribe(PORT, (event) => events.push(event), new AbortController().signal);
    expect(await client.prompt(PORT, turn("hi"))).toEqual({ kind: "held", conversation: "s" });
    await vi.waitFor(() =>
      expect(events.at(-1)).toEqual({
        kind: "session_error",
        name: "AcpPromptFailed",
        message: "model overloaded",
        status: null,
      }),
    );
  });

  it("holds a prompt sent into a running turn until it ends, then runs it before going idle", async () => {
    const release = gate();
    const { client, agent, start, kinds, idle } = setup({
      async onPrompt(current) {
        if (current.text === "first") {
          await release.wait;
        }
        current.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: current.text },
        });
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("first"));
    expect(await client.prompt(PORT, turn("steer", { conversation: "sess_1" }))).toEqual({
      kind: "held",
      conversation: "sess_1",
    });
    expect(agent.calls("session/prompt")).toHaveLength(1);
    release.open();
    await idle();
    expect(agent.calls("session/prompt").map((call) => call.prompt)).toEqual([
      [{ type: "text", text: "first" }],
      [{ type: "text", text: "steer" }],
    ]);
    expect(kinds().filter((kind) => kind === "session_idle")).toHaveLength(1);
  });

  it(`keeps at most ${MAX_WAITING_PROMPTS} prompts waiting, joining the rest to the last`, async () => {
    const release = gate();
    const { client, agent, start, idle } = setup({
      async onPrompt(current) {
        if (current.text === "first") {
          await release.wait;
        }
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("first"));
    for (let index = 1; index <= MAX_WAITING_PROMPTS + 2; index += 1) {
      await client.prompt(PORT, turn(`p${index}`));
    }
    release.open();
    await idle();
    const prompts = agent.calls("session/prompt");
    expect(prompts).toHaveLength(MAX_WAITING_PROMPTS + 1);
    expect(prompts.at(-1)?.prompt).toEqual([
      { type: "text", text: `p${MAX_WAITING_PROMPTS}` },
      { type: "text", text: `p${MAX_WAITING_PROMPTS + 1}` },
      { type: "text", text: `p${MAX_WAITING_PROMPTS + 2}` },
    ]);
  });
});

describe("the model and effort", () => {
  const MODEL_OPTION = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-other",
    options: [
      { value: "claude-other", name: "Other" },
      { group: "g", name: "Group", options: [{ value: "claude-test", name: "Test" }] },
    ],
  };
  const EFFORT_OPTION = {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  };

  it("sets the turn's model and effort where the agent offers them, and only when they change", async () => {
    const { client, agent, start, idle } = setup({ configOptions: [MODEL_OPTION, EFFORT_OPTION] });
    await start();
    await client.prompt(PORT, turn("one", { effort: "high" }));
    await idle();
    await client.prompt(PORT, turn("two", { conversation: "sess_1", effort: "high" }));
    await idle();
    expect(agent.calls("session/set_config_option")).toEqual([
      { sessionId: "sess_1", configId: "model", value: "claude-test" },
      { sessionId: "sess_1", configId: "effort", value: "high" },
    ]);
  });

  it("refuses a model the agent does not offer, and leaves an effort it does not offer to the broker", async () => {
    const { client, agent, start, log } = setup({
      configOptions: [
        { ...MODEL_OPTION, options: [{ value: "claude-other", name: "Other" }] },
        EFFORT_OPTION,
      ],
    });
    await start();
    expect(await client.prompt(PORT, turn("one"))).toEqual({
      kind: "refused",
      detail: "the agent refused the prompt: the agent does not offer the model claude-test",
    });
    const effortOnly = setup({ configOptions: [EFFORT_OPTION] });
    await effortOnly.start();
    expect(await effortOnly.client.prompt(PORT, turn("one", { effort: "max" }))).toMatchObject({
      kind: "held",
    });
    expect(effortOnly.agent.calls("session/set_config_option")).toEqual([]);
    expect(effortOnly.log).toHaveBeenCalledWith(
      "acp: the agent does not offer the effort max; the broker holds the run's",
    );
    expect(agent.calls("session/prompt")).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it("sets nothing for a harness that names no setting, an agent that offers none, or a turn with no effort", async () => {
    const bare = setup(
      { configOptions: [MODEL_OPTION, EFFORT_OPTION] },
      (({ model: _model, effort: _effort, ...rest }) => rest)(TEST_ACP_HARNESS),
    );
    await bare.start();
    await bare.client.prompt(PORT, turn("one", { effort: "high" }));
    await bare.idle();
    const none = setup({
      configOptions: [{ id: "x", name: "X", type: "boolean", currentValue: true }],
    });
    await none.start();
    await none.client.prompt(PORT, turn("one", { effort: "high" }));
    await none.idle();
    const noEffort = setup({ configOptions: [EFFORT_OPTION] });
    await noEffort.start();
    await noEffort.client.prompt(PORT, turn("one"));
    await noEffort.idle();
    for (const run of [bare, none, noEffort]) {
      expect(run.agent.calls("session/set_config_option")).toEqual([]);
    }
  });

  it("follows the settings the agent reports changed", async () => {
    const { client, agent, start, idle } = setup({
      configOptions: [EFFORT_OPTION],
      async onPrompt(current) {
        current.update({
          sessionUpdate: "config_option_update",
          configOptions: [{ ...EFFORT_OPTION, currentValue: "high" }],
        });
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("one"));
    await idle();
    await client.prompt(PORT, turn("two", { conversation: "sess_1", effort: "high" }));
    await idle();
    expect(agent.calls("session/set_config_option")).toEqual([]);
  });
});

describe("permissions", () => {
  async function asked(
    options: NonNullable<ScriptedAgentOptions["onPrompt"]>,
    harness = TEST_ACP_HARNESS,
  ) {
    const run = setup({ onPrompt: options }, harness);
    await run.start();
    await run.client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(run.kinds()).toContain("permission_asked"));
    return run;
  }

  const CALL = {
    toolCallId: "call_1",
    kind: "edit",
    title: "Edit .env",
    locations: [{ path: "/workspace/.env" }, { path: "/workspace/.env" }],
    rawInput: { path: "/workspace/.env" },
  };

  it("holds the call with its kind, paths, and input, and allows it once, never always", async () => {
    let outcome: unknown;
    const { client, events, idle } = await asked(async (current) => {
      outcome = await current.requestPermission(CALL);
      return "end_turn";
    });
    const ask = events.find((event) => event.kind === "permission_asked");
    expect(ask).toEqual({
      kind: "permission_asked",
      requestId: "acp_req_1",
      permission: "edit",
      callId: "call_1",
      patterns: ["/workspace/.env"],
      metadata: { kind: "edit" },
      input: { path: "/workspace/.env" },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool_part",
        part: expect.objectContaining({ callId: "call_1", tool: "edit", status: "pending" }),
      }),
    );
    expect(await client.replyHeld(PORT, "acp_req_1", "once", null)).toBe(true);
    await idle();
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    // Answered once only.
    expect(await client.replyHeld(PORT, "acp_req_1", "once", null)).toBe(false);
  });

  it("rejects once, and cancels where the agent offers no once option", async () => {
    const outcomes: unknown[] = [];
    const { client, idle } = await asked(async (current) => {
      outcomes.push(await current.requestPermission({ toolCallId: "a" }));
      outcomes.push(
        await current.requestPermission({ toolCallId: "b" }, [
          { optionId: "always", name: "Always", kind: "allow_always" },
        ]),
      );
      return "end_turn";
    });
    expect(await client.replyHeld(PORT, "acp_req_1", "reject", "no")).toBe(true);
    await vi.waitFor(() => expect(outcomes).toHaveLength(1));
    expect(await client.replyHeld(PORT, "acp_req_2", "once", null)).toBe(true);
    await idle();
    expect(outcomes).toEqual([
      { outcome: { outcome: "selected", optionId: "reject" } },
      { outcome: { outcome: "cancelled" } },
    ]);
  });

  it("cancels a request it cannot read", async () => {
    let outcome: unknown;
    const run = setup({
      async onPrompt(current) {
        outcome = (
          await current.request("session/request_permission", { sessionId: current.sessionId })
        ).result;
        return "end_turn";
      },
    });
    await run.start();
    await run.client.prompt(PORT, turn("go"));
    await run.idle();
    expect(outcome).toEqual({ outcome: { outcome: "cancelled" } });
    expect(run.events).toContainEqual({
      kind: "homeless",
      wireKind: "session/request_permission/unreadable",
    });
  });

  it("answers nothing for a request it does not hold, or one the agent withdrew", async () => {
    const { client, agent, events } = await asked(async (current) => {
      void current.requestPermission({ toolCallId: "a" });
      await current.cancelled;
      return "cancelled";
    });
    expect(await client.replyHeld(PORT, "acp_req_9", "once", null)).toBe(false);
    expect(
      await client.replyQuestion(PORT, "acp_req_1", { kind: "dismiss", reason: "dismissed" }),
    ).toBe(false);
    agent.notify("$/cancel_request", { requestId: 1 });
    await vi.waitFor(() =>
      expect(events.at(-1)).toEqual({ kind: "permission_replied", requestId: "acp_req_1" }),
    );
    expect(await client.replyHeld(PORT, "acp_req_1", "once", null)).toBe(false);
  });

  it("cannot answer once the agent's connection closed", async () => {
    const { client, pair } = await asked(async (current) => {
      await current.requestPermission({ toolCallId: "a" });
      return "end_turn";
    });
    pair.client.close();
    expect(await client.replyHeld(PORT, "acp_req_1", "once", null)).toBe(false);
  });

  it("sends the refusal as a follow-up where refusing ends the agent's turn, a bounded number of times", async () => {
    const harness = { ...TEST_ACP_HARNESS, rejectEndsTurn: true };
    const run = setup(
      {
        async onPrompt(current) {
          await current.requestPermission({ toolCallId: `c_${current.text.length}` });
          return "cancelled";
        },
      },
      harness,
    );
    await run.start();
    await run.client.prompt(PORT, turn("go"));
    for (let answer = 1; answer <= MAX_REJECTION_FOLLOW_UPS + 1; answer += 1) {
      await vi.waitFor(() =>
        expect(run.events.filter((event) => event.kind === "permission_asked")).toHaveLength(
          answer,
        ),
      );
      await run.client.replyHeld(
        PORT,
        `acp_req_${answer}`,
        "reject",
        answer === 1 ? "use git instead" : null,
      );
    }
    await run.idle();
    const prompts = run.agent.calls("session/prompt").map((call) => call.prompt);
    expect(prompts).toEqual([
      [{ type: "text", text: "go" }],
      [{ type: "text", text: rejectionFollowUp("use git instead") }],
      [{ type: "text", text: rejectionFollowUp(null) }],
      [{ type: "text", text: rejectionFollowUp(null) }],
    ]);
    expect(run.kinds().filter((kind) => kind === "session_idle")).toHaveLength(1);
    expect(rejectionFollowUp("  ")).toBe(rejectionFollowUp(null));
  });

  it("sends no follow-up where the turn did not end on the refusal, or the harness carries on by itself", async () => {
    const ending = setup(
      {
        async onPrompt(current) {
          await current.requestPermission({ toolCallId: "a" });
          return "end_turn";
        },
      },
      { ...TEST_ACP_HARNESS, rejectEndsTurn: true },
    );
    await ending.start();
    await ending.client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(ending.kinds()).toContain("permission_asked"));
    await ending.client.replyHeld(PORT, "acp_req_1", "reject", null);
    await ending.idle();
    const carrying = await asked(async (current) => {
      await current.requestPermission({ toolCallId: "a" });
      return "cancelled";
    });
    await carrying.client.replyHeld(PORT, "acp_req_1", "reject", null);
    await carrying.idle();
    for (const run of [ending, carrying]) {
      expect(run.agent.calls("session/prompt")).toHaveLength(1);
    }
  });
});

describe("questions", () => {
  const FORM = {
    mode: "form",
    message: "Which database?",
    requestedSchema: {
      type: "object",
      properties: {
        engine: {
          type: "string",
          title: "Engine",
          oneOf: [
            { const: "pg", title: "Postgres", description: "Relational" },
            { const: "sqlite", title: "SQLite" },
          ],
        },
        extras: {
          type: "array",
          title: "Extras",
          items: { type: "string", enum: ["cache", "queue"] },
        },
        replicas: { type: "integer", title: "Replicas", description: "How many replicas?" },
        backups: { type: "boolean", title: "Backups" },
      },
    },
  };

  it("shows a form as the user's questions and answers it with the values the agent offered", async () => {
    let answer: unknown;
    const { client, events, idle, start } = setup({
      async onPrompt(current) {
        answer = await current.elicit({ ...FORM, toolCallId: "call_q" });
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("question_asked"));
    expect(events.at(-1)).toEqual({
      kind: "question_asked",
      requestId: "acp_req_1",
      callId: "call_q",
      askedCount: 4,
      questions: [
        {
          id: "engine",
          header: "Engine",
          text: "Which database?\n\nEngine",
          options: [
            { label: "Postgres", description: "Relational" },
            { label: "SQLite", description: "" },
          ],
          multiple: false,
          allowOther: false,
        },
        {
          id: "extras",
          header: "Extras",
          text: "Extras",
          options: [
            { label: "cache", description: "" },
            { label: "queue", description: "" },
          ],
          multiple: true,
          allowOther: false,
        },
        {
          id: "replicas",
          header: "Replicas",
          text: "How many replicas?",
          options: [],
          multiple: false,
          allowOther: true,
        },
        {
          id: "backups",
          header: "Backups",
          text: "Backups",
          options: [
            { label: "Yes", description: "" },
            { label: "No", description: "" },
          ],
          multiple: false,
          allowOther: false,
        },
      ],
    });
    expect(
      await client.replyQuestion(PORT, "acp_req_1", {
        kind: "answer",
        answers: [["Postgres"], ["cache", "queue"], ["3"], ["Yes"]],
      }),
    ).toBe(true);
    await idle();
    expect(answer).toEqual({
      action: "accept",
      content: { engine: "pg", extras: ["cache", "queue"], replicas: 3, backups: true },
    });
    expect(
      await client.replyQuestion(PORT, "acp_req_1", { kind: "dismiss", reason: "dismissed" }),
    ).toBe(false);
  });

  it("declines a form the user dismissed", async () => {
    let answer: unknown;
    const { client, events, idle, start } = setup({
      async onPrompt(current) {
        answer = await current.elicit(FORM);
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("question_asked"));
    expect(await client.replyHeld(PORT, "acp_req_1", "once", null)).toBe(false);
    await client.replyQuestion(PORT, "acp_req_1", { kind: "dismiss", reason: "dismissed" });
    await idle();
    expect(answer).toEqual({ action: "decline" });
  });

  it("declines a link, a form the card cannot show, and every form for a harness that takes none", async () => {
    const answers: unknown[] = [];
    const script = async (current: ScriptedTurn) => {
      answers.push(await current.elicit({ mode: "url", message: "Sign in", url: "https://x" }));
      answers.push(
        await current.elicit({
          mode: "form",
          message: "m",
          requestedSchema: { properties: { file: { type: "object" } } },
        }),
      );
      answers.push(await current.elicit(FORM));
      return "end_turn";
    };
    const off = setup(
      { onPrompt: script },
      { ...TEST_ACP_HARNESS, questions: { elicitation: false } },
    );
    await off.start();
    await off.client.prompt(PORT, turn("go"));
    await off.idle();
    expect(answers).toEqual([{ action: "decline" }, { action: "decline" }, { action: "decline" }]);
    expect(off.events).toContainEqual({ kind: "homeless", wireKind: "elicitation/create/url" });
  });

  it("cannot answer a form once the agent's connection closed", async () => {
    const { client, events, pair, start } = setup({
      async onPrompt(current) {
        await current.elicit(FORM);
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("question_asked"));
    pair.client.close();
    expect(
      await client.replyQuestion(PORT, "acp_req_1", { kind: "dismiss", reason: "run_ended" }),
    ).toBe(false);
  });

  it("reads forms with no title, no options, and answers left out or unreadable", () => {
    const params = {
      mode: "form",
      message: "",
      requestedSchema: {
        properties: {
          name: { type: "string" },
          count: { type: "number" },
          whole: { type: "integer" },
          pick: { type: "string", enum: ["a", 1] },
          many: { type: "array", items: { anyOf: [{ const: "x", title: "X" }, { title: 3 }] } },
          odd: null,
        },
      },
    };
    expect(formQuestions({ ...params, mode: "url" })).toBeNull();
    expect(formQuestions({ mode: "form" })).toBeNull();
    expect(formQuestions({ mode: "form", requestedSchema: { properties: {} } })).toBeNull();
    const withoutOdd = {
      ...params,
      requestedSchema: { properties: { ...params.requestedSchema.properties, odd: undefined } },
    };
    expect(formQuestions(params)).toBeNull();
    const form = formQuestions({
      ...withoutOdd,
      requestedSchema: {
        properties: Object.fromEntries(
          Object.entries(withoutOdd.requestedSchema.properties).filter(([key]) => key !== "odd"),
        ),
      },
    });
    expect(form?.raw.map((question) => [question.text, question.options])).toEqual([
      ["name", []],
      ["count", []],
      ["whole", []],
      ["pick", [{ label: "a", description: "" }]],
      ["many", [{ label: "X", description: "" }]],
    ]);
    expect(formContent(params, form?.fields ?? [], [[], ["2.5"], ["2.5"], ["a"], ["X"]])).toEqual({
      count: 2.5,
      pick: "a",
      many: ["X"],
    });
    expect(formContent({}, [{ key: "n", type: "number" }], [["many"]])).toEqual({});
  });
});

describe("cancel", () => {
  it("cancels the turn, settles every held request as cancelled, and drops what waited", async () => {
    let outcome: unknown;
    const { client, agent, start, events, idle, kinds } = setup({
      async onPrompt(current) {
        outcome = await current.requestPermission({ toolCallId: "a" });
        await current.cancelled;
        return "cancelled";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(kinds()).toContain("permission_asked"));
    await client.prompt(PORT, turn("queued"));
    expect(await client.abort(PORT, "sess_1")).toBe(true);
    await idle();
    expect(agent.methods()).toContain("session/cancel");
    expect(agent.calls("session/cancel")).toEqual([{ sessionId: "sess_1" }]);
    expect(outcome).toEqual({ outcome: { outcome: "cancelled" } });
    expect(events).toContainEqual({ kind: "permission_replied", requestId: "acp_req_1" });
    expect(agent.calls("session/prompt")).toHaveLength(1);
    expect(events.at(-2)).toMatchObject({ kind: "message_completed", finish: "cancelled" });
  });

  it("settles a waiting form as cancelled when the turn is cancelled", async () => {
    let answer: unknown;
    const { client, start, events, idle } = setup({
      async onPrompt(current) {
        answer = await current.elicit({
          mode: "form",
          message: "?",
          requestedSchema: { properties: { a: { type: "string" } } },
        });
        await current.cancelled;
        return "cancelled";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("question_asked"));
    await client.abort(PORT, "sess_1");
    await idle();
    expect(answer).toEqual({ action: "cancel" });
    expect(events).toContainEqual({ kind: "question_settled", requestId: "acp_req_1" });
  });

  it("cancels an idle conversation without waiting for a turn", async () => {
    const { client, agent, start, idle } = setup();
    await start();
    await client.prompt(PORT, turn("one"));
    await idle();
    expect(await client.abort(PORT, "sess_1")).toBe(true);
    await vi.waitFor(() => expect(agent.methods()).toContain("session/cancel"));
  });

  it("settles a form the agent withdrew", async () => {
    const { client, agent, start, events } = setup({
      async onPrompt(current) {
        void current.elicit({
          mode: "form",
          message: "?",
          requestedSchema: { properties: { a: { type: "string" } } },
        });
        await current.cancelled;
        return "cancelled";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("question_asked"));
    agent.notify("$/cancel_request", { requestId: 1 });
    await vi.waitFor(() =>
      expect(events.at(-1)).toEqual({ kind: "question_settled", requestId: "acp_req_1" }),
    );
  });
});

describe("resume", () => {
  it("resumes the conversation where the agent can, with OnCue's tools again", async () => {
    const { client, agent, start, idle } = setup({
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
    });
    await start();
    expect(await client.prompt(PORT, turn("again", { conversation: "sess_old" }))).toEqual({
      kind: "held",
      conversation: "sess_old",
    });
    await idle();
    expect(agent.methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(agent.calls("session/resume")[0]).toEqual({
      sessionId: "sess_old",
      cwd: "/workspace",
      mcpServers: [{ type: "http", name: "oncue", url: "http://127.0.0.1:7777/mcp", headers: [] }],
    });
  });

  it("loads it where the agent cannot resume, without showing the history it replays", async () => {
    const { client, agent, start, events, idle } = setup({
      history: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } },
      ],
    });
    await start();
    expect(await client.prompt(PORT, turn("again", { conversation: "sess_old" }))).toEqual({
      kind: "held",
      conversation: "sess_old",
    });
    await idle();
    expect(agent.methods()).toEqual(["initialize", "session/load", "session/prompt"]);
    expect(events.filter((event) => event.kind === "text_delta")).toEqual([
      { kind: "text_delta", messageId: "acp_msg_1", partId: "acp_msg_1_text", text: "echo: again" },
    ]);
  });

  it("starts a new conversation where the agent can neither, or its resume fails", async () => {
    const neither = setup({ agentCapabilities: { mcpCapabilities: { http: true } } });
    await neither.start();
    expect(await neither.client.prompt(PORT, turn("again", { conversation: "sess_old" }))).toEqual({
      kind: "held",
      conversation: "sess_1",
    });
    const log = vi.fn();
    // An agent that fails the resume.
    const pair = linePair();
    pair.agent.onLine((line) => {
      const message = JSON.parse(line) as { id: number; method: string };
      const reply = (body: object) =>
        pair.agent.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
      if (message.method === "initialize") {
        reply({
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              mcpCapabilities: { http: true },
              sessionCapabilities: { resume: {} },
            },
          },
        });
      } else if (message.method === "session/resume") {
        reply({ error: { code: -32002, message: "no such session" } });
      } else if (message.method === "session/new") {
        reply({ result: { sessionId: "fresh" } });
      }
    });
    const resuming = createAcpClient(TEST_ACP_HARNESS, {
      connect: async () => pair.client,
      readFile: async () => new Uint8Array(),
      toolUrl: () => "",
      cwd: "/workspace",
      standingInstructions: "",
      log,
    });
    expect(await resuming.prompt(PORT, turn("again", { conversation: "gone" }))).toEqual({
      kind: "held",
      conversation: "fresh",
    });
    expect(log).toHaveBeenCalledWith(
      "acp: could not resume gone: no such session; starting a new conversation",
    );
  });
});

describe("subagents", () => {
  it("reports a child conversation under the run's, tags its events, and cancels it by its id", async () => {
    const release = gate();
    const { client, agent, start, events } = setup({
      async onPrompt(current) {
        current.update({
          sessionUpdate: "subagent_update",
          sessionId: "child_1",
          title: "Explore",
          state: { state: "running" },
        });
        current.update(
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child says" } },
          "child_1",
        );
        await release.wait;
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("text_delta"));
    expect(events.slice(1)).toEqual([
      {
        kind: "session_created",
        sessionId: "child_1",
        parentId: "sess_1",
        title: "Explore",
        agent: null,
      },
      { kind: "message_started", messageId: "acp_msg_1", role: "assistant", sessionId: "child_1" },
      {
        kind: "text_delta",
        messageId: "acp_msg_1",
        partId: "acp_msg_1_text",
        text: "child says",
        sessionId: "child_1",
      },
    ]);
    expect(await client.abort(PORT, "child_1")).toBe(true);
    await vi.waitFor(() =>
      expect(agent.calls("session/cancel")).toEqual([{ sessionId: "child_1" }]),
    );
    release.open();
  });

  it("tags a child's permission request with its conversation", async () => {
    const { client, start, events } = setup({
      async onPrompt(current) {
        await current.requestPermission({ toolCallId: "c" }, PERMISSION_OPTIONS, "child_9");
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("permission_asked"));
    expect(events.at(-1)).toMatchObject({ kind: "permission_asked", sessionId: "child_9" });
  });
});

describe("usage", () => {
  it("reports the relay's count for each answer, and drops the agent's own", async () => {
    const { client, start, events, idle } = setup({
      async onPrompt(current) {
        current.update({ sessionUpdate: "usage_update", used: 100, size: 1000 });
        return "end_turn";
      },
    });
    await start();
    await client.prompt(PORT, turn("go"));
    await idle();
    client.noteAnswerUsage?.({
      messageId: "msg_1",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
    });
    expect(events).toContainEqual({ kind: "homeless", wireKind: "usage_update" });
    expect(events.at(-1)).toEqual({
      kind: "usage_reported",
      usage: { input: 10, output: 5, reasoning: 0, cacheRead: 2, cacheWrite: 1 },
    });
  });
});

describe("events before the bridge subscribes", () => {
  it(`holds at most ${MAX_EARLY_EVENTS}, dropping the oldest and saying so`, async () => {
    const { client, agent, log, controller } = setup();
    await client.health(PORT);
    for (let index = 0; index < MAX_EARLY_EVENTS + 5; index += 1) {
      agent.notify("_vendor/tick", { index });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    const events: RuntimeEvent[] = [];
    void client.subscribe(PORT, (event) => events.push(event), controller.signal);
    expect(events).toHaveLength(MAX_EARLY_EVENTS + 1);
    expect(log).toHaveBeenCalledWith(
      "acp: 5 events from before the bridge subscribed were dropped",
    );
  });

  it("ends a subscription when its signal aborts", async () => {
    const { start, controller } = setup();
    const { ended } = await start();
    controller.abort();
    await expect(ended).resolves.toBeUndefined();
  });
});

describe("a dead agent", () => {
  it("ends every subscription, forgets its requests, and is not healthy until something answers again", async () => {
    const { client, start, pair, kinds } = setup({
      async onPrompt(current) {
        await current.requestPermission({ toolCallId: "a" });
        return "end_turn";
      },
    });
    const { ended: subscription } = await start();
    await client.prompt(PORT, turn("go"));
    await vi.waitFor(() => expect(kinds()).toContain("permission_asked"));
    pair.agent.close();
    await expect(subscription).resolves.toBeUndefined();
    expect(await client.replyHeld(PORT, "acp_req_1", "once", null)).toBe(false);
    expect(await client.abort(PORT, "sess_1")).toBe(false);
    expect(await client.health(PORT)).toEqual({
      kind: "not_yet",
      detail: "the runtime host is not listening yet",
    });
  });

  it("refuses a prompt whose session started as the agent died", async () => {
    const pair = linePair();
    pair.agent.onLine((line) => {
      const message = JSON.parse(line) as { id: number; method: string };
      if (message.method === "initialize") {
        pair.agent.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          }),
        );
      } else {
        pair.agent.close();
      }
    });
    const client = createAcpClient(TEST_ACP_HARNESS, {
      connect: async () => pair.client,
      readFile: async () => new Uint8Array(),
      toolUrl: () => "",
      cwd: "/workspace",
      standingInstructions: "",
    });
    expect(await client.prompt(PORT, turn("hi"))).toEqual({
      kind: "refused",
      detail: "the agent refused the prompt: the agent's connection closed",
    });
  });
});
