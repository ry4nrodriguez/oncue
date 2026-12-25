/**
 * The OpenCode runtime adapter (`runtime.ts`): the pure `OPENCODE_RUNTIME` and
 * the OpenCode server's client. No caller sees OpenCode's HTTP shapes; SSE
 * frames are parsed in `opencode-wire.ts`. The supervisor starts the agent as
 * uid 1001 and re-enforces the environment allowlist `plannedRuntimeSpawn`
 * plans.
 */

import { randomBytes } from "node:crypto";
import { RUNTIME_CATALOG } from "@oncue/protocol";
import { HARNESS_DEFINITIONS } from "@oncue/protocol/harnesses";
import type { PromptOutcome, SpawnRequest } from "./agent";
import { classifyOpenCodeAsk } from "./ask-category";
import { standingForSession } from "./connection-offer";
import type { ModelGrantCatalogEntry, ModelGrantSpec } from "./frames";
import { harnessInputLimit } from "./model-limits";
import { parsePendingPermissions, parsePendingQuestions, parseServerEvent } from "./opencode-wire";
import {
  browserCategories,
  type InstructionsFile,
  type RuntimeClient,
  type RuntimeModel,
  type RuntimePlan,
  type RuntimeSpawnOptions,
  type SubagentSupport,
  type SwitchFacts,
  switchableEntries,
  type ToolCategory,
} from "./runtime";
import { secretPermissionKey } from "./secrets";
import { standingInstructionsFor } from "./standing-instructions";
import {
  AGENT_UID,
  ALLOWED_BINARY,
  ALLOWED_CWD,
  ATTACHMENTS_ROOT,
  SECRETS_DIR,
} from "./supervisor-protocol";
import { TOOL_SERVER_NAME, TOOL_SERVER_PATH } from "./tool-server";

export const OPENCODE_BINARY = ALLOWED_BINARY;
export const OPENCODE_VERSION = RUNTIME_CATALOG.opencode.pinnedVersion;
export const AGENT_HOME = "/home/oncue-agent";
/**
 * The agent's own temporary directory, handed to OpenCode and every check as
 * `TMPDIR`, because a sandbox's `/tmp` is 777 with no sticky bit and any user
 * could replace the agent's files there. The image creates it agent-owned and
 * 0700. Only processes running as the agent user may ever be given it, never
 * one running as root or the bridge user.
 */
export const AGENT_TMP_DIRNAME = ".tmp";

export function agentTmpDir(home: string): string {
  return `${home}/${AGENT_TMP_DIRNAME}`;
}
export const WORKSPACE = ALLOWED_CWD;
/** The port the bridge asks OpenCode to bind; fixed, so every session starts OpenCode with the same argv. */
export const OPENCODE_PORT = HARNESS_DEFINITIONS.opencode.port;
/**
 * Every request-answer call is bounded: a health probe that never settles
 * would silently stop the probe chain, as one did on a cold container.
 */
export const REQUEST_TIMEOUT_MS = 5_000;
/**
 * How long a message may wait for a sign that OpenCode took it. OpenCode has
 * one thread and answers nothing while it is blocked, then runs every request
 * that waited, so a short bound fails turns that go on to start. Nothing tells
 * a blocked OpenCode from a hung one except time. Its longest known block, an
 * npm install, took over a minute on a fast machine; past five minutes Node's
 * `fetch` gives up by itself.
 */
export const PROMPT_TAKEN_TIMEOUT_MS = 240_000;
/**
 * The health probe's own bound, far below `REQUEST_TIMEOUT_MS`: in a Modal
 * sandbox the probe that lands as OpenCode starts listening can hang until its
 * limit while the next one answers at once, so a long bound only adds that
 * wait to every start. A ready OpenCode answers in well under 100 ms.
 */
export const HEALTH_PROBE_TIMEOUT_MS = 500;

/**
 * The OpenCode server's client. `prompt` resolves once OpenCode has the
 * message, on the 204 or on the event stream announcing it, not when the turn
 * finishes. It sends the message once and never again: an unanswered request
 * may still run. OpenCode queues a prompt on a busy session itself, so steering
 * is one call. `replyHeld` never sends `always`, which would save a rule, and its
 * `true` means OpenCode accepted the reply, not that the call ran: a request
 * left behind by an aborted call also answers 200. `subscribe` resolves when
 * the event stream ends, however it ends.
 */
export type OpenCodeClient = RuntimeClient;

