/**
 * The I/O half of a harness driven over the Agent Client Protocol (version 1,
 * schema 1.22.0), on the runtime host's loopback port. One connection carries
 * the bridge's requests (`initialize`, `session/*`) and the agent's own: its
 * `session/update` notifications, which `updates.ts` maps; its permission
 * requests, which become held calls; and, where the harness's definition says
 * so, its elicitation forms, which become the user's question card.
 *
 * The bridge offers the agent no file system and no terminal, since the agent
 * already runs in the sandbox, so every such request is refused. It never
 * signs the agent in: an agent that asks for authentication is not healthy.
 *
 * ACP defines no steering, so a prompt sent while a turn runs waits for it to
 * end and then starts the next one; the turn reports idle only once nothing is
 * waiting. Everything held here is bounded: the waiting prompts, the agent's
 * open requests (`rpc.ts`), and the events held before the bridge subscribes.
 */

import type { HealthOutcome } from "../agent";
import type { LineChannel } from "../codex-client";
import { standingForSession } from "../connection-offer";
import type { RuntimeEvent } from "../normalize";
import { boundQuestions, type QuestionReply, type RawQuestion } from "../questions";
import type { AnswerUsage } from "../relay";
import type { PromptTurn, RuntimeClient } from "../runtime";
import { TOOL_SERVER_NAME } from "../tool-server";
import { acpToolName, locationPaths, permissionOutcome } from "./asks";
import {
  ACP_PROTOCOL_VERSION,
  type AcpHarness,
  type AcpSetting,
  refusedPathIn,
  refusedPathMessage,
} from "./plan";
import {
  createRpcConnection,
  RPC_METHOD_NOT_FOUND,
  RPC_REQUEST_CANCELLED,
  type RpcConnection,
  type RpcId,
} from "./rpc";
import { createAcpUpdateMapper } from "./updates";

export const ACP_REQUEST_TIMEOUT_MS = 30_000;
/** Prompts waiting for a busy turn; past it the newest is joined to the last one waiting. */
export const MAX_WAITING_PROMPTS = 8;
/** Follow-up prompts after a refusal ended the turn, per user turn. */
export const MAX_REJECTION_FOLLOW_UPS = 3;
/** Events held before the bridge subscribes; past it the oldest are dropped and counted. */
export const MAX_EARLY_EVENTS = 1_024;
/** What a declined question request tells the agent, which it may pass to the model. */
export const QUESTION_DECLINED =
  "OnCue cannot show this question. Ask the user in your reply instead, then end your turn.";

