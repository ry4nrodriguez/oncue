import { env } from "cloudflare:test";
import { SIDE_LIMITS } from "@oncue/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import { createProviderDouble } from "../test/provider-double";
import { deriveKeyring, type Keyring, sealCredential } from "./envelope";
import { PROVIDER_ADAPTERS, type ProviderAdapter, type ProviderId } from "./providers/adapter";
import { openSideKey, type SideAnswerRequest, streamSideAnswer } from "./side-answer";

const NOW = "2026-12-03T00:00:00.000Z";
const KEY = "sk-side-0000000000000000";
const ORIGIN = "https://provider.double";
const originFor = (_adapter: ProviderAdapter) => ORIGIN;

let keyring: Keyring<"credential">;
let seeded = 0;

beforeAll(async () => {
  const derived = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "credential");
  if (derived.kind !== "ok") {
    throw new Error("the test runner always configures a keyring");
  }
  keyring = derived.keyring;
});

/** A workspace and connection of its own, so no test reads another's rows. */
async function connection(
  options: { provider?: ProviderId; status?: string; sealed?: string } = {},
): Promise<{ workspaceId: string; connectionId: string }> {
  seeded += 1;
  const workspaceId = `ws_side_${seeded}`;
  const connectionId = `conn_side_${seeded}`;
  const userId = `usr_side_${seeded}`;
  const provider = options.provider ?? "anthropic";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)",
    ).bind(userId, NOW, NOW),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?)",
    ).bind(workspaceId, userId, NOW, NOW),
  ]);
  const sealed =
    options.sealed ?? (await sealCredential(keyring, { connectionId, workspaceId, provider }, KEY));
  await env.DB.prepare(
    `INSERT INTO model_connection (
       connection_id, workspace_id, provider, auth_type, credential_reference,
       status, provider_account_hint, expires_at, last_validated_at, created_at, updated_at
     ) VALUES (?, ?, ?, 'api_key', ?, ?, '...0000', NULL, ?, ?, ?)`,
  )
    .bind(connectionId, workspaceId, provider, sealed, options.status ?? "active", NOW, NOW, NOW)
    .run();
  return { workspaceId, connectionId };
}

describe("openSideKey", () => {
  it("opens an active connection's key in its own workspace", async () => {
    const { workspaceId, connectionId } = await connection({ provider: "openai" });
    expect(await openSideKey({ db: env.DB, keyring }, workspaceId, connectionId)).toEqual({
      kind: "ok",
      provider: "openai",
      credential: KEY,
    });
  });

  it("has no key for another workspace's connection", async () => {
    const { connectionId } = await connection();
    const other = await connection();
    expect(await openSideKey({ db: env.DB, keyring }, other.workspaceId, connectionId)).toEqual({
      kind: "no_key",
    });
  });

  it("has no key for a connection that is not active", async () => {
    const { workspaceId, connectionId } = await connection({ status: "invalid" });
    expect(await openSideKey({ db: env.DB, keyring }, workspaceId, connectionId)).toEqual({
      kind: "no_key",
    });
  });

  it("has no key for a sealed value that will not open", async () => {
    const { workspaceId, connectionId } = await connection({ sealed: "not-an-envelope" });
    expect(await openSideKey({ db: env.DB, keyring }, workspaceId, connectionId)).toEqual({
      kind: "no_key",
    });
  });
});

const REQUEST: SideAnswerRequest = {
  modelId: "claude-sonnet-4-6",
  effort: "low",
  system: "beside",
  turns: [{ role: "user", text: "What is it doing?", cacheMark: true }],
};

function sse(lines: readonly string[], options: { gapMs?: number; close?: boolean } = {}) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
        if (options.gapMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.gapMs));
        }
      }
      if (options.close !== false) {
        controller.close();
      }
    },
  });
}

