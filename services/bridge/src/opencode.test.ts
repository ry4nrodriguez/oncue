import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConnectionsOffered } from "./connection-offer";
import type { ModelGrantSpec } from "./frames";
import type { RuntimeEvent } from "./normalize";
import {
  AGENT_HOME,
  createOpenCodeClient,
  HEALTH_PROBE_TIMEOUT_MS,
  OPENCODE_BINARY,
  OPENCODE_COMPACTION_BUFFER,
  OPENCODE_OUTPUT_TOKEN_MAX,
  OPENCODE_PORT,
  OPENCODE_PREPARE_COMMAND,
  OPENCODE_RUNTIME,
  OPENCODE_SERVER_PASSWORD,
  OPENCODE_STANDING_INSTRUCTIONS,
  openCodeAuthorization,
  openCodeAutoCompactAt,
  opencodeConfig,
  opencodeInstructionsFile,
  PROMPT_TAKEN_TIMEOUT_MS,
  plannedRuntimeSpawn,
  RELAY_PLACEHOLDER_API_KEY,
  REQUEST_TIMEOUT_MS,
  SseDecoder,
  withOpenCodePassword,
} from "./opencode";
import {
  ALLOWED_ENV_KEYS,
  ATTACHMENTS_ROOT,
  isAttachmentDir,
  LOOPBACK_PASSWORD_PATTERN,
  RUNTIME_SPAWN_RULES,
  type RuntimeSpawnRule,
  reviewRequest,
  reviewRuntimeEnv,
} from "./supervisor-protocol";

// These tests read the lists and instructions of a deployment with connections on;
// `connection-offer.test.ts` holds what a deployment with them off gets.
beforeEach(() => setConnectionsOffered(true));
afterEach(() => setConnectionsOffered(false));

const MODEL = { provider: "anthropic", modelId: "claude-sonnet-5" };

describe("plannedRuntimeSpawn", () => {
  const plan = plannedRuntimeSpawn({
    port: OPENCODE_PORT,
    spawnId: "spawn_1",
    relayPort: 5001,
    toolPort: 5002,
    model: MODEL,
    modelSpec: null,
  });

  it("names the pinned binary, the serve flags, the workspace, and the agent uid", () => {
    expect(plan.argv).toEqual([
      OPENCODE_BINARY,
      "serve",
      "--port",
      "4096",
      "--hostname",
      "127.0.0.1",
      "--log-level",
      "WARN",
      "--print-logs",
    ]);
    expect(plan.cwd).toBe("/workspace");
    expect(plan.uid).toBe(1001);
  });

  it("gives the agent exactly the allowlisted environment and nothing inherited", () => {
    expect(Object.keys(plan.env).sort()).toEqual(
      [
        "PATH",
        "HOME",
        "LANG",
        "TMPDIR",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "OPENCODE_DISABLE_PROJECT_CONFIG",
        "OPENCODE_SERVER_PASSWORD",
        "OPENCODE_CONFIG_CONTENT",
      ].sort(),
    );
    expect(plan.env.OPENCODE_SERVER_PASSWORD).toBe(OPENCODE_SERVER_PASSWORD);
    expect(plan.env).toMatchObject({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: AGENT_HOME,
      LANG: "C.UTF-8",
      TMPDIR: "/home/oncue-agent/.tmp",
      XDG_DATA_HOME: "/home/oncue-agent/.local/share",
      XDG_CONFIG_HOME: "/home/oncue-agent/.config",
      XDG_STATE_HOME: "/home/oncue-agent/.local/state",
      XDG_CACHE_HOME: "/home/oncue-agent/.cache",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    });
    for (const key of Object.keys(plan.env)) {
      if (key !== "OPENCODE_SERVER_PASSWORD") {
        expect(ALLOWED_ENV_KEYS).toContain(key);
      }
    }
    expect(JSON.stringify(plan.env)).not.toMatch(/ANTHROPIC|GITHUB|ONCUE_|TOKEN|SECRET/);
  });

  it("is a request the supervisor's own review allows", () => {
    expect(reviewRequest({ op: "start_agent", requestId: "r", ...plan })).toMatchObject({
      kind: "allowed",
    });
  });

  it("carries the config document, and only the config, in OPENCODE_CONFIG_CONTENT", () => {
    expect(JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT ?? "")).toEqual(
      opencodeConfig({
        workspace: "/workspace",
        relayPort: 5001,
        toolPort: 5002,
        model: MODEL,
        modelSpec: null,
        secretsDir: "/var/lib/oncue/secrets",
        attachmentsDir: "/var/lib/oncue/attachments",
        instructionsPath: "/var/lib/oncue/attachments/oncue.instructions/oncue-instructions.md",
      }),
    );
  });

  it("names OnCue's standing instructions file after the work tree's own, under the attachments root", () => {
    const config = JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT ?? "") as {
      instructions: string[];
    };
    expect(config.instructions).toEqual([
      "/workspace/AGENTS.md",
      "/workspace/CLAUDE.md",
      "/var/lib/oncue/attachments/oncue.instructions/oncue-instructions.md",
    ]);
    expect(config.instructions[2]).toBe(opencodeInstructionsFile({}).path);
  });
});

