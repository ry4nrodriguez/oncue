import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveKeyring, type Keyring, sealCredential } from "./envelope";
import type { ProviderAdapter } from "./providers/adapter";
import { GOOGLE_TEXT_FLOOR_TOKENS } from "./providers/google";
import { RESPONSES_TEXT_FLOOR_TOKENS } from "./providers/responses-provider";
import { generateSessionTitle, TITLE_SYSTEM, titlePrompt } from "./title";

const NAME = "Fix the login redirect";
const NOW = "2026-12-03T09:00:00.000Z";
const TITLE_AT = "2026-12-03T10:00:00.000Z";
const WORKSPACE = "wsp_title_later";
const CONNECTION = "mc_title_later";
/** Plainly fake, and no shape the secret scanner knows. */
const KEY = "fake-later-titlecanary2";
const ORIGIN = "https://provider.double";
const OPENING = "The login page redirects forever after sign-in.";

type LaterProvider = "google" | "xai" | "meta";

const MODEL: Record<LaterProvider, string> = {
  google: "gemini-4-hydrogen",
  xai: "grok-4.7",
  meta: "muse-spark-1.3",
};

/** Where each provider's text call goes, and the header its key travels in. */
const SENT_TO: Record<LaterProvider, { readonly path: string; readonly header: [string, string] }> =
  {
    google: {
      path: "/v1beta/models/gemini-4-hydrogen:generateContent",
      header: ["x-goog-api-key", KEY],
    },
    xai: { path: "/v1/responses", header: ["authorization", `Bearer ${KEY}`] },
    meta: { path: "/v1/responses", header: ["authorization", `Bearer ${KEY}`] },
  };

function responsesAnswer(usage: Record<string, unknown>) {
  return {
    output: [
      { type: "reasoning", summary: [] },
      { type: "message", content: [{ type: "output_text", text: NAME }] },
    ],
    usage,
  };
}

/** A whole answer in each provider's shape: 80 prompt tokens, 6 answer tokens, 20 thinking. */
const ANSWER: Record<LaterProvider, Record<string, unknown>> = {
  google: {
    responseId: "r-1",
    candidates: [
      {
        content: {
          parts: [{ text: "Weighing names", thought: true }, { text: NAME }],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 6, thoughtsTokenCount: 20 },
  },
  xai: responsesAnswer({
    input_tokens: 80,
    output_tokens: 26,
    output_tokens_details: { reasoning_tokens: 20 },
  }),
  meta: responsesAnswer({
    input_tokens: 80,
    output_tokens: 26,
    output_tokens_details: { reasoning_tokens: 20 },
  }),
};

/**
 * Each call priced at its model's list: Gemini 4 Hydrogen $1.50 in and $7.50
 * out, Grok 4.7 $2 and $6, Muse Spark 1.3 $1.25 and $4.25 per million, with
 * thinking priced as output.
 */
const COST: Record<LaterProvider, number> = {
  google: 80 * 1_500 + 26 * 7_500,
  xai: 80 * 2_000 + 26 * 6_000,
  meta: 80 * 1_250 + 26 * 4_250,
};

const originFor = (_adapter: ProviderAdapter) => ORIGIN;

async function credentialKeyring(): Promise<Keyring<"credential">> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  const result = await deriveKeyring(`1:${text}`, "credential");
  if (result.kind !== "ok") {
    throw new Error("expected a keyring");
  }
  return result.keyring;
}

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

function providerAnswering(answer: () => Response): { fetchImpl: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return answer();
  };
  return { fetchImpl, sent };
}

describe.each(["google", "xai", "meta"] as const)("naming a session with %s", (provider) => {
  let keyring: Keyring<"credential">;

  beforeEach(async () => {
    keyring = await credentialKeyring();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user (id, status, created_at, updated_at)
         VALUES ('usr_title_later', 'active', ?, ?) ON CONFLICT DO NOTHING`,
      ).bind(NOW, NOW),
      env.DB.prepare(
        `INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at)
         VALUES (?, 'usr_title_later', 'private', ?, ?) ON CONFLICT DO NOTHING`,
      ).bind(WORKSPACE, NOW, NOW),
      env.DB.prepare("DELETE FROM model_connection"),
    ]);
    const sealed = await sealCredential(
      keyring,
      { connectionId: CONNECTION, workspaceId: WORKSPACE, provider },
      KEY,
    );
    await env.DB.prepare(
      `INSERT INTO model_connection (
         connection_id, workspace_id, provider, auth_type, credential_reference,
         status, provider_account_hint, expires_at, last_validated_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'api_key', ?, 'active', '...ary2', NULL, ?, ?, ?)`,
    )
      .bind(CONNECTION, WORKSPACE, provider, sealed, NOW, NOW, NOW)
      .run();
  });

  it("asks the provider's own path with the stored key, and prices the answer at its list", async () => {
    const double = providerAnswering(() => Response.json(ANSWER[provider]));
    const answered = await generateSessionTitle(
      { db: env.DB, keyring, fetchImpl: double.fetchImpl, originFor, now: () => TITLE_AT },
      { workspaceId: WORKSPACE, connectionId: CONNECTION, modelId: MODEL[provider], text: OPENING },
    );

    expect(answered).toMatchObject({
      kind: "named",
      title: NAME,
      usage: {
        provider,
        modelId: MODEL[provider],
        tokens: { inputTokens: 80, outputTokens: 6, reasoningTokens: 20 },
        costNanoUsd: COST[provider],
        costSource: "list",
      },
    });
    expect(double.sent).toHaveLength(1);
    const sent = double.sent[0] as Sent;
    expect(sent.url).toBe(`${ORIGIN}${SENT_TO[provider].path}`);
    const [header, value] = SENT_TO[provider].header;
    expect(sent.headers.get(header)).toBe(value);
    expect(JSON.stringify(answered).includes("titlecanary")).toBe(false);
  });

  it("sends the naming instruction as the system text and no tools", async () => {
    const double = providerAnswering(() => Response.json(ANSWER[provider]));
    await generateSessionTitle(
      { db: env.DB, keyring, fetchImpl: double.fetchImpl, originFor, now: () => TITLE_AT },
      { workspaceId: WORKSPACE, connectionId: CONNECTION, modelId: MODEL[provider], text: OPENING },
    );
    const body = (double.sent[0] as Sent).body;
    expect("tools" in body).toBe(false);
    if (provider === "google") {
      expect(body).toEqual({
        systemInstruction: { parts: [{ text: TITLE_SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: titlePrompt(OPENING) }] }],
        generationConfig: { maxOutputTokens: GOOGLE_TEXT_FLOOR_TOKENS },
      });
    } else {
      expect(body).toEqual({
        model: MODEL[provider],
        instructions: TITLE_SYSTEM,
        input: titlePrompt(OPENING),
        max_output_tokens: RESPONSES_TEXT_FLOOR_TOKENS,
        store: false,
      });
    }
  });
});
