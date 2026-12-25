/**
 * A scripted Agent Client Protocol agent for the adapter's tests: it answers
 * `initialize` and the `session/*` methods as protocol version 1 describes
 * them, and hands each prompt to a script that streams updates, asks for
 * permission or a form, and says how the turn ends. It runs in the test's own
 * process over a line pair, or as a real child process (`scripted-agent-main.ts`).
 *
 * It records every message the client sent, so a test can check exactly what
 * the bridge asked of the agent.
 */

import type { LineChannel } from "../codex-client";
import type { RuntimeId } from "../runtime";
import type { AcpHarness } from "./plan";

type Rec = Record<string, unknown>;

export interface ScriptedTurn {
  readonly sessionId: string;
  /** The prompt's content blocks. */
  readonly prompt: readonly Rec[];
  /** The prompt's text blocks, joined. */
  readonly text: string;
  /** Sends one `session/update` for this session, or another one. */
  update(update: Rec, sessionId?: string): void;
  /** Asks for permission and resolves with the client's outcome. */
  requestPermission(toolCall: Rec, options?: readonly Rec[], sessionId?: string): Promise<Rec>;
  /** Sends an elicitation and resolves with the client's answer. */
  elicit(params: Rec): Promise<Rec>;
  /** Sends any request and resolves with the client's answer or error. */
  request(
    method: string,
    params: unknown,
  ): Promise<{ readonly result?: unknown; readonly error?: Rec }>;
  /** Resolves once the client cancels this turn (`session/cancel`). */
  readonly cancelled: Promise<void>;
}

export interface ScriptedAgentOptions {
  readonly protocolVersion?: number;
  readonly agentCapabilities?: Rec;
  readonly agentInfo?: Rec | null;
  /** The settings each new session starts with (`configOptions`). */
  readonly configOptions?: readonly Rec[];
  /** The session modes each new session reports (`modes`), and `session/set_mode` changes. */
  readonly modes?: { readonly currentModeId: string; readonly availableModes: readonly Rec[] };
  /** Fails `initialize` with this message. */
  readonly initializeError?: string;
  /** Fails `session/new` with this message, as an agent that wants a sign-in does. */
  readonly newSessionError?: string;
  /** Updates replayed by `session/load` before it answers. */
  readonly history?: readonly Rec[];
  /** Runs one prompt; resolves with the turn's stop reason. */
  readonly onPrompt?: (turn: ScriptedTurn) => Promise<string>;
}

/** The standard options an agent offers for one tool call, once and always. */
export const PERMISSION_OPTIONS: readonly Rec[] = [
  { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
  { optionId: "reject-always", name: "Always reject", kind: "reject_always" },
];

export interface ScriptedAgent {
  /** Every message the client sent, parsed, in order. */
  readonly received: Rec[];
  /** The methods the client called, in order. */
  methods(): string[];
  /** The params of every call of `method`. */
  calls(method: string): Rec[];
  /** Sends a raw line, for a test of what the client does with it. */
  sendLine(line: string): void;
  /** Sends a notification. */
  notify(method: string, params: unknown): void;
}

/** Two ends of an in-memory line channel; closing either closes both. */
export function linePair(): { readonly client: LineChannel; readonly agent: LineChannel } {
  const handlers = {
    client: [] as Array<(line: string) => void>,
    agent: [] as Array<(line: string) => void>,
  };
  const closers: Array<() => void> = [];
  let closed = false;
  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    for (const closer of closers.splice(0)) {
      closer();
    }
  };
  const end = (self: "client" | "agent", other: "client" | "agent"): LineChannel => ({
    send(line) {
      if (closed) {
        return;
      }
      // Lines cross asynchronously, as they do over a socket.
      queueMicrotask(() => {
        if (!closed) {
          for (const handler of handlers[other]) {
            handler(line);
          }
        }
      });
    },
    onLine(handler) {
      handlers[self].push(handler);
    },
    onClose(handler) {
      closers.push(handler);
    },
    close,
  });
  return { client: end("client", "agent"), agent: end("agent", "client") };
}