describe("opencodeInstructionsFile", () => {
  it("is OpenCode's block in its own directory beside the attachments, out of reach of the attachment op", () => {
    const file = opencodeInstructionsFile({});
    expect(file).toEqual({
      dir: "/var/lib/oncue/attachments/oncue.instructions",
      path: "/var/lib/oncue/attachments/oncue.instructions/oncue-instructions.md",
      text: OPENCODE_STANDING_INSTRUCTIONS,
    });
    // The supervisor never hands this directory to the agent.
    expect(isAttachmentDir(file.dir, ATTACHMENTS_ROOT)).toBe(false);
    expect(file.text).toContain("oncue_git_commit");
    expect(OPENCODE_RUNTIME.instructionsFile?.({})).toEqual(file);
    expect(OPENCODE_RUNTIME.standingInstructions).toBe(OPENCODE_STANDING_INSTRUCTIONS);
    // OpenCode 1.19.4 reads `instructions` files into its system prompt, so
    // the block is not also put in front of a prompt.
    expect(OPENCODE_RUNTIME.systemInstructionsConfirmed).toBe(true);
  });

  it("follows the dev host's attachments root", () => {
    const file = opencodeInstructionsFile({ attachmentsDir: "/tmp/a" });
    expect(file.path).toBe("/tmp/a/oncue.instructions/oncue-instructions.md");
    const spawned = plannedRuntimeSpawn({
      port: OPENCODE_PORT,
      spawnId: "s",
      relayPort: 1,
      toolPort: 2,
      model: MODEL,
      modelSpec: null,
      attachmentsDir: "/tmp/a",
    });
    expect(spawned.env.OPENCODE_CONFIG_CONTENT).toContain(file.path);
  });
});

describe("opencodeConfig", () => {
  it("is exactly this document", () => {
    expect(
      opencodeConfig({
        relayPort: 5001,
        toolPort: 5002,
        model: MODEL,
        modelSpec: null,
        secretsDir: "/var/lib/oncue/secrets",
        attachmentsDir: "/var/lib/oncue/attachments",
      }),
    ).toEqual({
      share: "disabled",
      autoupdate: false,
      snapshot: false,
      model: "anthropic/claude-sonnet-5",
      provider: {
        anthropic: {
          options: { baseURL: "http://127.0.0.1:5001/v1", apiKey: RELAY_PLACEHOLDER_API_KEY },
        },
      },
      // OpenCode holds a call to OnCue's one secret tool, and each subagent
      // start, until the bridge answers.
      permission: {
        task: { "*": "deny", general: "ask", explore: "ask" },
        question: "deny",
        oncue_secret_request: "ask",
        external_directory: {
          "/var/lib/oncue/secrets/*": "allow",
          "/var/lib/oncue/attachments/*": "allow",
        },
      },
      // Only the agent a run prompts may ask the user; every other agent keeps the deny.
      agent: {
        build: { permission: { question: "allow" } },
        // No model of their own: a subagent runs the model its run was prompted with.
        general: { permission: { task: "deny", "oncue_*": "deny" } },
        explore: { permission: { task: "deny", "oncue_*": "deny" } },
      },
      subagent_depth: 1,
      // A denial fails the call and the model goes on, as the denial's words say.
      experimental: { continue_loop_on_deny: true },
      mcp: {
        oncue: { type: "remote", url: "http://127.0.0.1:5002/mcp", enabled: true, oauth: false },
      },
    });
  });

  it("points every provider the grant lists at the relay and declares each model the session may change to", () => {
    const spec = {
      name: "Any",
      contextWindow: 200_000,
      maxOutput: 64_000,
      effortLevels: null,
      imageInput: false,
    };
    const config = opencodeConfig({
      relayPort: 5001,
      toolPort: 5002,
      model: MODEL,
      modelSpec: spec,
      catalog: [
        // The model it starts on is listed once, not twice.
        { ...MODEL, spec },
        { provider: "anthropic", modelId: "claude-opus-5-5", spec },
        { provider: "openai", modelId: "gpt-6-sol", spec },
        // A provider OpenCode cannot drive through the relay is left out.
        { provider: "elsewhere", modelId: "other-1", spec },
      ],
      secretsDir: "/s",
      attachmentsDir: "/a",
    });
    const relay = { baseURL: "http://127.0.0.1:5001/v1", apiKey: RELAY_PLACEHOLDER_API_KEY };
    const provider = config.provider as Record<
      string,
      { options: unknown; models: Record<string, unknown> }
    >;
    expect(Object.keys(provider).sort()).toEqual(["anthropic", "openai"]);
    expect(provider.anthropic?.options).toEqual(relay);
    expect(provider.openai?.options).toEqual(relay);
    expect(Object.keys(provider.anthropic?.models ?? {})).toEqual([
      MODEL.modelId,
      "claude-opus-5-5",
    ]);
    expect(Object.keys(provider.openai?.models ?? {})).toEqual(["gpt-6-sol"]);
    // The model a prompt that names none would run stays the one it starts on.
    expect(config.model).toBe(`${MODEL.provider}/${MODEL.modelId}`);
  });

  it("names the work tree's own instruction files, since the repository's configuration is ignored", () => {
    const config = opencodeConfig({
      workspace: "/workspace",
      relayPort: 5001,
      toolPort: 5002,
      model: MODEL,
      modelSpec: null,
      secretsDir: "/var/lib/oncue/secrets",
      attachmentsDir: "/var/lib/oncue/attachments",
    });
    expect(config.instructions).toEqual(["/workspace/AGENTS.md", "/workspace/CLAUDE.md"]);
  });

  it("names the standing instructions file alone when there is no work tree", () => {
    const config = opencodeConfig({
      relayPort: 5001,
      toolPort: 5002,
      model: MODEL,
      modelSpec: null,
      secretsDir: "/s",
      attachmentsDir: "/a",
      instructionsPath: "/a/oncue.instructions/oncue-instructions.md",
    });
    expect(config.instructions).toEqual(["/a/oncue.instructions/oncue-instructions.md"]);
  });

  it("declares a catalog model with its limits and one variant per effort level, in the client's own option", () => {
    const spec = {
      name: "Claude Opus 5.5",
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      effortLevels: ["low", "medium", "high", "xhigh", "max"] as const,
      imageInput: true,
    };
    const anthropic = opencodeConfig({
      relayPort: 1,
      toolPort: 2,
      model: { provider: "anthropic", modelId: "claude-opus-5-5" },
      modelSpec: { ...spec, effortLevels: [...spec.effortLevels] },
      secretsDir: "/s",
      attachmentsDir: "/a",
    });
    expect(
      (anthropic.provider as Record<string, Record<string, unknown>>).anthropic?.models,
    ).toEqual({
      "claude-opus-5-5": {
        name: "Claude Opus 5.5",
        status: "active",
        limit: { context: 1_000_000, output: 128_000 },
        modalities: { input: ["text", "image"], output: ["text"] },
        variants: {
          low: { effort: "low" },
          medium: { effort: "medium" },
          high: { effort: "high" },
          xhigh: { effort: "xhigh" },
          max: { effort: "max" },
        },
      },
    });
    const openai = opencodeConfig({
      relayPort: 1,
      toolPort: 2,
      model: { provider: "openai", modelId: "gpt-6-sol" },
      modelSpec: {
        name: "GPT-6 Sol",
        contextWindow: 1_050_000,
        maxOutput: 128_000,
        effortLevels: ["none", "low"],
        imageInput: true,
      },
      secretsDir: "/s",
      attachmentsDir: "/a",
    });
    expect((openai.provider as Record<string, Record<string, unknown>>).openai?.models).toEqual({
      "gpt-6-sol": {
        name: "GPT-6 Sol",
        status: "active",
        limit: { context: 1_050_000, output: 128_000 },
        modalities: { input: ["text", "image"], output: ["text"] },
        variants: { none: { reasoningEffort: "none" }, low: { reasoningEffort: "low" } },
      },
    });
    // A model the catalog says reads no images is declared text-only, so
    // OpenCode never sends it one (no catalog row is like this today).
    const textOnly = opencodeConfig({
      relayPort: 1,
      toolPort: 2,
      model: { provider: "openai", modelId: "text-only-model" },
      modelSpec: {
        name: "Text only",
        contextWindow: 1_000,
        maxOutput: 100,
        effortLevels: null,
        imageInput: false,
      },
      secretsDir: "/s",
      attachmentsDir: "/a",
    });
    expect(
      (textOnly.provider as Record<string, Record<string, Record<string, unknown>>>).openai
        ?.models?.["text-only-model"],
    ).toMatchObject({ modalities: { input: ["text"], output: ["text"] } });
    // A model with no effort levels gets its limits and no variants.
    const haiku = opencodeConfig({
      relayPort: 1,
      toolPort: 2,
      model: { provider: "anthropic", modelId: "claude-haiku-4-5-20251001" },
      modelSpec: {
        name: "Claude Haiku 4.5",
        contextWindow: 200_000,
        maxOutput: 64_000,
        effortLevels: null,
        imageInput: true,
      },
      secretsDir: "/s",
      attachmentsDir: "/a",
    });
    expect((haiku.provider as Record<string, Record<string, unknown>>).anthropic?.models).toEqual({
      "claude-haiku-4-5-20251001": {
        name: "Claude Haiku 4.5",
        status: "active",
        limit: { context: 200_000, output: 64_000 },
        modalities: { input: ["text", "image"], output: ["text"] },
      },
    });
  });

  it("never holds a real credential: the placeholder is what the relay drops", () => {
    expect(
      JSON.stringify(
        opencodeConfig({
          relayPort: 1,
          toolPort: 2,
          model: MODEL,
          modelSpec: null,
          secretsDir: "/s",
          attachmentsDir: "/a",
        }),
      ),
    ).not.toMatch(/sk-|ot1\./);
  });
});