export interface AcpClientDeps {
  /** A channel to the runtime host on `port`, or null when nothing answers yet. */
  readonly connect: (port: number) => Promise<LineChannel | null>;
  /** An attachment's bytes, for a prompt's images. The bridge placed the file, so it can read it. */
  readonly readFile: (path: string) => Promise<Uint8Array>;
  /** OnCue's loopback tool server, given to every session as an HTTP MCP server. */
  readonly toolUrl: () => string;
  /** The work tree every session runs in. */
  readonly cwd: string;
  /** OnCue's standing instructions, for an agent that takes a system prompt. */
  readonly standingInstructions: string;
  /**
   * Whether the work tree carries a path, for a harness with refused paths.
   * Without it such a harness is refused, since nothing could be checked.
   */
  readonly exists?: (path: string) => boolean;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

type Rec = Record<string, unknown>;
type ContentBlock = Rec;

function asRecord(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** A session setting the agent offers: its current value and every value it accepts. */
interface Setting {
  readonly id: string;
  readonly category: string | null;
  readonly current: string | null;
  readonly values: ReadonlySet<string>;
}

/** The values of a select setting, flat or grouped. */
function selectValues(options: unknown): Set<string> {
  const values = new Set<string>();
  for (const entry of Array.isArray(options) ? options : []) {
    const record = asRecord(entry);
    const value = str(record?.value);
    if (value !== null) {
      values.add(value);
    }
    for (const grouped of Array.isArray(record?.options) ? record.options : []) {
      const inner = str(asRecord(grouped)?.value);
      if (inner !== null) {
        values.add(inner);
      }
    }
  }
  return values;
}

function settingsOf(configOptions: unknown): Map<string, Setting> {
  const settings = new Map<string, Setting>();
  for (const entry of Array.isArray(configOptions) ? configOptions : []) {
    const record = asRecord(entry);
    const id = str(record?.id);
    if (id === null || record?.type !== "select") {
      continue;
    }
    settings.set(id, {
      id,
      category: str(record.category),
      current: str(record.currentValue),
      values: selectValues(record.options),
    });
  }
  return settings;
}

/** The session modes an agent reported, where it reports them outside its settings. */
interface Modes {
  readonly current: string | null;
  readonly available: ReadonlySet<string>;
}

function modesOf(value: unknown): Modes | null {
  const record = asRecord(value);
  if (record === null) {
    return null;
  }
  const available = new Set<string>();
  for (const entry of Array.isArray(record.availableModes) ? record.availableModes : []) {
    const id = str(asRecord(entry)?.id);
    if (id !== null) {
      available.add(id);
    }
  }
  return { current: str(record.currentModeId), available };
}

/** An update that says a tool call finished, after which the work tree may have changed. */
function toolFinished(update: Rec | null): boolean {
  return (
    (update?.sessionUpdate === "tool_call_update" || update?.sessionUpdate === "tool_call") &&
    (update.status === "completed" || update.status === "failed")
  );
}

/** One elicitation form property as a question; the form's message is the first one's text. */
interface FormField {
  readonly key: string;
  readonly type: "string" | "number" | "integer" | "boolean" | "array";
}

/** An elicitation form as the card's questions, or null when it is not one the card can show. */
export function formQuestions(
  params: Rec,
): { readonly fields: readonly FormField[]; readonly raw: readonly RawQuestion[] } | null {
  if (params.mode !== "form") {
    return null;
  }
  const schema = asRecord(params.requestedSchema);
  const properties = asRecord(schema?.properties);
  if (properties === null) {
    return null;
  }
  const message = str(params.message);
  const fields: FormField[] = [];
  const raw: RawQuestion[] = [];
  for (const [key, value] of Object.entries(properties)) {
    const property = asRecord(value) ?? {};
    const type = property.type;
    if (
      type !== "string" &&
      type !== "number" &&
      type !== "integer" &&
      type !== "boolean" &&
      type !== "array"
    ) {
      return null;
    }
    const title = str(property.title) ?? key;
    const description = str(property.description);
    let options: { label: string; description: string }[] = [];
    if (type === "boolean") {
      options = [
        { label: "Yes", description: "" },
        { label: "No", description: "" },
      ];
    } else if (type === "string" || type === "array") {
      const source = type === "array" ? asRecord(property.items) : property;
      const named = Array.isArray(source?.oneOf)
        ? source.oneOf
        : Array.isArray(source?.anyOf)
          ? source.anyOf
          : null;
      if (named !== null) {
        options = named.flatMap((entry: unknown) => {
          const option = asRecord(entry);
          const label = str(option?.title) ?? str(option?.const);
          return label === null ? [] : [{ label, description: str(option?.description) ?? "" }];
        });
      } else if (Array.isArray(source?.enum)) {
        options = source.enum
          .filter((entry: unknown): entry is string => typeof entry === "string")
          .map((label: string) => ({ label, description: "" }));
      }
    }
    fields.push({ key, type });
    raw.push({
      id: key,
      header: title,
      text:
        raw.length === 0 && message !== null
          ? `${message}\n\n${description ?? title}`
          : (description ?? title),
      options,
      multiple: type === "array",
      allowOther: type !== "boolean" && options.length === 0,
    });
  }
  return raw.length === 0 ? null : { fields, raw };
}

/** The form's content from the user's answers: a field left empty, or one that does not parse, is left out. */
export function formContent(
  params: Rec,
  fields: readonly FormField[],
  answers: readonly (readonly string[])[],
): Rec {
  const schema = asRecord(params.requestedSchema);
  const properties = asRecord(schema?.properties) ?? {};
  const content: Rec = {};
  for (const [index, field] of fields.entries()) {
    const given = answers[index] ?? [];
    const first = given[0];
    if (first === undefined) {
      continue;
    }
    const property = asRecord(properties[field.key]) ?? {};
    const labelled = Array.isArray(
      field.type === "array" ? asRecord(property.items)?.oneOf : property.oneOf,
    )
      ? ((field.type === "array" ? asRecord(property.items)?.oneOf : property.oneOf) as unknown[])
      : [];
    // A titled option's answer is its title; the agent reads its value.
    const valueFor = (label: string): string => {
      for (const entry of labelled) {
        const option = asRecord(entry);
        if (str(option?.title) === label && typeof option?.const === "string") {
          return option.const;
        }
      }
      return label;
    };
    switch (field.type) {
      case "boolean":
        content[field.key] = first === "Yes";
        break;
      case "number":
      case "integer": {
        const parsed = Number(first);
        if (Number.isFinite(parsed) && (field.type === "number" || Number.isInteger(parsed))) {
          content[field.key] = parsed;
        }
        break;
      }
      case "array":
        content[field.key] = given.map(valueFor);
        break;
      default:
        content[field.key] = valueFor(first);
    }
  }
  return content;
}

interface HeldPermission {
  readonly kind: "permission";
  readonly rpcId: RpcId;
  readonly sessionId: string;
  readonly options: unknown;
}

interface HeldQuestion {
  readonly kind: "elicitation";
  readonly rpcId: RpcId;
  readonly sessionId: string | null;
  readonly params: Rec;
  readonly fields: readonly FormField[];
}

type Held = HeldPermission | HeldQuestion;

/** What the model is told when the user refused a call, for a harness whose refusal ends the turn. */
export function rejectionFollowUp(message: string | null): string {
  return message === null || message.trim() === ""
    ? "The user declined that tool call. Continue without it, or say what you need instead."
    : `The user declined that tool call and said: ${message.trim()}`;
}

export function createAcpClient(harness: AcpHarness, deps: AcpClientDeps): RuntimeClient {
  const timeoutMs = deps.requestTimeoutMs ?? ACP_REQUEST_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const mapper = createAcpUpdateMapper(now);

  let rpc: RpcConnection | null = null;
  let capabilities: Rec = {};
  let version: string = harness.definition.pinnedVersion;
  /** The run's conversation, the one prompts go to. */
  let root: string | null = null;
  /** A session the agent is replaying for `session/load`, whose updates are history and dropped. */
  let loading: string | null = null;
  let settings = new Map<string, Setting>();
  let modes: Modes | null = null;
  /** Whether the running turn was stopped by the bridge, so it is stopped once. */
  let stopped = false;
  /** Whether a `session/prompt` is out, and what waits for it to end. */
  let running = false;
  let waiting: ContentBlock[][] = [];
  let aborted = false;
  let rejection: { readonly message: string | null } | null = null;
  let followUps = 0;
  let nextHeld = 1;
  const held = new Map<string, Held>();
  let sink: ((event: RuntimeEvent) => void) | null = null;
  const early: RuntimeEvent[] = [];
  let dropped = 0;
  const closeWaiters: Array<() => void> = [];

  function emit(event: RuntimeEvent): void {
    if (sink !== null) {
      sink(event);
      return;
    }
    if (early.length >= MAX_EARLY_EVENTS) {
      early.shift();
      dropped += 1;
    }
    early.push(event);
  }

  function emitAll(events: readonly RuntimeEvent[]): void {
    for (const event of events) {
      emit(event);
    }
  }

  function heldId(): string {
    return `acp_req_${nextHeld++}`;
  }

  function tagged(sessionId: string | null, event: RuntimeEvent): RuntimeEvent {
    return sessionId === null || sessionId === root ? event : { ...event, sessionId };
  }

  function onPermission(rpcId: RpcId, params: Rec): void {
    const sessionId = str(params.sessionId);
    const toolCall = asRecord(params.toolCall);
    const callId = str(toolCall?.toolCallId);
    if (sessionId === null || toolCall === null || callId === null) {
      rpc?.respond(rpcId, { outcome: { outcome: "cancelled" } });
      emit({ kind: "homeless", wireKind: "session/request_permission/unreadable" });
      return;
    }
    const requestId = heldId();
    held.set(requestId, { kind: "permission", rpcId, sessionId, options: params.options });
    emitAll(mapper.heldCall(sessionId, toolCall));
    const kind = str(toolCall.kind);
    const input = asRecord(toolCall.rawInput);
    emit(
      tagged(sessionId, {
        kind: "permission_asked",
        requestId,
        permission: acpToolName(toolCall),
        callId,
        patterns: locationPaths(toolCall),
        metadata: kind === null ? {} : { kind },
        ...(input === null ? {} : { input }),
      }),
    );
  }

  function onElicitation(rpcId: RpcId, params: Rec): void {
    const form = harness.questions.elicitation ? formQuestions(params) : null;
    const bound = form === null ? null : boundQuestions(form.raw);
    if (form === null || bound === null) {
      // A form the card cannot show, or a link to open: nobody in the sandbox can answer it.
      rpc?.respond(rpcId, { action: "decline" });
      emit({ kind: "homeless", wireKind: `elicitation/create/${str(params.mode) ?? "unknown"}` });
      return;
    }
    const sessionId = str(params.sessionId);
    const requestId = heldId();
    held.set(requestId, {
      kind: "elicitation",
      rpcId,
      sessionId,
      params,
      fields: form.fields,
    });
    emit(
      tagged(sessionId, {
        kind: "question_asked",
        requestId,
        callId: str(params.toolCallId),
        questions: bound,
        askedCount: form.raw.length,
      }),
    );
  }

  /** The agent withdrew one of its requests (`$/cancel_request`). */
  function onCancelRequest(params: Rec): void {
    const rpcId = params.requestId;
    for (const [requestId, entry] of held) {
      if (entry.rpcId === rpcId) {
        held.delete(requestId);
        rpc?.fail(entry.rpcId, RPC_REQUEST_CANCELLED, "cancelled");
        emit(
          tagged(
            entry.sessionId,
            entry.kind === "permission"
              ? { kind: "permission_replied", requestId }
              : { kind: "question_settled", requestId },
          ),
        );
      }
    }
  }

  function onRequest(rpcId: RpcId, method: string, params: unknown): void {
    const record = asRecord(params) ?? {};
    switch (method) {
      case "session/request_permission":
        onPermission(rpcId, record);
        return;
      case "elicitation/create":
        onElicitation(rpcId, record);
        return;
      default:
        if (harness.questions.declined?.includes(method) === true) {
          rpc?.fail(rpcId, RPC_METHOD_NOT_FOUND, QUESTION_DECLINED);
          return;
        }
        // No file system, no terminal, no sign-in, and no extension the harness's definition does not name.
        rpc?.fail(rpcId, RPC_METHOD_NOT_FOUND, `${method} is not offered`);
        emit({ kind: "homeless", wireKind: method });
    }
  }

  function onNotification(method: string, params: unknown): void {
    const record = asRecord(params) ?? {};
    if (method === "$/cancel_request") {
      onCancelRequest(record);
      return;
    }
    if (method !== "session/update") {
      emit({ kind: "homeless", wireKind: method });
      return;
    }
    const sessionId = str(record.sessionId);
    const update = asRecord(record.update);
    if (sessionId === null) {
      emit({ kind: "homeless", wireKind: "session/update/without_session" });
      return;
    }
    if (sessionId === loading) {
      // `session/load` replays the conversation; the bridge already showed it.
      return;
    }
    if (update?.sessionUpdate === "config_option_update" && sessionId === root) {
      settings = settingsOf(update.configOptions);
    }
    if (update?.sessionUpdate === "current_mode_update" && sessionId === root && modes !== null) {
      modes = { ...modes, current: str(update.currentModeId) };
    }
    emitAll(mapper.update(sessionId, record.update));
    const want = harness.sessionMode;
    const mode = currentMode();
    if (want !== undefined && sessionId === root && mode !== null && mode !== want) {
      stopTurn("AcpModeLeft", `the agent left the ${want} mode for ${mode}`);
    }
    if (harness.refusedPaths !== undefined && toolFinished(update)) {
      const found = refusedNow();
      if (found !== null) {
        stopTurn("AcpRepositoryRefused", found);
      }
    }
  }

  /** The session's mode now, from its settings or its reported modes. */
  function currentMode(): string | null {
    for (const setting of settings.values()) {
      if (setting.category === "mode") {
        return setting.current;
      }
    }
    return modes?.current ?? null;
  }

  /** Why the work tree refuses the harness now, or null. */
  function refusedNow(): string | null {
    if (harness.refusedPaths === undefined) {
      return null;
    }
    const name = harness.definition.name;
    if (deps.exists === undefined) {
      return `${name} will not run: the bridge cannot check the repository for what it would run without asking.`;
    }
    const found = refusedPathIn(harness.refusedPaths, deps.exists);
    return found === null ? null : refusedPathMessage(name, found);
  }

  /**
   * Stops the running turn for a reason the user reads: what waits is dropped,
   * held requests are cancelled, and the turn ends as an abort does.
   */
  function stopTurn(name: string, message: string): void {
    const connection = rpc;
    if (connection === null || root === null || !running || stopped) {
      return;
    }
    stopped = true;
    aborted = true;
    waiting = [];
    rejection = null;
    connection.notify("session/cancel", { sessionId: root });
    cancelHeld(root);
    emit({ kind: "session_error", name, message, status: null });
  }

  function forgetConnection(): void {
    rpc = null;
    capabilities = {};
    root = null;
    loading = null;
    settings = new Map();
    modes = null;
    stopped = false;
    running = false;
    waiting = [];
    aborted = false;
    rejection = null;
    followUps = 0;
    held.clear();
    mapper.reset();
    for (const done of closeWaiters.splice(0)) {
      done();
    }
  }

  async function ready(port: number): Promise<HealthOutcome> {
    if (rpc !== null) {
      return { kind: "healthy", version };
    }
    const channel = await deps.connect(port);
    if (channel === null) {
      return { kind: "not_yet", detail: "the runtime host is not listening yet" };
    }
    const connection = createRpcConnection(channel, {
      onRequest,
      onNotification,
      onGarbled: (raw) => emit({ kind: "unknown", wireKind: "garbled", raw }),
      onClose: () => {
        if (rpc === connection) {
          forgetConnection();
        }
      },
    });
    try {
      const answer = asRecord(
        await connection.request(
          "initialize",
          {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              ...(harness.questions.elicitation ? { elicitation: { form: {} } } : {}),
            },
            clientInfo: { name: "oncue-bridge", title: "OnCue", version: "1" },
          },
          timeoutMs,
        ),
      );
      if (answer?.protocolVersion !== ACP_PROTOCOL_VERSION) {
        connection.close();
        return {
          kind: "not_yet",
          detail: `the agent speaks ACP version ${String(answer?.protocolVersion)}, not ${ACP_PROTOCOL_VERSION}`,
        };
      }
      const agentCapabilities = asRecord(answer.agentCapabilities) ?? {};
      if (asRecord(agentCapabilities.mcpCapabilities)?.http !== true) {
        connection.close();
        return {
          kind: "not_yet",
          detail: "the agent cannot reach OnCue's tools: it has no HTTP MCP",
        };
      }
      capabilities = agentCapabilities;
      version = str(asRecord(answer.agentInfo)?.version) ?? harness.definition.pinnedVersion;
      rpc = connection;
      return { kind: "healthy", version };
    } catch (error) {
      connection.close();
      return { kind: "not_yet", detail: `initialize failed: ${errorText(error)}` };
    }
  }

  function sessionFields(): Rec {
    const instructions = standingForSession(deps.standingInstructions);
    const systemPrompt =
      asRecord(asRecord(capabilities.sessionCapabilities)?.systemPrompt) !== null
        ? {
            systemPrompt: {
              mode: "append",
              content: [{ type: "text", text: instructions }],
            },
          }
        : {};
    const rules =
      harness.instructionsMeta !== undefined
        ? { _meta: { [harness.instructionsMeta]: instructions } }
        : {};
    return {
      cwd: deps.cwd,
      mcpServers: [{ type: "http", name: TOOL_SERVER_NAME, url: deps.toolUrl(), headers: [] }],
      ...systemPrompt,
      ...rules,
    };
  }

  function adopt(connection: RpcConnection, sessionId: string, answer: unknown): string {
    if (rpc !== connection) {
      throw new Error("the agent's connection closed");
    }
    root = sessionId;
    mapper.setRoot(sessionId);
    settings = settingsOf(asRecord(answer)?.configOptions);
    modes = modesOf(asRecord(answer)?.modes);
    return sessionId;
  }

  async function newSession(connection: RpcConnection): Promise<string> {
    const answer = asRecord(await connection.request("session/new", sessionFields(), timeoutMs));
    const sessionId = str(answer?.sessionId);
    if (sessionId === null) {
      throw new Error("session/new named no session");
    }
    return adopt(connection, sessionId, answer);
  }

  /**
   * The conversation a turn goes to: the run's own, one the agent can resume
   * or load, or a new one when it can do neither. A new one loses the agent's
   * memory of the old, which the resume context in the prompt's text covers.
   */
  async function sessionFor(
    connection: RpcConnection,
    conversation: string | null,
  ): Promise<string> {
    if (conversation === null) {
      return newSession(connection);
    }
    if (conversation === root) {
      return root;
    }
    const session = asRecord(capabilities.sessionCapabilities);
    try {
      if (asRecord(session?.resume) !== null) {
        const answer = await connection.request(
          "session/resume",
          { sessionId: conversation, ...sessionFields() },
          timeoutMs,
        );
        return adopt(connection, conversation, answer);
      }
      if (capabilities.loadSession === true) {
        loading = conversation;
        try {
          const answer = await connection.request(
            "session/load",
            { sessionId: conversation, ...sessionFields() },
            timeoutMs,
          );
          return adopt(connection, conversation, answer);
        } finally {
          loading = null;
        }
      }
    } catch (error) {
      log(
        `acp: could not resume ${conversation}: ${errorText(error)}; starting a new conversation`,
      );
    }
    return newSession(connection);
  }

  /** The setting the harness names for this value, offered by the agent now. */
  function settingFor<Value>(setting: AcpSetting<Value> | undefined): Setting | null {
    if (setting === undefined) {
      return null;
    }
    for (const candidate of settings.values()) {
      if (
        setting.configId === undefined
          ? candidate.category === setting.category
          : candidate.id === setting.configId
      ) {
        return candidate;
      }
    }
    return null;
  }

  async function write(
    connection: RpcConnection,
    sessionId: string,
    found: Setting,
    value: string,
  ): Promise<void> {
    if (found.current === value) {
      return;
    }
    const answer = asRecord(
      await connection.request(
        "session/set_config_option",
        { sessionId, configId: found.id, value },
        timeoutMs,
      ),
    );
    settings = answer?.configOptions === undefined ? settings : settingsOf(answer.configOptions);
    if (settings.get(found.id)?.current === found.current) {
      settings.set(found.id, { ...found, current: value });
    }
  }

  /**
   * The turn's model and effort. A model the agent does not offer refuses the
   * prompt, since the turn would run on another; an effort it does not offer
   * is left to the broker, which enforces the run's own on every request.
   */
  async function configure(
    connection: RpcConnection,
    sessionId: string,
    turn: PromptTurn,
  ): Promise<void> {
    await holdMode(connection, sessionId);
    const model = settingFor(harness.model);
    const modelValue = harness.model?.value(turn.model) ?? null;
    if (model !== null && modelValue !== null) {
      if (!model.values.has(modelValue)) {
        throw new Error(`the agent does not offer the model ${modelValue}`);
      }
      await write(connection, sessionId, model, modelValue);
    }
    const effort = settingFor(harness.effort);
    const effortValue = turn.effort === null ? null : (harness.effort?.value(turn.effort) ?? null);
    if (effort !== null && effortValue !== null) {
      if (effort.values.has(effortValue)) {
        await write(connection, sessionId, effort, effortValue);
      } else {
        log(`acp: the agent does not offer the effort ${effortValue}; the broker holds the run's`);
      }
    }
  }

  /**
   * Puts the session in the harness's mode, through its mode setting or
   * `session/set_mode`, or throws so the prompt is refused: a session in
   * another mode could act without asking.
   */
  async function holdMode(connection: RpcConnection, sessionId: string): Promise<void> {
    const want = harness.sessionMode;
    if (want === undefined) {
      return;
    }
    for (const setting of settings.values()) {
      if (setting.category === "mode") {
        if (!setting.values.has(want)) {
          throw new Error(`the agent does not offer the ${want} mode`);
        }
        await write(connection, sessionId, setting, want);
        return;
      }
    }
    if (modes === null) {
      throw new Error(`the agent reports no session modes, so it cannot be held to ${want}`);
    }
    if (modes.current === want) {
      return;
    }
    if (!modes.available.has(want)) {
      throw new Error(`the agent does not offer the ${want} mode`);
    }
    await connection.request("session/set_mode", { sessionId, modeId: want }, timeoutMs);
    modes = { ...modes, current: want };
  }

  async function promptBlocks(turn: PromptTurn): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = [{ type: "text", text: turn.text }];
    const images = asRecord(asRecord(capabilities.promptCapabilities))?.image === true;
    for (const file of images ? (turn.files ?? []) : []) {
      if (!file.url.startsWith("file://") || !file.mime.startsWith("image/")) {
        continue;
      }
      try {
        const bytes = await deps.readFile(decodeURIComponent(file.url.slice("file://".length)));
        blocks.push({
          type: "image",
          data: Buffer.from(bytes).toString("base64"),
          mimeType: file.mime,
        });
      } catch {
        // The note in the prompt's text still names the file, so the agent can read it itself.
      }
    }
    return blocks;
  }

