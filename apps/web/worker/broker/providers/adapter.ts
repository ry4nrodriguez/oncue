// The provider adapter boundary (record 15). An adapter speaks one provider's
// wire format and maps its errors onto the stable failure categories;
// `forward.ts` depends on adapters, never the reverse, so a provider quirk
// cannot leak into broker policy. `ProviderCategory` excludes `broker_failure`,
// which only the broker can judge, so an adapter cannot return it.

import type { ModelFailureCategory } from "@oncue/protocol";
import type { WireShapeId } from "../shapes/shape";
import { anthropicAdapter } from "./anthropic";
import type { ModelSpec } from "./catalog";
import { googleAdapter } from "./google";
import { metaAdapter } from "./meta";
import { openaiAdapter } from "./openai";
import { xaiAdapter } from "./xai";

/** The same list as `@oncue/models`' providers; the catalog test holds them equal. */
export const PROVIDER_IDS = ["anthropic", "openai", "google", "xai", "meta"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export type ProviderCategory = Exclude<ModelFailureCategory, "broker_failure">;

export interface ProviderValidateInput {
  readonly origin: string;
  readonly credential: string;
  readonly fetchImpl: typeof fetch;
}

export interface ProviderTextRequest {
  readonly model: string;
  readonly system: string;
  readonly user: string;
  /** The most the answer may run to, in output tokens. */
  readonly maxOutputTokens: number;
}

/** One turn of a several-turn exchange; the provider's own roles. */
export interface ProviderChatTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
  /**
   * Where the provider may cache the prompt up to and including this turn.
   * Anthropic needs the mark named; OpenAI caches a long prefix by itself.
   */
  readonly cacheMark?: boolean;
}

export interface ProviderChatRequest {
  readonly model: string;
  readonly system: string;
  readonly turns: readonly ProviderChatTurn[];
  readonly maxOutputTokens: number;
  /** The provider's own effort level, or null for a model with none. */
  readonly effort: string | null;
}

export type ProviderValidateOutcome =
  | { readonly kind: "ok"; readonly accountHint: string }
  | { readonly kind: "failed"; readonly category: ProviderCategory };

export interface ProviderAdapter {
  readonly id: ProviderId;
  /** The catalog's recommended row, which a fresh connection starts on. */
  readonly defaultModel: ModelSpec;
  /** Every model of this provider a session may start on, current and legacy, never retired (`catalog.ts`). */
  readonly models: readonly ModelSpec[];
  /** The REAL provider origin, e.g. "https://api.anthropic.com". */
  readonly origin: string;
  /**
   * The provider's request path for a model turn, or the start of it where
   * the model is part of the path (Google's). Requests are built from the
   * wire shape; this names the path the provider double answers on.
   */
  readonly requestPath: string;
  /**
   * The wire shapes this provider accepts, its own first: the first is what
   * the older forward route and the title request speak (`shapes/`).
   */
  readonly shapes: readonly [WireShapeId, ...WireShapeId[]];
  /**
   * The provider's exact input-token counter, which the broker uses to split a
   * prompt (`prompt-counts.ts`); absent for a provider whose counter has not
   * been verified with a person's key.
   */
  readonly countPath?: string;
  /**
   * Agent request headers this provider needs upstream, beyond `content-type`,
   * copied before `applyCredential` so a credential header always wins.
   * Anthropic's `anthropic-beta` gates bodies OpenCode sends for beta features.
   */
  readonly forwardedRequestHeaders: readonly string[];
  applyCredential(headers: Headers, credential: string): void;
  /**
   * The body of one short, tool-less text request in this provider's format,
   * sent to `requestPath`; and the text of its answer, or `null` when the
   * answer holds none. The session's name is asked for this way (`title.ts`).
   */
  textRequest(input: ProviderTextRequest): Record<string, unknown>;
  textOf(body: unknown): string | null;
  /**
   * The body of a streamed, tool-less exchange of several turns (the side
   * chat, `side-answer.ts`); and the text one parsed stream event adds, or
   * `null` for an event that adds none.
   */
  chatRequest(input: ProviderChatRequest): Record<string, unknown>;
  streamTextOf(event: unknown): string | null;
  validate(input: ProviderValidateInput): Promise<ProviderValidateOutcome>;
  classify(status: number, errorCode: string | null): ProviderCategory;
  errorCodeOf(body: unknown): string | null;
}

/** Total over `ProviderId`, which matches `model_connection.provider`'s CHECK, so no fallback arm. */
export const PROVIDER_ADAPTERS: Readonly<Record<ProviderId, ProviderAdapter>> = {
  anthropic: anthropicAdapter,
  openai: openaiAdapter,
  google: googleAdapter,
  xai: xaiAdapter,
  meta: metaAdapter,
};

/**
 * Where an adapter's requests go. Locally, traffic may go to the provider
 * double so no test spends money; a hosted deploy never redirects, since an
 * override there would be a worse hole than the one the broker closes.
 * `envName` is a plain string because `env.ONCUE_ENV` is typed as the literal
 * `"local"` and comparing it inline narrows to `never`.
 */
export function resolveProviderOrigin(
  adapter: ProviderAdapter,
  envName: string,
  override: string | undefined,
): string {
  if (envName !== "local") {
    return adapter.origin;
  }
  // Blank means absent: the live configuration writes an empty value, and an
  // empty origin would make every fetch a relative URL that throws.
  if (override === undefined || override === "") {
    return adapter.origin;
  }
  return override;
}

/** The D1 boundary: `provider` comes back from the row as a plain string. */
export function parseProviderId(value: string): ProviderId | null {
  if ((PROVIDER_IDS as readonly string[]).includes(value)) {
    return value as ProviderId;
  }
  return null;
}

// Shared by both adapters: untrusted-JSON shape checks and the one fetch guard.

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") {
    return false;
  }
  if (value === null) {
    return false;
  }
  return !Array.isArray(value);
}

export function readStringField(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  if (typeof value !== "string") {
    return null;
  }
  return value;
}

/**
 * Record 06's `provider_account_hint`: the key's last four characters, the
 * form provider consoles show, so a user can match the row to their dashboard.
 * Four characters of a high-entropy key reveal nothing usable. Derived locally
 * because neither provider returns an account id from a cheap validation call.
 */
export function credentialHint(credential: string): string {
  const visible = credential.slice(-4);
  return `...${visible}`;
}

/**
 * The one catch for a rejected fetch in either adapter. A transport failure is
 * `temporary_service_failure`, since an adapter may not return `broker_failure`.
 */
export async function fetchOrNull(
  fetchImpl: typeof fetch,
  url: string,
  headers: Headers,
): Promise<Response | null> {
  return fetchImpl(url, { headers }).catch(() => null);
}