describe("a model OpenCode's own list has retired still runs", () => {
  it("declares every model `active`, so a `deprecated` mark in OpenCode's list does not drop it", () => {
    const config = opencodeConfig({
      relayPort: 1,
      toolPort: 2,
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" },
      modelSpec: {
        name: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        maxOutput: 64_000,
        effortLevels: null,
        imageInput: true,
      },
      // A model the session may change to is declared the same way.
      catalog: [
        {
          provider: "openai",
          modelId: "gpt-6-luna",
          spec: {
            name: "GPT-6 Luna",
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            effortLevels: ["low"],
            imageInput: true,
          },
        },
      ],
      secretsDir: "/s",
      attachmentsDir: "/a",
    });
    const providers = config.provider as Record<
      string,
      { models?: Record<string, { status?: string }> }
    >;
    expect(providers.anthropic?.models?.["claude-sonnet-4-5-20250929"]?.status).toBe("active");
    expect(providers.openai?.models?.["gpt-6-luna"]?.status).toBe("active");
  });

  it("uses a status the pinned model config schema accepts", () => {
    const schema = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../fixtures/opencode-openapi-1.18.30.json", import.meta.url)),
        "utf8",
      ),
    ).components.schemas.ProviderConfig.properties.models.additionalProperties.properties.status;
    expect(schema.enum).toContain("active");
  });
});

describe("composer attachments: a model's image input is a key OpenCode reads", () => {
  it("names `modalities` with an `image` input in the pinned model config schema", () => {
    const doc = JSON.stringify(
      JSON.parse(
        readFileSync(
          fileURLToPath(new URL("../fixtures/opencode-openapi-1.18.30.json", import.meta.url)),
          "utf8",
        ),
      ).components.schemas.ProviderConfig,
    );
    expect(doc).toContain('"modalities"');
    expect(doc).toContain('"image"');
  });
});