export function startScriptedAgent(
  channel: LineChannel,
  options: ScriptedAgentOptions = {},
): ScriptedAgent {
  const received: Rec[] = [];
  let nextSession = 1;
  let nextRequest = 1;
  const waiting = new Map<number, (answer: { result?: unknown; error?: Rec }) => void>();
  const cancels = new Map<string, () => void>();
  const configs = new Map<string, Rec[]>();
  const currentModes = new Map<string, string>();

  function send(message: Rec): void {
    channel.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  function request(method: string, params: unknown): Promise<{ result?: unknown; error?: Rec }> {
    const id = nextRequest++;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      send({ id, method, params });
    });
  }

  function newSessionAnswer(sessionId: string): Rec {
    const configOptions = (options.configOptions ?? []).map((option) => ({ ...option }));
    configs.set(sessionId, configOptions);
    if (options.modes === undefined) {
      return { sessionId, configOptions };
    }
    const currentModeId = currentModes.get(sessionId) ?? options.modes.currentModeId;
    currentModes.set(sessionId, currentModeId);
    return {
      sessionId,
      configOptions,
      modes: { currentModeId, availableModes: options.modes.availableModes },
    };
  }

  async function prompt(id: unknown, params: Rec): Promise<void> {
    const sessionId = String(params.sessionId);
    const blocks = Array.isArray(params.prompt) ? (params.prompt as Rec[]) : [];
    let cancel: () => void = () => {};
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    cancels.set(sessionId, cancel);
    const turn: ScriptedTurn = {
      sessionId,
      prompt: blocks,
      text: blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block.text))
        .join("\n"),
      update(update, other) {
        send({ method: "session/update", params: { sessionId: other ?? sessionId, update } });
      },
      async requestPermission(toolCall, offered = PERMISSION_OPTIONS, other) {
        const answer = await request("session/request_permission", {
          sessionId: other ?? sessionId,
          toolCall,
          options: offered,
        });
        return (answer.result as Rec | undefined) ?? { error: answer.error };
      },
      async elicit(elicitation) {
        const answer = await request("elicitation/create", { sessionId, ...elicitation });
        return (answer.result as Rec | undefined) ?? { error: answer.error };
      },
      request,
      cancelled,
    };
    const run =
      options.onPrompt ??
      (async (current: ScriptedTurn) => {
        current.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `echo: ${current.text}` },
        });
        return "end_turn";
      });
    const stopReason = await run(turn);
    cancels.delete(sessionId);
    send({ id, result: { stopReason } });
  }

  function onRequest(id: unknown, method: string, params: Rec): void {
    switch (method) {
      case "initialize":
        if (options.initializeError !== undefined) {
          send({ id, error: { code: -32603, message: options.initializeError } });
          return;
        }
        send({
          id,
          result: {
            protocolVersion: options.protocolVersion ?? 1,
            agentCapabilities: options.agentCapabilities ?? {
              loadSession: true,
              promptCapabilities: { image: true },
              mcpCapabilities: { http: true },
              sessionCapabilities: {},
            },
            authMethods: [],
            ...(options.agentInfo === null
              ? {}
              : { agentInfo: options.agentInfo ?? { name: "scripted", version: "0.0.1" } }),
          },
        });
        return;
      case "session/new":
        if (options.newSessionError !== undefined) {
          send({ id, error: { code: -32000, message: options.newSessionError } });
          return;
        }
        send({ id, result: newSessionAnswer(`sess_${nextSession++}`) });
        return;
      case "session/load":
      case "session/resume": {
        const sessionId = String(params.sessionId);
        if (method === "session/load") {
          for (const update of options.history ?? []) {
            send({ method: "session/update", params: { sessionId, update } });
          }
        }
        const { sessionId: _named, ...answer } = newSessionAnswer(sessionId);
        send({ id, result: answer });
        return;
      }
      case "session/set_mode": {
        if (options.modes === undefined) {
          send({ id, error: { code: -32601, message: `${method} not found` } });
          return;
        }
        currentModes.set(String(params.sessionId), String(params.modeId));
        send({ id, result: {} });
        return;
      }
      case "session/set_config_option": {
        const sessionId = String(params.sessionId);
        const configOptions = (configs.get(sessionId) ?? []).map((option) =>
          option.id === params.configId ? { ...option, currentValue: params.value } : option,
        );
        configs.set(sessionId, configOptions);
        send({ id, result: { configOptions } });
        return;
      }
      case "session/prompt":
        void prompt(id, params);
        return;
      default:
        send({ id, error: { code: -32601, message: `${method} not found` } });
    }
  }

  channel.onLine((line) => {
    const message = JSON.parse(line) as Rec;
    received.push(message);
    const method = typeof message.method === "string" ? message.method : null;
    const params = (message.params ?? {}) as Rec;
    if (method === null) {
      waiting.get(Number(message.id))?.({
        ...("result" in message ? { result: message.result } : {}),
        ...("error" in message ? { error: message.error as Rec } : {}),
      });
      waiting.delete(Number(message.id));
      return;
    }
    if (!("id" in message)) {
      if (method === "session/cancel") {
        cancels.get(String(params.sessionId))?.();
      }
      return;
    }
    onRequest(message.id, method, params);
  });

  return {
    received,
    methods: () =>
      received.flatMap((message) => (typeof message.method === "string" ? [message.method] : [])),
    calls: (method) =>
      received
        .filter((message) => message.method === method)
        .map((message) => (message.params ?? {}) as Rec),
    sendLine: (line) => channel.send(line),
    notify: (method, params) => send({ method, params }),
  };
}

/** A harness for the adapter's tests: every ACP fact OnCue reads, and no real binary. */
export const TEST_ACP_HARNESS: AcpHarness = {
  definition: {
    id: "acp-test" as RuntimeId,
    name: "Scripted ACP agent",
    pinnedVersion: "0.0.1",
    inImage: false,
    installedByDefault: false,
    providers: ["anthropic"],
    effortLevels: ["low", "high"],
    images: true,
    holdsToolCalls: true,
    liveModelSwitch: false,
    subagents: [],
    subagentStartsHeld: false,
    permissionAsks: "actions",
    control: "acp",
    port: 4098,
    spawn: {
      kind: "hosted",
      binary: "/opt/acp-test/bin/agent",
      envKeys: ["ACP_TEST_BASE_URL"],
      placeholderKeys: ["ACP_TEST_API_KEY"],
      freshDirKeys: [],
    },
    localBinaryVariable: null,
  },
  args: () => ["acp"],
  env: (options) => ({
    ACP_TEST_BASE_URL: `http://127.0.0.1:${options.relayPort}`,
    ACP_TEST_API_KEY: "oncue-relay",
  }),
  presentToolName: (name) => `oncue__${name}`,
  toolCategories: { Shell: "shell" },
  model: { category: "model", value: (model) => model.modelId },
  effort: { configId: "effort", category: "thought_level", value: (effort) => effort },
  questions: { elicitation: true },
  rejectEndsTurn: false,
};