function origin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** What the run says when OpenCode gave no sign of taking its message in time. */
const PROMPT_NOT_TAKEN = `opencode is not responding: it did not take the message within ${
  PROMPT_TAKEN_TIMEOUT_MS / 1_000
} seconds`;

function unreachable(error: unknown): string {
  return `opencode unreachable: ${error instanceof Error ? error.message : "unknown"}`;
}

/** OpenCode's fixed user name for its server password. */
export const OPENCODE_SERVER_USERNAME = "opencode";

/**
 * OpenCode's server password, new for each bridge process. Without one,
 * OpenCode acts on any loopback request, including a `text/plain` POST a web
 * page in the sandbox can send, and grants a `localhost` page its CORS. The
 * agent is told it; a page is not. The supervisor ends the agent with the
 * bridge, so one OpenCode never outlives the password it was started with.
 */
export const OPENCODE_SERVER_PASSWORD = randomBytes(32).toString("hex");

/** The `authorization` value the bridge sends OpenCode. */
export function openCodeAuthorization(password: string = OPENCODE_SERVER_PASSWORD): string {
  const pair = `${OPENCODE_SERVER_USERNAME}:${password}`;
  return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

/** `fetchImpl` with OpenCode's server password on every request. */
export function withOpenCodePassword(
  fetchImpl: typeof fetch,
  password: string = OPENCODE_SERVER_PASSWORD,
): typeof fetch {
  const authorization = openCodeAuthorization(password);
  return ((input: string | URL | Request, init?: RequestInit) =>
    fetchImpl(input, {
      ...init,
      headers: { ...(init?.headers as Record<string, string> | undefined), authorization },
    })) as typeof fetch;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * SSE framing: `data:` lines accumulate until a blank line ends the event. A
 * payload that is not JSON comes back as `undefined` so the caller can report
 * it as `unknown` rather than lose count.
 */
export class SseDecoder {
  private pending = "";
  private data: string[] = [];

  push(chunk: string): unknown[] {
    const events: unknown[] = [];
    let rest = `${this.pending}${chunk}`;
    for (;;) {
      const newline = rest.indexOf("\n");
      if (newline === -1) {
        break;
      }
      const line = rest.slice(0, newline).replace(/\r$/, "");
      rest = rest.slice(newline + 1);
      if (line.length === 0) {
        if (this.data.length > 0) {
          const payload = this.data.join("\n");
          this.data = [];
          try {
            events.push(JSON.parse(payload));
          } catch {
            events.push(undefined);
          }
        }
        continue;
      }
      if (line.startsWith("data:")) {
        this.data.push(line.slice(5).replace(/^ /, ""));
      }
      // `event:`, `id:`, `retry:` and comments carry nothing the bridge reads.
    }
    this.pending = rest;
    return events;
  }
}

/** The session, id, and creation time of a user message OpenCode announced; null for any other event. */
function announcedUserMessage(
  event: unknown,
): { readonly sessionId: string; readonly messageId: string; readonly createdMs: number } | null {
  const { type, properties } = (event ?? {}) as {
    type?: unknown;
    properties?: {
      info?: { id?: unknown; sessionID?: unknown; role?: unknown; time?: { created?: unknown } };
    };
  };
  const info = properties?.info;
  if (
    type !== "message.updated" ||
    info?.role !== "user" ||
    typeof info.sessionID !== "string" ||
    typeof info.id !== "string" ||
    typeof info.time?.created !== "number"
  ) {
    return null;
  }
  return { sessionId: info.sessionID, messageId: info.id, createdMs: info.time.created };
}

/** A message sent to OpenCode that nothing has shown it took yet. */
interface SentPrompt {
  readonly sessionId: string;
  readonly sentAtMs: number;
  readonly taken: () => void;
}

export function createOpenCodeClient(
  unauthorized: typeof fetch,
  password: string = OPENCODE_SERVER_PASSWORD,
): RuntimeClient {
  const fetchImpl = withOpenCodePassword(unauthorized, password);
  /** In the order sent, which is the order OpenCode takes them in. */
  const untaken: SentPrompt[] = [];
  /** Messages already matched to a prompt: OpenCode announces each more than once. */
  const matched = new Set<string>();
  /** The newest prompt of each session, so a late one is stopped only when nothing followed it. */
  const newest = new Map<string, SentPrompt>();

  function forget(prompt: SentPrompt): void {
    const index = untaken.indexOf(prompt);
    if (index !== -1) {
      untaken.splice(index, 1);
    }
    if (untaken.length === 0) {
      matched.clear();
    }
  }

  /**
   * Whether the event announces a message that was waiting to be taken. Both
   * ends read one machine's clock, so an older message's later update is told
   * apart by its creation time.
   */
  function noteTaken(event: unknown): boolean {
    const message = untaken.length === 0 ? null : announcedUserMessage(event);
    if (message === null || matched.has(message.messageId)) {
      return false;
    }
    const prompt = untaken.find(
      (sent) => sent.sessionId === message.sessionId && sent.sentAtMs <= message.createdMs,
    );
    if (prompt === undefined) {
      return false;
    }
    matched.add(message.messageId);
    prompt.taken();
    return true;
  }

  async function abortSession(port: number, conversation: string): Promise<boolean> {
    try {
      const response = await fetchImpl(
        `${origin(port)}/session/${encodeURIComponent(conversation)}/abort`,
        { method: "POST", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      );
      return response.ok && (await readJson(response)) === true;
    } catch {
      return false;
    }
  }

  /**
   * Sends the message once and waits for the answer, the event stream's word
   * that OpenCode has it, or the bound. Past the bound the request stays open:
   * if OpenCode takes the message after its run was failed, the turn is
   * stopped, unless a newer message already followed it.
   */
  function sendPrompt(
    port: number,
    sessionId: string,
    body: string,
    waitMs: number,
  ): Promise<PromptOutcome> {
    return new Promise((resolve) => {
      let gaveUp = false;
      let accepted = false;
      const held = (): void => {
        if (accepted) {
          return;
        }
        accepted = true;
        clearTimeout(timer);
        forget(prompt);
        if (gaveUp && newest.get(sessionId) === prompt) {
          void abortSession(port, sessionId);
        }
        resolve({ kind: "held", conversation: sessionId });
      };
      const refused = (detail: string): void => {
        clearTimeout(timer);
        forget(prompt);
        resolve({ kind: "refused", detail });
      };
      const prompt: SentPrompt = { sessionId, sentAtMs: Date.now(), taken: held };
      const timer = setTimeout(() => {
        gaveUp = true;
        resolve({ kind: "refused", detail: PROMPT_NOT_TAKEN });
      }, waitMs);
      untaken.push(prompt);
      newest.set(sessionId, prompt);
      fetchImpl(`${origin(port)}/session/${encodeURIComponent(sessionId)}/prompt_async`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }).then(
        (response) => {
          if (response.status !== 204 && !response.ok) {
            refused(`opencode answered ${response.status} to prompt_async`);
            return;
          }
          held();
        },
        (error: unknown) => refused(unreachable(error)),
      );
    });
  }

  async function createSession(
    port: number,
    title: string,
    waitMs: number,
  ): Promise<string | null> {
    // An explicit timer, as the health probe's: the unreferenced one behind
    // `AbortSignal.timeout` can be collected before it fires.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(PROMPT_NOT_TAKEN)), waitMs);
    try {
      const response = await fetchImpl(`${origin(port)}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const body = await readJson(response);
      const id =
        typeof body === "object" && body !== null
          ? (body as Record<string, unknown>).id
          : undefined;
      return typeof id === "string" ? id : null;
    } catch (error) {
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async health(port) {
      try {
        // An explicit controller held in scope, not `AbortSignal.timeout`,
        // whose unreferenced timer can be garbage-collected before it fires.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
        let response: Response;
        try {
          response = await fetchImpl(`${origin(port)}/global/health`, {
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (!response.ok) {
          return { kind: "not_yet", detail: `status ${response.status}` };
        }
        const body = await readJson(response);
        const record =
          typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
        if (record.healthy !== true) {
          return { kind: "not_yet", detail: `body ${JSON.stringify(body).slice(0, 200)}` };
        }
        return {
          kind: "healthy",
          version: typeof record.version === "string" ? record.version : "unknown",
        };
      } catch (error) {
        return { kind: "not_yet", detail: error instanceof Error ? error.message : "fetch threw" };
      }
    },

    async prompt(port, { conversation, title, text, model, effort, files = [] }) {
      // One bound over both calls, so a hung OpenCode fails the run once.
      const startedAtMs = Date.now();
      try {
        const sessionId =
          conversation ?? (await createSession(port, title, PROMPT_TAKEN_TIMEOUT_MS));
        if (sessionId === null) {
          return { kind: "refused", detail: "opencode did not create a session" };
        }
        return await sendPrompt(
          port,
          sessionId,
          JSON.stringify({
            model: { providerID: model.provider, modelID: model.modelId },
            ...(effort === null ? {} : { variant: effort }),
            parts: [{ type: "text", text }, ...files],
          }),
          Math.max(0, PROMPT_TAKEN_TIMEOUT_MS - (Date.now() - startedAtMs)),
        );
      } catch (error) {
        return {
          kind: "refused",
          detail:
            error instanceof Error && error.message === PROMPT_NOT_TAKEN
              ? PROMPT_NOT_TAKEN
              : unreachable(error),
        };
      }
    },

    abort: abortSession,

    async replyHeld(port, requestId, reply, message) {
      try {
        const response = await fetchImpl(
          `${origin(port)}/permission/${encodeURIComponent(requestId)}/reply`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(message === null ? { reply } : { reply, message }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        return response.ok;
      } catch {
        return false;
      }
    },

    // OpenCode waits on a question with no deadline. A reply is one list of
    // labels or typed text per question; a dismissal is its `reject`.
    async replyQuestion(port, requestId, reply) {
      try {
        const action = reply.kind === "answer" ? "reply" : "reject";
        const response = await fetchImpl(
          `${origin(port)}/question/${encodeURIComponent(requestId)}/${action}`,
          {
            method: "POST",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...(reply.kind === "answer"
              ? {
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ answers: reply.answers }),
                }
              : {}),
          },
        );
        return response.ok;
      } catch {
        return false;
      }
    },

    // A question asked while the event stream was down is still waiting here,
    // with no deadline; the bridge reads this list after each reconnect.
    async pendingQuestions(port) {
      try {
        const response = await fetchImpl(`${origin(port)}/question`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        return response.ok ? parsePendingQuestions(await response.json()) : [];
      } catch {
        return [];
      }
    },

    async pendingPermissions(port) {
      try {
        const response = await fetchImpl(`${origin(port)}/permission`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        return response.ok ? parsePendingPermissions(await response.json()) : [];
      } catch {
        return [];
      }
    },

    async subscribe(port, onEvent, signal, log = () => {}, room = () => Promise.resolve()) {
      try {
        const response = await fetchImpl(`${origin(port)}/event`, {
          headers: { accept: "text/event-stream" },
          signal,
        });
        if (!response.ok || response.body === null) {
          log(`opencode event stream refused: status ${response.status}`);
          return;
        }
        const decoder = new SseDecoder();
        const text = new TextDecoder();
        const reader = response.body.getReader();
        for (;;) {
          // While the bridge's unsent events are over their bound, the stream
          // is left unread, so what arrives meanwhile waits in the socket and
          // OpenCode rather than in the bridge.
          await room();
          const { done, value } = await reader.read();
          if (done) {
            return;
          }
          for (const event of decoder.push(text.decode(value, { stream: true }))) {
            if (noteTaken(event)) {
              // The bridge ignores an idle that comes before its prompt has
              // settled, so the prompt settles before the turn's events go on.
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
            onEvent(parseServerEvent(event));
          }
        }
      } catch (error) {
        // A dropped stream (or the abort signal) ends the subscription; the
        // shell decides whether to open another.
        log(`opencode event stream ended: ${error instanceof Error ? error.message : "unknown"}`);
      }
    },
  };
}

export type { RuntimeSpawnOptions } from "./runtime";

/**
 * `opencode serve` as uid 1001 in `/workspace` with exactly this environment,
 * so Modal's Secret variables, which every `Sandbox.exec` inherits, never reach
 * the agent: no provider key, no `GITHUB_TOKEN`, no `ONCUE_*`. The agent's only
 * route to a model is the loopback relay.
 */
export function plannedRuntimeSpawn(options: RuntimeSpawnOptions): SpawnRequest {
  const home = options.home ?? AGENT_HOME;
  return {
    argv: [
      options.binary ?? OPENCODE_BINARY,
      "serve",
      "--port",
      String(options.port),
      "--hostname",
      "127.0.0.1",
      "--log-level",
      "WARN",
      "--print-logs",
    ],
    cwd: options.cwd ?? WORKSPACE,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      LANG: "C.UTF-8",
      TMPDIR: agentTmpDir(home),
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_STATE_HOME: `${home}/.local/state`,
      XDG_CACHE_HOME: `${home}/.cache`,
      // The repository is untrusted: its `opencode.json`, `.opencode/` agents,
      // modes, plugins, and commands would otherwise be merged over this
      // document and could loosen its permission rules.
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_SERVER_PASSWORD,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(
        opencodeConfig({
          workspace: options.cwd ?? WORKSPACE,
          relayPort: options.relayPort,
          toolPort: options.toolPort,
          model: options.model,
          modelSpec: options.modelSpec,
          catalog: options.catalog,
          secretsDir: options.secretsDir ?? SECRETS_DIR,
          attachmentsDir: options.attachmentsDir ?? ATTACHMENTS_ROOT,
          instructionsPath: opencodeInstructionsFile(options).path,
        }),
      ),
    },
    uid: AGENT_UID,
  };
}

/**
 * OnCue's standing instructions as OpenCode is given them: a file its config's
 * `instructions` names, which OpenCode 1.19.4 reads into the system prompt.
 */
export const OPENCODE_STANDING_INSTRUCTIONS = standingInstructionsFor(
  (oncueName) => `${TOOL_SERVER_NAME}_${oncueName}`,
);

/**
 * The directory beside the attachments that holds the instructions file. It
 * sits in `ATTACHMENTS_ROOT` (root:bridge 0771), where only the bridge and root
 * can create an entry, so the agent cannot have planted it; the dot keeps it
 * out of `isAttachmentDir`, so it is never handed to the agent. OpenCode finds
 * an absolute instructions path by listing its directory, so the directory is
 * the agent's to list, not the root.
 */
export const OPENCODE_INSTRUCTIONS_DIRNAME = "oncue.instructions";
export const OPENCODE_INSTRUCTIONS_FILENAME = "oncue-instructions.md";

/** The instructions file for one start: under the attachments root the start uses. */
export function opencodeInstructionsFile(
  options: Pick<RuntimeSpawnOptions, "attachmentsDir">,
): InstructionsFile {
  const dir = `${options.attachmentsDir ?? ATTACHMENTS_ROOT}/${OPENCODE_INSTRUCTIONS_DIRNAME}`;
  return {
    dir,
    path: `${dir}/${OPENCODE_INSTRUCTIONS_FILENAME}`,
    text: standingForSession(OPENCODE_STANDING_INSTRUCTIONS),
  };
}

/**
 * Keeps OpenCode from installing its plugin package. OpenCode 1.19.4 installs
 * `@opencode-ai/plugin` from npm into a config directory with no `node_modules`,
 * inside its own process, and that blocks its one thread for most of a minute
 * in every new sandbox. It skips the install when `node_modules` exists and the
 * lock file names the package. No session loads a plugin, so nothing needs it;
 * a directory that already holds packages is left alone.
 */
export const OPENCODE_PREPARE_COMMAND = [
  'd="$XDG_CONFIG_HOME/opencode"',
  '[ -e "$d/node_modules" ] || [ -e "$d/package.json" ] || [ -e "$d/package-lock.json" ] || ' +
    `{ mkdir -p "$d/node_modules" && printf '%s\\n' '${JSON.stringify({
      lockfileVersion: 3,
      packages: { "": { dependencies: { "@opencode-ai/plugin": OPENCODE_VERSION } } },
    })}' > "$d/package-lock.json"; }`,
].join("; ");

/** OpenCode's default primary agent, which every prompt reaches because none names another. */
export const OPENCODE_PRIMARY_AGENT = "build";

/** What the relay accepts in place of a provider key. The relay drops it and attaches the broker token itself. */
export const RELAY_PLACEHOLDER_API_KEY = "oncue-relay";

/** Each provider client's own option for an effort level. */
function effortOption(provider: string, level: string): Readonly<Record<string, unknown>> {
  if (provider === "anthropic") {
    return { effort: level };
  }
  if (provider === "google") {
    return { thinkingConfig: { thinkingLevel: level } };
  }
  return { reasoningEffort: level };
}

/**
 * How OpenCode reaches each provider through the relay. Google's client
 * appends `/models/{model}:streamGenerateContent` to a versioned base URL.
 * xAI and Meta are given OpenAI's client, whose models speak the Responses
 * API the broker holds them to; xAI's own client would speak Chat Completions.
 */
function providerClient(provider: string, relayPort: number): Readonly<Record<string, unknown>> {
  const relay = `http://127.0.0.1:${relayPort}`;
  if (provider === "google") {
    return {
      npm: "@ai-sdk/google",
      options: { baseURL: `${relay}/v1beta`, apiKey: RELAY_PLACEHOLDER_API_KEY },
    };
  }
  const client = provider === "xai" || provider === "meta" ? { npm: "@ai-sdk/openai" } : {};
  return { ...client, options: { baseURL: `${relay}/v1`, apiKey: RELAY_PLACEHOLDER_API_KEY } };
}

/**
 * The model's config entry: name, status, and limits, so a model newer than
 * OpenCode's own list, or one that list has retired, still runs, and one
 * variant per documented effort level carrying
 * the provider client's own option. The Model Broker enforces the recorded
 * level on every request, so the variant is not the guarantee.
 */
function modelEntry(model: RuntimeModel, spec: ModelGrantSpec): Readonly<Record<string, unknown>> {
  const variants =
    spec.effortLevels === null
      ? {}
      : {
          variants: Object.fromEntries(
            spec.effortLevels.map((level) => [level, effortOption(model.provider, level)]),
          ),
        };
  return {
    name: spec.name,
    // OnCue's catalog decides which models run. OpenCode drops a model its own
    // list marks deprecated even when it is declared here, and then answers
    // "Model not found"; a status stated here wins over that list.
    status: "active",
    limit: openCodeLimit(spec),
    // Stated either way so OpenCode's own list cannot disagree with the
    // catalog; otherwise OpenCode replaces an image it thinks the model cannot
    // read with an error line.
    modalities: { input: spec.imageInput ? ["text", "image"] : ["text"], output: ["text"] },
    ...variants,
  };
}

/**
 * The model's limits as OpenCode reads them. `input` is set only where the
 * model takes less than its window, because OpenCode then compacts against it
 * rather than against the window.
 */
function openCodeLimit(spec: ModelGrantSpec): Readonly<Record<string, number>> {
  const input = harnessInputLimit(spec);
  return {
    context: spec.contextWindow,
    ...(input === null ? {} : { input }),
    output: spec.maxOutput,
  };
}

/** What decides which models one OpenCode process can be prompted with (`switchableEntries`). */
const OPENCODE_SWITCH: SwitchFacts = {
  providers: RUNTIME_CATALOG.opencode.providers,
  profile: { modelSwitch: "per_prompt" },
};

/**
 * The provider entries: the model the process starts on and every other model
 * the session may change to (record 15), each provider pointed at the relay
 * with a placeholder key. OpenCode reads this once at start and a prompt names
 * its model, so a later run on another model needs nothing but a prompt. The
 * relay holds one token for one model, so declaring a model here does not let
 * the agent reach it.
 */
function providerEntries(options: {
  readonly relayPort: number;
  readonly model: RuntimeModel;
  readonly modelSpec: ModelGrantSpec | null;
  readonly catalog?: readonly ModelGrantCatalogEntry[] | undefined;
}): Readonly<Record<string, unknown>> {
  const declared: readonly {
    readonly provider: string;
    readonly modelId: string;
    readonly spec: ModelGrantSpec | null;
  }[] = [
    { ...options.model, spec: options.modelSpec },
    ...switchableEntries(OPENCODE_SWITCH, options.model, options.catalog),
  ];
  const providers = [...new Set(declared.map((entry) => entry.provider))];
  return Object.fromEntries(
    providers.map((provider) => {
      const models = declared.filter(
        (entry): entry is typeof entry & { readonly spec: ModelGrantSpec } =>
          entry.provider === provider && entry.spec !== null,
      );
      return [
        provider,
        {
          ...providerClient(provider, options.relayPort),
          ...(models.length === 0
            ? {}
            : {
                models: Object.fromEntries(
                  models.map((entry) => [entry.modelId, modelEntry(entry, entry.spec)]),
                ),
              }),
        },
      ];
    }),
  );
}

/**
 * The subagents the primary agent may start, by OpenCode's own names (record
 * 12). A repository's or a home directory's own agents are denied by name.
 */
export const OPENCODE_SUBAGENTS = RUNTIME_CATALOG.opencode.subagents;

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** What `task` reported back: its `<task_result>` when it has one, else the whole output, trimmed. */
export function taskResult(output: string): string {
  const open = output.indexOf("<task_result>");
  const close = output.lastIndexOf("</task_result>");
  const body =
    open !== -1 && close > open ? output.slice(open + "<task_result>".length, close) : output;
  return body.trim();
}

/**
 * OpenCode's `task` tool starts a subagent as a child session and is held at
 * its permission gate under the subagent's name. Its `task_id` resumes an
 * earlier child, which the bridge refuses.
 */
export const OPENCODE_SUBAGENT_SUPPORT: SubagentSupport = {
  startTool: "task",
  names: OPENCODE_SUBAGENTS,
  describeStart: (input) => ({
    prompt: text(input.prompt) ?? "",
    description: text(input.description),
  }),
  resumedConversation: (input) => text(input.task_id),
  report: taskResult,
  holdsStart: true,
};

/**
 * The config document. Sharing, autoupdate, and snapshots are off; every
 * provider it names points at the relay with a placeholder key (the client
 * refuses to start without one, and the relay drops it). `task` is `ask` for
 * the two built-in subagents only, so the bridge forwards each start to the
 * session object's permission gate after holding the run's limit
 * (`subagents.ts`), and denied for every other name; `subagent_depth: 1` lets
 * the primary agent start subagents and no subagent start another. Each
 * subagent runs the run's model, through the same relay. `question` is allowed
 * for the primary agent alone (the bridge answers it for the user, and no
 * other agent may wait on the user), and `oncue_secret_request` is `ask`.
 * `mcp.oncue` is the bridge's loopback tool server, which asks for no OAuth.
 * With the repository's own configuration switched off
 * (`OPENCODE_DISABLE_PROJECT_CONFIG`), its root `AGENTS.md` or `CLAUDE.md` is
 * named here so the agent still reads it, and OnCue's standing instructions
 * file after them, which OpenCode 1.19.4 puts in the system prompt.
 */
export function opencodeConfig(options: {
  /** The work tree, whose instruction files are named by absolute path. */
  readonly workspace?: string | undefined;
  readonly relayPort: number;
  readonly toolPort: number;
  readonly model: RuntimeModel;
  readonly modelSpec: ModelGrantSpec | null;
  /** The other models the session may change to; absent declares the one model. */
  readonly catalog?: readonly ModelGrantCatalogEntry[] | undefined;
  readonly secretsDir: string;
  readonly attachmentsDir: string;
  /** OnCue's standing instructions file (`opencodeInstructionsFile`), named after the repository's own. */
  readonly instructionsPath?: string | undefined;
}): Readonly<Record<string, unknown>> {
  const instructions = [
    ...(options.workspace === undefined
      ? []
      : [`${options.workspace}/AGENTS.md`, `${options.workspace}/CLAUDE.md`]),
    ...(options.instructionsPath === undefined ? [] : [options.instructionsPath]),
  ];
  return {
    // Never publish a session; the binary is pinned and checksummed, so it must
    // not update itself; no shadow git repository inside the workspace.
    share: "disabled",
    autoupdate: false,
    snapshot: false,
    model: `${options.model.provider}/${options.model.modelId}`,
    provider: providerEntries(options),
    // `ask` holds a call to OnCue's secret tool until the bridge answers for
    // the user. A subagent's start asks too. OpenCode's own defaults also ask
    // before a path outside the project, a read of a `.env` file, and the same
    // call three times over; the bridge forwards each of those, and a start
    // within the run's limit, to the session object, which answers from the
    // user's approval mode or a card (record 09). The repository's
    // configuration is ignored at spawn, so it cannot loosen these rules.
    permission: {
      task: {
        "*": "deny",
        ...Object.fromEntries(OPENCODE_SUBAGENTS.map((name) => [name, "ask"])),
      },
      question: "deny",
      [secretPermissionKey(TOOL_SERVER_NAME)]: "ask",
      // The two places outside the work tree the agent is meant to read are
      // allowed by path, so they never ask: its secrets directory and the
      // composer's attachments.
      external_directory: {
        [`${options.secretsDir}/*`]: "allow",
        [`${options.attachmentsDir}/*`]: "allow",
      },
    },
    ...(instructions.length === 0 ? {} : { instructions }),
    // The one agent a run prompts. Its `question` rule comes after the
    // top-level deny, so it alone may ask the user (record 12). Each subagent
    // keeps the top-level `question` deny, may not start another subagent, and
    // may not call OnCue's own tools: a secret, a commit, a policy, or a pull
    // request is the primary agent's to ask for. It names no model, so it runs
    // the one its run was prompted with, also after the session changes model.
    agent: {
      [OPENCODE_PRIMARY_AGENT]: { permission: { question: "allow" } },
      ...Object.fromEntries(
        OPENCODE_SUBAGENTS.map((name) => [
          name,
          { permission: { task: "deny", [`${TOOL_SERVER_NAME}_*`]: "deny" } },
        ]),
      ),
    },
    subagent_depth: 1,
    // A denied tool call fails that call and the model goes on, as the
    // denial's words tell it to; without this OpenCode ends the turn there.
    experimental: { continue_loop_on_deny: true },
    mcp: {
      [TOOL_SERVER_NAME]: {
        type: "remote",
        url: `http://127.0.0.1:${options.toolPort}${TOOL_SERVER_PATH}`,
        enabled: true,
        oauth: false,
      },
    },
  };
}

/**
 * OpenCode tool id to protocol category. Categories drive policy, so a wrong
 * default is a security mistake: anything unlisted is `"other"`, the most
 * restrictive category that renders.
 */
export const OPENCODE_TOOL_CATEGORY: Readonly<Record<string, ToolCategory>> = {
  bash: "shell",
  read: "file_read",
  glob: "search",
  grep: "search",
  edit: "file_write",
  write: "file_write",
  apply_patch: "file_write",
  webfetch: "web",
  websearch: "web",
  todowrite: "other",
  task: "other",
  skill: "other",
  question: "other",
  invalid: "other",
  ...browserCategories(`${TOOL_SERVER_NAME}_`),
};

/**
 * OpenCode's pure half. It serves HTTP on loopback, takes OnCue's tools from
 * the loopback MCP server under `<server>_<tool>`, queues a steer on a busy
 * session itself, and holds a tool call with its own permission gate.
 */
/**
 * OpenCode's cap on the output it reserves room for (its `OUTPUT_TOKEN_MAX`).
 * `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` would change it, and the
 * supervisor's spawn rule never passes it.
 */
export const OPENCODE_OUTPUT_TOKEN_MAX = 32_000;

/** What OpenCode keeps free below `limit.input` when no `compaction.reserved` is set (its `COMPACTION_BUFFER`). */
export const OPENCODE_COMPACTION_BUFFER = 20_000;

/**
 * When OpenCode compacts on its own (`isOverflow` in its `overflow.ts`): once
 * an answer's `tokens.total` reaches the usable input. With `limit.input` that
 * is the input less `min(COMPACTION_BUFFER, output reserved)`; without it, the
 * window less the output reserved, `min(limit.output, OUTPUT_TOKEN_MAX)`. The
 * config this module writes sets no `compaction`. `tokens.total` is the same
 * sum as `usedTokens`.
 */
export function openCodeAutoCompactAt(
  spec: Pick<ModelGrantSpec, "contextWindow" | "maxOutput" | "maxInput" | "harnessWindow">,
): number {
  const reserved = Math.min(spec.maxOutput, OPENCODE_OUTPUT_TOKEN_MAX) || OPENCODE_OUTPUT_TOKEN_MAX;
  const input = harnessInputLimit(spec);
  return input === null
    ? Math.max(0, spec.contextWindow - reserved)
    : Math.max(0, input - Math.min(OPENCODE_COMPACTION_BUFFER, reserved));
}

export const OPENCODE_RUNTIME: RuntimePlan = {
  id: "opencode",
  standingInstructions: OPENCODE_STANDING_INSTRUCTIONS,
  systemInstructionsConfirmed: true,
  instructionsFile: opencodeInstructionsFile,
  prepareCommand: OPENCODE_PREPARE_COMMAND,
  autoCompactAt: openCodeAutoCompactAt,
  pinnedVersion: OPENCODE_VERSION,
  providers: RUNTIME_CATALOG.opencode.providers,
  defaultPort: OPENCODE_PORT,
  profile: {
    control: "http",
    toolDelivery: "loopback-mcp",
    steerIsOnePrompt: true,
    holdsToolCalls: "permission_gate",
    images: true,
    // A prompt names its model, and `opencodeConfig` points every provider
    // the grant lists at the relay.
    modelSwitch: "per_prompt",
  },
  planSpawn: plannedRuntimeSpawn,
  toolCategory: (tool) => OPENCODE_TOOL_CATEGORY[tool] ?? "other",
  presentToolName: (oncueName) => `${TOOL_SERVER_NAME}_${oncueName}`,
  classifyAsk: classifyOpenCodeAsk,
  // OpenCode's `Permission.reply` fails every other pending request of the
  // session with the reject.
  rejectSettlesOtherAsks: true,
  subagents: OPENCODE_SUBAGENT_SUPPORT,
};