describe("record 12: subagents are OpenCode's two built-in ones, one level deep", () => {
  const config = opencodeConfig({
    relayPort: 5001,
    toolPort: 5002,
    model: MODEL,
    modelSpec: null,
    secretsDir: "/var/lib/oncue/secrets",
    attachmentsDir: "/var/lib/oncue/attachments",
  });

  it("asks for the built-in subagents, denies every other name, and allows no nesting", () => {
    expect((config.permission as Record<string, unknown>).task).toEqual({
      "*": "deny",
      general: "ask",
      explore: "ask",
    });
    expect(config.subagent_depth).toBe(1);
    // Asked of the bridge, never allowed outright: the bridge holds the limit.
    expect(JSON.stringify(config.permission)).not.toMatch(/"(general|explore)":"allow"/);
    const { build, ...agents } = config.agent as Record<
      string,
      { model?: string; permission: unknown }
    >;
    // The primary agent alone may ask the user; it names no model of its own.
    expect(build).toEqual({ permission: { question: "allow" } });
    expect(Object.keys(agents).sort()).toEqual(["explore", "general"]);
    for (const agent of Object.values(agents)) {
      // Unpinned, so it runs the model of the message that started it, which
      // is the run's also after the session changed model.
      expect(agent.model).toBeUndefined();
      // No nesting, and none of OnCue's own tools: those are the primary agent's.
      expect(agent.permission).toEqual({ task: "deny", "oncue_*": "deny" });
    }
  });

  it("the pinned OpenAPI document still names both keys, so a rename fails here before it fails in a sandbox", () => {
    const doc = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../fixtures/opencode-openapi-1.18.30.json", import.meta.url)),
        "utf8",
      ),
    ) as {
      components: {
        schemas: {
          Config: { properties: Record<string, unknown> };
          PermissionConfig: { anyOf: { properties?: Record<string, unknown> }[] };
          PermissionActionConfig: { enum: string[] };
        };
      };
    };
    const schemas = doc.components.schemas;
    expect(
      (schemas.Config.properties.experimental as { properties: Record<string, unknown> }).properties
        .continue_loop_on_deny,
    ).toEqual({ type: "boolean" });
    expect(Object.keys(schemas.Config.properties)).toEqual(
      expect.arrayContaining([
        "permission",
        "subagent_depth",
        "agent",
        "share",
        "autoupdate",
        "snapshot",
        "model",
        "provider",
      ]),
    );
    const permissionObject = schemas.PermissionConfig.anyOf.find(
      (arm) => arm.properties !== undefined,
    );
    // `external_directory` is the gate in front of a read outside the project,
    // which the secrets directory needs allowed by path.
    expect(Object.keys(permissionObject?.properties ?? {})).toEqual(
      expect.arrayContaining(["task", "question", "external_directory"]),
    );
    expect(schemas.PermissionActionConfig.enum).toContain("deny");
    // The secret pause also relies on `ask` being an action, and on a key
    // OpenCode does not name itself (a tool-server tool's) being accepted
    // through `additionalProperties`.
    expect(schemas.PermissionActionConfig.enum).toContain("ask");
    expect(
      (permissionObject as { additionalProperties?: unknown } | undefined)?.additionalProperties,
    ).toBeDefined();
  });

  it("never lets OpenCode start a background subagent, whose call settles before its work ends", () => {
    // OpenCode gates `task`'s `background` on these switches alone; with
    // either set, the call would settle at once and the bridge would report
    // the subagent completed while it still runs.
    expect(ALLOWED_ENV_KEYS).not.toContain("OPENCODE_EXPERIMENTAL");
    expect(ALLOWED_ENV_KEYS).not.toContain("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS");
    const spawn = plannedRuntimeSpawn({
      port: OPENCODE_PORT,
      spawnId: "spawn_1",
      relayPort: 5001,
      toolPort: 5002,
      model: MODEL,
      modelSpec: null,
    });
    expect(Object.keys(spawn.env).filter((key) => key.startsWith("OPENCODE_EXPERIMENTAL"))).toEqual(
      [],
    );
  });
});

describe("replyHeld", () => {
  function clientAnswering(respond: () => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const client = createOpenCodeClient((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init });
      return respond();
    }) as typeof fetch);
    return { client, calls };
  }

  it("answers OpenCode's held request once, and carries a rejection's words to the model", async () => {
    const { client, calls } = clientAnswering(() => Response.json(true));

    expect(await client.replyHeld(4096, "per_1", "once", null)).toBe(true);
    expect(await client.replyHeld(4096, "per 2", "reject", "The user denied this.")).toBe(true);

    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:4096/permission/per_1/reply",
      "http://127.0.0.1:4096/permission/per%202/reply",
    ]);
    expect(calls.map((call) => JSON.parse(String(call.init?.body)))).toEqual([
      { reply: "once" },
      { reply: "reject", message: "The user denied this." },
    ]);
    // Never `always`: that would save a rule inside OpenCode.
    expect(JSON.stringify(calls)).not.toContain("always");
  });

  it("is false for a request that is already gone and for an OpenCode that is", async () => {
    expect(
      await clientAnswering(() => new Response("", { status: 404 })).client.replyHeld(
        4096,
        "per_1",
        "once",
        null,
      ),
    ).toBe(false);
    expect(
      await clientAnswering(() => {
        throw new Error("ECONNREFUSED");
      }).client.replyHeld(4096, "per_1", "reject", "x"),
    ).toBe(false);
  });
});

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fakeFetch(answer: (call: Call) => Response | Promise<Response>): {
  calls: Call[];
  fetch: typeof fetch;
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(input), init };
      calls.push(call);
      return answer(call);
    }) as typeof fetch,
  };
}

describe("OpenCode's server password", () => {
  it("is new for each bridge process, in the one shape the supervisor accepts", () => {
    expect(OPENCODE_SERVER_PASSWORD).toMatch(LOOPBACK_PASSWORD_PATTERN);
    expect(
      reviewRuntimeEnv(RUNTIME_SPAWN_RULES.opencode as RuntimeSpawnRule, {
        OPENCODE_SERVER_PASSWORD,
      }),
    ).toBeNull();
  });

  it("goes on every request the client sends, beside the request's own headers", async () => {
    const { calls, fetch } = fakeFetch(() => Response.json({ healthy: true, version: "1.19.4" }));
    const client = createOpenCodeClient(fetch, "ab".repeat(32));
    await client.health(4096);
    await client.abort(4096, "ses_1");
    const expected = `Basic ${Buffer.from(`opencode:${"ab".repeat(32)}`).toString("base64")}`;
    expect(openCodeAuthorization("ab".repeat(32))).toBe(expected);
    for (const call of calls) {
      expect(call.init?.headers).toMatchObject({ authorization: expected });
    }
    expect(calls).toHaveLength(2);
  });

  it("is this process's own password unless one is given", async () => {
    const { calls, fetch } = fakeFetch(() => new Response("", { status: 200 }));
    await withOpenCodePassword(fetch)("http://127.0.0.1:1/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(calls[0]?.init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json", authorization: openCodeAuthorization() },
    });
  });
});