function streamingFetch(body: ReadableStream<Uint8Array> | null): typeof fetch {
  return (async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;
}

function delta(text: string): string {
  return `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n`;
}

async function ask(
  fetchImpl: typeof fetch,
  options: { provider?: ProviderId; signal?: AbortSignal; timeoutMs?: number } = {},
) {
  const pieces: string[] = [];
  const result = await streamSideAnswer(
    { fetchImpl, originFor },
    { provider: options.provider ?? "anthropic", credential: KEY },
    REQUEST,
    {
      signal: options.signal ?? new AbortController().signal,
      onText: (piece) => pieces.push(piece),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
  );
  return { result, pieces };
}

describe("streamSideAnswer", () => {
  it.each(["anthropic", "openai"] as const)(
    "streams %s's answer through the provider double and reports its usage",
    async (provider) => {
      const double = createProviderDouble(provider);
      const { result, pieces } = await ask(double.fetchImpl, { provider });
      expect(result.end.kind).toBe("done");
      expect(result.end.text.length).toBeGreaterThan(0);
      expect(pieces.join("")).toBe(result.end.text);
      expect(result.usage?.provider).toBe(provider);
      expect(result.usage?.interrupted).toBe(false);
      expect(double.calls[0]?.effort).toBe("low");
      expect(double.calls[0]?.url.startsWith(ORIGIN)).toBe(true);
    },
  );

  it.each(["google", "xai", "meta"] as const)(
    "streams %s's answer through the provider double on its streaming route",
    async (provider) => {
      const double = createProviderDouble(provider);
      const modelId = PROVIDER_ADAPTERS[provider].defaultModel.modelId;
      const pieces: string[] = [];
      const result = await streamSideAnswer(
        { fetchImpl: double.fetchImpl, originFor },
        { provider, credential: KEY },
        { ...REQUEST, modelId, effort: null },
        { signal: new AbortController().signal, onText: (piece) => pieces.push(piece) },
      );
      expect(result.end.kind).toBe("done");
      expect(result.end.text.length).toBeGreaterThan(0);
      expect(pieces.join("")).toBe(result.end.text);
      expect(result.usage?.provider).toBe(provider);
      expect(result.usage?.tokens.inputTokens).toBeGreaterThan(0);
      expect(double.calls[0]?.url).toBe(
        provider === "google"
          ? `${ORIGIN}/v1beta/models/${modelId}:streamGenerateContent?alt=sse`
          : `${ORIGIN}/v1/responses`,
      );
    },
  );

  it("keeps the text before an error Google sends partway, which names no event type", async () => {
    const google = (text: string) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n`;
    const error = `data: ${JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } })}\n`;
    const { result } = await ask(streamingFetch(sse([google("half "), error, google("never")])), {
      provider: "google",
    });
    expect(result.end).toEqual({
      kind: "failed",
      text: "half ",
      failure: "temporary_service_failure",
    });
  });

  it("sends the workspace's key in the provider's own header and never in the body", async () => {
    let seen: { headers: Headers; body: string } | null = null;
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      seen = { headers: new Headers(init?.headers), body: String(init?.body) };
      return new Response(sse([delta("ok")]), { status: 200 });
    }) as typeof fetch;
    await ask(fetchImpl);
    expect(seen).not.toBeNull();
    const sent = seen as unknown as { headers: Headers; body: string };
    expect(sent.headers.get("x-api-key")).toBe(KEY);
    expect(sent.body).not.toContain(KEY);
    expect(JSON.parse(sent.body)).toMatchObject({
      stream: true,
      max_tokens: SIDE_LIMITS.answerTokens,
    });
  });

  it("fails with the provider's category, never its words, and counts nothing when refused", async () => {
    const { result } = await ask(createProviderDouble("anthropic", "rate_limited").fetchImpl);
    expect(result).toEqual({ end: { kind: "failed", text: "", failure: "rate_limited" } });
  });

  it("fails as a service failure when a refusal's body is not JSON", async () => {
    const fetchImpl = (async () =>
      new Response("<html>bad gateway</html>", { status: 502 })) as typeof fetch;
    const { result } = await ask(fetchImpl);
    expect(result.end).toMatchObject({ kind: "failed", failure: "temporary_service_failure" });
  });

  it("keeps the text before an error the provider sends partway, and counts what it spent", async () => {
    const error = `data: ${JSON.stringify({ type: "error", error: { type: "overloaded_error" } })}\n`;
    const { result } = await ask(streamingFetch(sse([delta("half "), error, delta("never")])));
    expect(result.end).toEqual({
      kind: "failed",
      text: "half ",
      failure: "temporary_service_failure",
    });
    expect(result.usage?.interrupted).toBe(true);
  });

  it("reads only data lines that carry text, whatever else the stream holds", async () => {
    const { result, pieces } = await ask(
      streamingFetch(
        sse([
          "event: content_block_delta\n",
          ": a comment\n",
          "data:\n",
          "data: [DONE]\n",
          "data: not json\n",
          "data: null\n",
          "data: 5\n",
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12 } } })}\n`,
          delta(""),
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"one "}}\r\n',
          // The last line has no newline after it, and is read all the same.
          delta("two").trimEnd(),
        ]),
      ),
    );
    expect(result.end).toEqual({ kind: "done", text: "one two", cut: false });
    expect(pieces).toEqual(["one ", "two"]);
    expect(result.usage?.tokens.inputTokens).toBe(12);
  });

  it("cuts an answer at its length and stops reading", async () => {
    const long = "x".repeat(SIDE_LIMITS.answerChars - 3);
    const { result, pieces } = await ask(
      streamingFetch(sse([delta(long), delta("abcdef"), delta("more")])),
    );
    expect(result.end).toEqual({ kind: "done", text: `${long}abc`, cut: true });
    expect(pieces).toEqual([long, "abc"]);
    expect(result.usage?.interrupted).toBe(true);
  });

  it("cuts at the length when a piece lands exactly on it, and takes nothing after", async () => {
    const exact = "y".repeat(SIDE_LIMITS.answerChars);
    const { result, pieces } = await ask(streamingFetch(sse([delta(exact) + delta("z")])));
    expect(result.end).toEqual({ kind: "done", text: exact, cut: true });
    expect(pieces).toEqual([exact]);
  });

  it("is done with no text when the answer has no body", async () => {
    const { result } = await ask(streamingFetch(null));
    expect(result.end).toEqual({ kind: "done", text: "", cut: false });
    expect(result.usage?.interrupted).toBe(false);
  });

  it("is stopped, keeping what arrived, when the person stops it partway", async () => {
    const stop = new AbortController();
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(delta("partial")));
          signal.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const pending = ask(fetchImpl, { signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    const { result } = await pending;
    expect(result.end).toEqual({ kind: "stopped", text: "partial" });
    expect(result.usage?.interrupted).toBe(true);
  });

  it("is stopped, and times out, even when the body ignores the signal", async () => {
    const deaf = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(delta("held ")));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const stop = new AbortController();
    const pending = ask(deaf, { signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    expect((await pending).result.end).toEqual({ kind: "stopped", text: "held " });
    const { result } = await ask(deaf, { timeoutMs: 30 });
    expect(result.end).toEqual({ kind: "failed", text: "held ", failure: "timeout" });
  });

  it("is stopped before any word when stopped before it began", async () => {
    const stop = new AbortController();
    stop.abort();
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted === true) {
        throw new Error("aborted");
      }
      return new Response(sse([delta("never")]), { status: 200 });
    }) as typeof fetch;
    const { result } = await ask(fetchImpl, { signal: stop.signal });
    expect(result).toEqual({ end: { kind: "stopped", text: "" } });
  });

  it("fails as timed out when the answer runs past its time", async () => {
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(delta("slow ")));
          signal.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const { result } = await ask(fetchImpl, { timeoutMs: 30 });
    expect(result.end).toEqual({ kind: "failed", text: "slow ", failure: "timeout" });
  });

  it("fails as a service failure when the provider cannot be reached", async () => {
    const fetchImpl = (async () => {
      throw new Error("no route to provider");
    }) as typeof fetch;
    const { result } = await ask(fetchImpl);
    expect(result).toEqual({
      end: { kind: "failed", text: "", failure: "temporary_service_failure" },
    });
  });
});