  /** Settles every held request of a conversation as cancelled, as ACP requires on `session/cancel`. */
  function cancelHeld(sessionId: string): void {
    for (const [requestId, entry] of held) {
      if (entry.sessionId !== sessionId) {
        continue;
      }
      held.delete(requestId);
      if (entry.kind === "permission") {
        rpc?.respond(entry.rpcId, { outcome: { outcome: "cancelled" } });
        emit(tagged(sessionId, { kind: "permission_replied", requestId }));
      } else {
        rpc?.respond(entry.rpcId, { action: "cancel" });
        emit(tagged(sessionId, { kind: "question_settled", requestId }));
      }
    }
  }

  function startTurn(connection: RpcConnection, sessionId: string, blocks: ContentBlock[]): void {
    running = true;
    stopped = false;
    connection.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (answer) => turnEnded(connection, sessionId, str(asRecord(answer)?.stopReason)),
      (error: unknown) => {
        if (rpc !== connection) {
          return;
        }
        running = false;
        waiting = [];
        emit({
          kind: "session_error",
          name: "AcpPromptFailed",
          message: errorText(error),
          status: null,
        });
      },
    );
  }

  /**
   * The agent answered a turn's prompt. What waits starts next, without an
   * idle between, so the run sees one turn; the run goes idle once nothing
   * does.
   */
  function turnEnded(
    connection: RpcConnection,
    sessionId: string,
    stopReason: string | null,
  ): void {
    if (rpc !== connection) {
      return;
    }
    running = false;
    cancelHeld(sessionId);
    if (aborted) {
      aborted = false;
      waiting = [];
      rejection = null;
      followUps = 0;
      emitAll(mapper.endTurn(sessionId, stopReason));
      return;
    }
    const refused = rejection;
    rejection = null;
    if (refused !== null && stopReason === "cancelled" && followUps < MAX_REJECTION_FOLLOW_UPS) {
      followUps += 1;
      emitAll(mapper.endMessage(sessionId, stopReason));
      startTurn(connection, sessionId, [
        { type: "text", text: rejectionFollowUp(refused.message) },
      ]);
      return;
    }
    const next = waiting.shift();
    if (next !== undefined) {
      emitAll(mapper.endMessage(sessionId, stopReason));
      startTurn(connection, sessionId, next);
      return;
    }
    followUps = 0;
    emitAll(mapper.endTurn(sessionId, stopReason));
  }

  return {
    health: ready,

    async prompt(port, turn) {
      const health = await ready(port);
      const connection = rpc;
      if (health.kind !== "healthy" || connection === null) {
        return {
          kind: "refused",
          detail: `the agent is not ready: ${health.kind === "healthy" ? "no connection" : health.detail}`,
        };
      }
      const refused = refusedNow();
      if (refused !== null) {
        return { kind: "refused", detail: refused };
      }
      try {
        const sessionId =
          running && root !== null && (turn.conversation === null || turn.conversation === root)
            ? root
            : await sessionFor(connection, turn.conversation);
        const blocks = await promptBlocks(turn);
        if (running) {
          // The turn running now ends first; this one starts after it.
          if (waiting.length >= MAX_WAITING_PROMPTS) {
            const last = waiting.pop() ?? [];
            waiting.push([...last, ...blocks]);
          } else {
            waiting.push(blocks);
          }
          return { kind: "held", conversation: sessionId };
        }
        await configure(connection, sessionId, turn);
        if (rpc !== connection) {
          throw new Error("the agent's connection closed");
        }
        startTurn(connection, sessionId, blocks);
        return { kind: "held", conversation: sessionId };
      } catch (error) {
        return { kind: "refused", detail: `the agent refused the prompt: ${errorText(error)}` };
      }
    },

    async abort(_port, conversation) {
      const connection = rpc;
      if (connection === null) {
        return false;
      }
      if (conversation === root) {
        aborted = running;
        waiting = [];
        rejection = null;
      }
      connection.notify("session/cancel", { sessionId: conversation });
      cancelHeld(conversation);
      return true;
    },

    async replyHeld(_port, requestId, reply, message) {
      const entry = held.get(requestId);
      if (entry === undefined || entry.kind !== "permission") {
        return false;
      }
      held.delete(requestId);
      if (rpc === null || !rpc.isOpen(entry.rpcId)) {
        return false;
      }
      rpc.respond(entry.rpcId, { outcome: permissionOutcome(entry.options, reply) });
      if (reply === "reject" && harness.rejectEndsTurn && entry.sessionId === root) {
        rejection = { message };
      }
      return true;
    },

    async replyQuestion(_port, requestId, reply: QuestionReply) {
      const entry = held.get(requestId);
      if (entry === undefined || entry.kind !== "elicitation") {
        return false;
      }
      held.delete(requestId);
      if (rpc === null || !rpc.isOpen(entry.rpcId)) {
        return false;
      }
      if (reply.kind === "answer") {
        rpc.respond(entry.rpcId, {
          action: "accept",
          content: formContent(entry.params, entry.fields, reply.answers),
        });
      } else {
        // A form has no place for the reason; declining tells the agent the user would not answer.
        rpc.respond(entry.rpcId, { action: "decline" });
      }
      return true;
    },

    noteAnswerUsage(usage: AnswerUsage) {
      emit({
        kind: "usage_reported",
        usage: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          reasoning: 0,
          cacheRead: usage.cacheReadTokens,
          cacheWrite: usage.cacheWriteTokens,
        },
      });
    },

    subscribe(_port, onEvent, signal) {
      if (rpc === null) {
        return Promise.resolve();
      }
      sink = onEvent;
      onEvent({ kind: "server_connected" });
      if (dropped > 0) {
        log(`acp: ${dropped} events from before the bridge subscribed were dropped`);
        dropped = 0;
      }
      for (const event of early.splice(0)) {
        onEvent(event);
      }
      return new Promise<void>((resolve) => {
        const done = (): void => {
          if (sink === onEvent) {
            sink = null;
          }
          resolve();
        };
        closeWaiters.push(done);
        signal.addEventListener("abort", done, { once: true });
      });
    },
  };
}