describe("createOpenCodeClient", () => {
  it("health: healthy with the version when /global/health says so", async () => {
    const { calls, fetch } = fakeFetch(() => Response.json({ healthy: true, version: "1.18.30" }));
    const client = createOpenCodeClient(fetch);
    await expect(client.health(4096)).resolves.toEqual({ kind: "healthy", version: "1.18.30" });
    expect(calls[0]?.url).toBe("http://127.0.0.1:4096/global/health");
  });

  it.each([
    ["a refused connection", () => Promise.reject(new Error("ECONNREFUSED"))],
    ["a non-2xx answer", () => new Response("", { status: 503 })],
    ["a body that is not healthy", () => Response.json({ healthy: false })],
    ["a body that is not JSON", () => new Response("nope", { status: 200 })],
  ])("health: %s is not_yet, never a throw", async (_name, answer) => {
    const client = createOpenCodeClient(fakeFetch(answer).fetch);
    await expect(client.health(4096)).resolves.toMatchObject({ kind: "not_yet" });
  });

  it("health: a probe that hangs is abandoned at its own short bound, so the next one can answer", async () => {
    expect(HEALTH_PROBE_TIMEOUT_MS).toBeLessThan(REQUEST_TIMEOUT_MS);
    vi.useFakeTimers();
    try {
      const hanging = (async (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as typeof fetch;
      const client = createOpenCodeClient(hanging);
      let settled: unknown = null;
      const probe = client.health(4096).then((result) => {
        settled = result;
      });
      await vi.advanceTimersByTimeAsync(HEALTH_PROBE_TIMEOUT_MS - 1);
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await probe;
      expect(settled).toMatchObject({ kind: "not_yet" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("prompt on a fresh run: creates a session, then prompt_async with the model and one text part", async () => {
    const { calls, fetch } = fakeFetch((call) =>
      call.url.endsWith("/session")
        ? Response.json({ id: "ses_new" })
        : new Response(null, { status: 204 }),
    );
    const client = createOpenCodeClient(fetch);
    await expect(
      client.prompt(4096, {
        conversation: null,
        title: "OnCue run run_1",
        text: "Do the thing",
        model: MODEL,
        effort: "medium",
      }),
    ).resolves.toEqual({
      kind: "held",
      conversation: "ses_new",
    });
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:4096/session",
      "http://127.0.0.1:4096/session/ses_new/prompt_async",
    ]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ title: "OnCue run run_1" });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      model: { providerID: "anthropic", modelID: "claude-sonnet-5" },
      // The run's effort names the model's variant of that level.
      variant: "medium",
      parts: [{ type: "text", text: "Do the thing" }],
    });
  });

  it("prompt with attachments puts each image after the text, as OpenCode's own file part", async () => {
    const { calls, fetch } = fakeFetch(() => new Response(null, { status: 204 }));
    const client = createOpenCodeClient(fetch);
    const image = {
      type: "file" as const,
      mime: "image/png",
      url: "file:///var/lib/oncue/attachments/m1/1-screen.png",
      filename: "screen.png",
    };
    await client.prompt(4096, {
      conversation: "ses_1",
      title: "t",
      text: "Look",
      model: MODEL,
      effort: null,
      files: [image],
    });
    expect(JSON.parse(String(calls[0]?.init?.body)).parts).toEqual([
      { type: "text", text: "Look" },
      image,
    ]);
  });

  it("prompt into an existing session skips the create", async () => {
    const { calls, fetch } = fakeFetch(() => new Response(null, { status: 204 }));
    const client = createOpenCodeClient(fetch);
    await expect(
      client.prompt(4096, {
        conversation: "ses_1",
        title: "t",
        text: "More",
        model: MODEL,
        effort: null,
      }),
    ).resolves.toEqual({
      kind: "held",
      conversation: "ses_1",
    });
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:4096/session/ses_1/prompt_async",
    ]);
  });

  it.each([
    [
      "the session create fails",
      () => new Response("", { status: 500 }),
      "opencode did not create a session",
    ],
    ["the create answers no id", () => Response.json({}), "opencode did not create a session"],
    [
      "opencode is unreachable",
      () => Promise.reject(new Error("ECONNREFUSED")),
      "opencode unreachable: ECONNREFUSED",
    ],
  ])("prompt is refused when %s", async (_name, answer, detail) => {
    const client = createOpenCodeClient(fakeFetch(answer).fetch);
    await expect(
      client.prompt(4096, {
        conversation: null,
        title: "t",
        text: "x",
        model: MODEL,
        effort: null,
      }),
    ).resolves.toEqual({
      kind: "refused",
      detail,
    });
  });

  it("prompt is refused when prompt_async answers an error", async () => {
    const { fetch } = fakeFetch((call) =>
      call.url.endsWith("/session")
        ? Response.json({ id: "s" })
        : new Response("", { status: 404 }),
    );
    await expect(
      createOpenCodeClient(fetch).prompt(4096, {
        conversation: null,
        title: "t",
        text: "x",
        model: MODEL,
        effort: null,
      }),
    ).resolves.toEqual({
      kind: "refused",
      detail: "opencode answered 404 to prompt_async",
    });
  });

  it("abort posts to the session's abort route and reads the boolean", async () => {
    const { calls, fetch } = fakeFetch(() => Response.json(true));
    await expect(createOpenCodeClient(fetch).abort(4096, "ses_1")).resolves.toBe(true);
    expect(calls[0]).toMatchObject({
      url: "http://127.0.0.1:4096/session/ses_1/abort",
      init: { method: "POST" },
    });
    await expect(
      createOpenCodeClient(fakeFetch(() => Response.json(false)).fetch).abort(4096, "s"),
    ).resolves.toBe(false);
    await expect(
      createOpenCodeClient(fakeFetch(() => Promise.reject(new Error("x"))).fetch).abort(4096, "s"),
    ).resolves.toBe(false);
  });

  it("subscribe reads the SSE stream, parses each event, and resolves when it ends", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"type":"server.connected","properties":{}}\n\n'));
        controller.enqueue(
          encoder.encode('data: {"type":"session.idle","properties":{"sessionID":"s"}}\n'),
        );
        controller.enqueue(encoder.encode("\ndata: not json\n\n"));
        controller.close();
      },
    });
    const { calls, fetch } = fakeFetch(() => new Response(body, { status: 200 }));
    const seen: RuntimeEvent[] = [];
    await createOpenCodeClient(fetch).subscribe(
      4096,
      (event) => seen.push(event),
      new AbortController().signal,
    );
    expect(calls[0]?.url).toBe("http://127.0.0.1:4096/event");
    expect(seen).toEqual([
      { kind: "server_connected" },
      { kind: "session_idle", sessionId: "s" },
      { kind: "unknown", wireKind: "", raw: "" },
    ]);
  });

  it("subscribe waits for the bridge's room before each read, leaving the stream unread meanwhile", async () => {
    let pull = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pull += 1;
        const encoder = new TextEncoder();
        if (pull === 1) {
          controller.enqueue(
            encoder.encode('data: {"type":"server.connected","properties":{}}\n\n'),
          );
          return;
        }
        controller.close();
      },
    });
    const { fetch } = fakeFetch(() => new Response(body, { status: 200 }));
    const seen: RuntimeEvent[] = [];
    let release: () => void = () => {};
    let rooms = 0;
    const room = () => {
      rooms += 1;
      // The second read waits until the bridge has room again.
      return rooms === 2 ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
    };
    const done = createOpenCodeClient(fetch).subscribe(
      4096,
      (event) => seen.push(event),
      new AbortController().signal,
      () => {},
      room,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toEqual([{ kind: "server_connected" }]);
    expect(rooms).toBe(2);
    let ended = false;
    void done.then(() => {
      ended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Paused: the end of the stream is not even read until there is room.
    expect(ended).toBe(false);
    release();
    await done;
    expect(seen).toEqual([{ kind: "server_connected" }]);
  });

  it("subscribe resolves rather than throws when the stream cannot be opened", async () => {
    await expect(
      createOpenCodeClient(fakeFetch(() => Promise.reject(new Error("x"))).fetch).subscribe(
        4096,
        () => {},
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    await expect(
      createOpenCodeClient(fakeFetch(() => new Response("", { status: 500 })).fetch).subscribe(
        4096,
        () => {},
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("a message OpenCode is slow to take", () => {
  const SESSION = "ses_1";
  const turn = {
    conversation: SESSION,
    title: "t",
    text: "x",
    model: MODEL,
    effort: null,
  };

  /** An OpenCode whose answers to `prompt_async` and event stream the test releases by hand. */
  function slowOpenCode() {
    const prompts: { answer: (response: Response) => void; fail: (error: Error) => void }[] = [];
    const aborts: string[] = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | null = null;
    const { calls, fetch } = fakeFetch((call) => {
      if (call.url.endsWith("/event")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
            },
          }),
        );
      }
      if (call.url.endsWith("/abort")) {
        aborts.push(call.url);
        return Response.json(true);
      }
      return new Promise<Response>((answer, fail) => {
        prompts.push({ answer, fail });
      });
    });
    const client = createOpenCodeClient(fetch);
    const send = (...events: unknown[]): void => {
      const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
      stream?.enqueue(new TextEncoder().encode(text));
    };
    return {
      client,
      calls,
      prompts,
      aborts,
      send,
      posts: () => calls.filter((call) => call.url.endsWith("/prompt_async")).length,
    };
  }

  const userMessage = (id: string, sessionID = SESSION, created = Date.now()) => ({
    type: "message.updated",
    properties: { sessionID, info: { id, sessionID, role: "user", time: { created } } },
  });
  const idle = { type: "session.idle", properties: { sessionID: SESSION } };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is held when the answer comes long after the ordinary request bound, sent once", async () => {
    const h = slowOpenCode();
    const prompt = h.client.prompt(4096, turn);
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS / 2);
    h.prompts[0]?.answer(new Response(null, { status: 204 }));
    await expect(prompt).resolves.toEqual({ kind: "held", conversation: SESSION });
    expect(h.posts()).toBe(1);
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS);
    expect(h.posts()).toBe(1);
    expect(h.aborts).toEqual([]);
  });

  it("is held on the event stream's word alone, before the turn's next event is passed on", async () => {
    const h = slowOpenCode();
    const order: string[] = [];
    void h.client.subscribe(4096, (event) => order.push(event.kind), new AbortController().signal);
    void h.client.prompt(4096, turn).then((result) => order.push(result.kind));
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 2);
    // In one chunk, as a blocked OpenCode sends them when it wakes.
    h.send(userMessage("msg_1"), idle);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["held", "message_started", "session_idle"]);
    // A late failure of the request itself changes nothing.
    h.prompts[0]?.fail(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS);
    expect(h.posts()).toBe(1);
    expect(h.aborts).toEqual([]);
  });

  it("takes no other message for its own: an older one's update, another session's, or one already matched", async () => {
    const h = slowOpenCode();
    void h.client.subscribe(4096, () => {}, new AbortController().signal);
    const before = Date.now();
    await vi.advanceTimersByTimeAsync(10);
    const settled: string[] = [];
    void h.client.prompt(4096, turn).then(() => settled.push("first"));
    void h.client.prompt(4096, turn).then(() => settled.push("second"));
    await vi.advanceTimersByTimeAsync(10);
    h.send(userMessage("msg_old", SESSION, before), userMessage("msg_child", "ses_child"));
    await vi.advanceTimersByTimeAsync(5);
    expect(settled).toEqual([]);
    h.send(userMessage("msg_1"), userMessage("msg_1"));
    await vi.advanceTimersByTimeAsync(5);
    expect(settled).toEqual(["first"]);
    h.send(userMessage("msg_2"));
    await vi.advanceTimersByTimeAsync(5);
    expect(settled).toEqual(["first", "second"]);
  });

  it("a hung OpenCode fails the message at the bound, in plain words, and it is not sent again", async () => {
    const h = slowOpenCode();
    let result: unknown = null;
    void h.client.prompt(4096, turn).then((settled) => {
      result = settled;
    });
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS - 1);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({
      kind: "refused",
      detail: "opencode is not responding: it did not take the message within 240 seconds",
    });
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS * 3);
    expect(h.posts()).toBe(1);
  });

  it("creating the session and sending the message share the one bound", async () => {
    const hanging = fakeFetch(
      (call) =>
        new Promise<Response>((resolve, reject) => {
          if (call.url.endsWith("/session")) {
            setTimeout(() => resolve(Response.json({ id: SESSION })), PROMPT_TAKEN_TIMEOUT_MS - 10);
          }
          call.init?.signal?.addEventListener("abort", () => reject(call.init?.signal?.reason));
        }),
    );
    let result: unknown = null;
    void createOpenCodeClient(hanging.fetch)
      .prompt(4096, { ...turn, conversation: null })
      .then((settled) => {
        result = settled;
      });
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS);
    expect(result).toMatchObject({
      kind: "refused",
      detail: expect.stringContaining("not responding"),
    });

    const never = fakeFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.init?.signal?.addEventListener("abort", () => reject(call.init?.signal?.reason));
        }),
    );
    let second: unknown = null;
    void createOpenCodeClient(never.fetch)
      .prompt(4096, { ...turn, conversation: null })
      .then((settled) => {
        second = settled;
      });
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS);
    expect(second).toMatchObject({
      kind: "refused",
      detail: expect.stringContaining("not responding"),
    });
    expect(never.calls).toHaveLength(1);
  });

  it("a message taken after its run was failed is stopped, so it does not run unseen", async () => {
    const h = slowOpenCode();
    void h.client.subscribe(4096, () => {}, new AbortController().signal);
    const prompt = h.client.prompt(4096, turn);
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS);
    await expect(prompt).resolves.toMatchObject({ kind: "refused" });
    h.send(userMessage("msg_1"));
    await vi.advanceTimersByTimeAsync(5);
    h.prompts[0]?.answer(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(h.aborts).toEqual([`http://127.0.0.1:4096/session/${SESSION}/abort`]);
  });

  it("but not when a newer message followed it into the session, which the stop would end too", async () => {
    const h = slowOpenCode();
    void h.client.prompt(4096, turn);
    await vi.advanceTimersByTimeAsync(PROMPT_TAKEN_TIMEOUT_MS);
    const next = h.client.prompt(4096, turn);
    await vi.advanceTimersByTimeAsync(1);
    h.prompts[0]?.answer(new Response(null, { status: 204 }));
    h.prompts[1]?.answer(new Response(null, { status: 204 }));
    await expect(next).resolves.toEqual({ kind: "held", conversation: SESSION });
    expect(h.aborts).toEqual([]);
  });

  it("a dead OpenCode fails at once, not at the bound", async () => {
    const h = slowOpenCode();
    const prompt = h.client.prompt(4096, turn);
    h.prompts[0]?.fail(new Error("ECONNREFUSED"));
    await expect(prompt).resolves.toEqual({
      kind: "refused",
      detail: "opencode unreachable: ECONNREFUSED",
    });
  });
});

describe("OPENCODE_PREPARE_COMMAND", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function run(plant: (dir: string) => void = () => {}): string {
    const root = mkdtempSync(join(tmpdir(), "oncue-prepare-"));
    roots.push(root);
    const dir = join(root, "opencode");
    plant(dir);
    execFileSync("/bin/sh", ["-c", OPENCODE_PREPARE_COMMAND], {
      env: { PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: root },
    });
    return dir;
  }

  it("leaves what OpenCode checks before it installs: node_modules and a lock file naming the plugin", () => {
    const dir = run();
    expect(existsSync(join(dir, "node_modules"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"))).toMatchObject({
      packages: { "": { dependencies: { "@opencode-ai/plugin": expect.any(String) } } },
    });
  });

  it.each(["package.json", "package-lock.json", "node_modules"])(
    "leaves a directory that already has %s alone",
    (name) => {
      const dir = run((config) => {
        mkdirSync(config);
        writeFileSync(join(config, name), "theirs");
      });
      expect(readFileSync(join(dir, name), "utf8")).toBe("theirs");
      const others = ["package.json", "package-lock.json", "node_modules"].filter(
        (other) => other !== name,
      );
      expect(others.some((other) => existsSync(join(dir, other)))).toBe(false);
    },
  );
});

describe("SseDecoder", () => {
  it("joins multi-line data, ignores other fields, and survives a chunk boundary inside a line", () => {
    const decoder = new SseDecoder();
    expect(decoder.push('event: message\nid: 1\ndata: {"a":\ndata: 1}\n')).toEqual([]);
    expect(decoder.push('\r\n: comment\ndata: {"b":2}\n\ndata: {"c"')).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
    expect(decoder.push(":3}\n\n")).toEqual([{ c: 3 }]);
  });
});

describe("replyQuestion", () => {
  function clientAnswering(respond: () => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const client = createOpenCodeClient((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init });
      return respond();
    }) as typeof fetch);
    return { client, calls };
  }

  it("replies with one list per question, and rejects a dismissal with no body", async () => {
    const { client, calls } = clientAnswering(() => Response.json(true));
    expect(
      await client.replyQuestion(4096, "que_1", {
        kind: "answer",
        answers: [["Postgres"], ["Web", "my own"]],
      }),
    ).toBe(true);
    expect(
      await client.replyQuestion(4096, "que 2", { kind: "dismiss", reason: "dismissed" }),
    ).toBe(true);
    expect(calls.map((call) => [call.url, call.init?.method])).toEqual([
      ["http://127.0.0.1:4096/question/que_1/reply", "POST"],
      ["http://127.0.0.1:4096/question/que%202/reject", "POST"],
    ]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      answers: [["Postgres"], ["Web", "my own"]],
    });
    expect(calls[1]?.init?.body).toBeUndefined();
  });

  it("is false for a question already gone and for an OpenCode that is", async () => {
    expect(
      await clientAnswering(() => new Response("{}", { status: 404 })).client.replyQuestion(
        4096,
        "que_1",
        { kind: "dismiss", reason: "dismissed" },
      ),
    ).toBe(false);
    expect(
      await clientAnswering(() => {
        throw new Error("ECONNREFUSED");
      }).client.replyQuestion(4096, "que_1", { kind: "answer", answers: [] }),
    ).toBe(false);
  });
});

describe("pendingQuestions", () => {
  function clientListing(respond: () => Response | Promise<Response>) {
    const urls: string[] = [];
    const client = createOpenCodeClient((async (input: string | URL | Request) => {
      urls.push(String(input));
      return respond();
    }) as typeof fetch);
    return { client, urls };
  }

  it("lists the questions OpenCode is waiting on", async () => {
    const { client, urls } = clientListing(() =>
      Response.json([
        {
          id: "que_1",
          sessionID: "ses_1",
          questions: [{ question: "Which database?", header: "Database", options: [] }],
        },
      ]),
    );
    expect(await client.pendingQuestions?.(4096)).toMatchObject([
      { kind: "question_asked", requestId: "que_1", questions: [{ text: "Which database?" }] },
    ]);
    expect(urls).toEqual(["http://127.0.0.1:4096/question"]);
  });

  it("is empty for a refusal and for an OpenCode that is gone", async () => {
    expect(
      await clientListing(() => new Response("no", { status: 500 })).client.pendingQuestions?.(
        4096,
      ),
    ).toEqual([]);
    expect(
      await clientListing(() => {
        throw new Error("ECONNREFUSED");
      }).client.pendingQuestions?.(4096),
    ).toEqual([]);
  });
});

describe("OpenCode 1.19.4's own compaction point", () => {
  it("declares an input limit only for a model that takes less than its window", () => {
    const declared = (spec: Partial<ModelGrantSpec>) => {
      const config = opencodeConfig({
        relayPort: 1,
        toolPort: 2,
        secretsDir: "/s",
        attachmentsDir: "/a",
        model: { provider: "openai", modelId: "gpt-6.2-sol" },
        modelSpec: {
          name: "GPT-6.2 Sol",
          contextWindow: 1_050_000,
          maxOutput: 128_000,
          effortLevels: null,
          imageInput: true,
          ...spec,
        },
      });
      const models = (config.provider as Record<string, Record<string, unknown>>).openai?.models as
        | Record<string, { limit: unknown }>
        | undefined;
      return models?.["gpt-6.2-sol"]?.limit;
    };
    expect(declared({})).toEqual({ context: 1_050_000, output: 128_000 });
    expect(declared({ maxInput: 922_000 })).toEqual({
      context: 1_050_000,
      input: 922_000,
      output: 128_000,
    });
    expect(declared({ maxInput: 922_000, harnessWindow: 272_000 })).toEqual({
      context: 1_050_000,
      input: 272_000,
      output: 128_000,
    });
  });

  it("is the input limit less the buffer it keeps, where the model takes less than its window", () => {
    const gpt6 = { contextWindow: 1_050_000, maxOutput: 128_000, maxInput: 922_000 };
    // OpenAI's cap less OpenCode's 20,000 buffer, the smaller of it and the output reserved.
    expect(openCodeAutoCompactAt(gpt6)).toBe(902_000);
    // Held under the price line, it compacts below the line.
    expect(openCodeAutoCompactAt({ ...gpt6, harnessWindow: 272_000 })).toBe(252_000);
    // A reserve smaller than the buffer is kept instead.
    expect(
      openCodeAutoCompactAt({ contextWindow: 200_000, maxOutput: 8_000, maxInput: 100_000 }),
    ).toBe(92_000);
    // No output limit reads as OUTPUT_TOKEN_MAX, so the buffer applies.
    expect(openCodeAutoCompactAt({ contextWindow: 200_000, maxOutput: 0, maxInput: 100_000 })).toBe(
      80_000,
    );
    expect(
      openCodeAutoCompactAt({ contextWindow: 200_000, maxOutput: 64_000, maxInput: 10_000 }),
    ).toBe(0);
    expect(OPENCODE_COMPACTION_BUFFER).toBe(20_000);
  });

  it("is the window less the output it reserves, at most OUTPUT_TOKEN_MAX", () => {
    // Sonnet 4.5: 200k window, 64k output, of which OpenCode reserves 32k.
    expect(openCodeAutoCompactAt({ contextWindow: 200_000, maxOutput: 64_000 })).toBe(168_000);
    expect(openCodeAutoCompactAt({ contextWindow: 200_000, maxOutput: 8_000 })).toBe(192_000);
    expect(openCodeAutoCompactAt({ contextWindow: 10_000, maxOutput: 64_000 })).toBe(0);
    expect(OPENCODE_OUTPUT_TOKEN_MAX).toBe(32_000);
    expect(OPENCODE_RUNTIME.autoCompactAt).toBe(openCodeAutoCompactAt);
  });

  it("rests on a config that sets no compaction and no input limit", () => {
    const config = JSON.stringify(
      opencodeConfig({
        relayPort: 1,
        toolPort: 2,
        model: { provider: "anthropic", modelId: "claude-sonnet-4-5-20250929" },
        modelSpec: {
          name: "Claude Sonnet 4.5",
          contextWindow: 200_000,
          maxOutput: 64_000,
          effortLevels: null,
          imageInput: true,
        },
        secretsDir: "/s",
        attachmentsDir: "/a",
      }),
    );
    expect(config).not.toContain("compaction");
    expect(config).toContain('"limit":{"context":200000,"output":64000}');
    expect(ALLOWED_ENV_KEYS).not.toContain("OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX");
  });
});
