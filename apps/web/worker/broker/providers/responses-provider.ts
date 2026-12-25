// What xAI's and Meta's adapters share: both serve the Responses API with a
// bearer key, list models at `/v1/models`, and wrap errors the way OpenAI does.

import { safeJsonParse } from "../../json";
import {
  credentialHint,
  fetchOrNull,
  isPlainObject,
  type ProviderAdapter,
  type ProviderCategory,
  type ProviderId,
  readStringField,
} from "./adapter";
import { recommendedModel, selectableModels } from "./catalog";

/** The least output allowance a short text request is sent with, since reasoning spends from it first. */
export const RESPONSES_TEXT_FLOOR_TOKENS = 512;

/**
 * Status first, one signal per `if`. Neither provider documents a quota code
 * apart from rate limiting, so a 429 is rate limiting until a live test shows
 * otherwise.
 */
export function classifyResponsesError(
  status: number,
  _errorCode: string | null,
): ProviderCategory {
  if (status === 401) {
    return "authentication_failed";
  }
  if (status === 403) {
    return "authentication_failed";
  }
  if (status === 404) {
    return "model_unavailable";
  }
  if (status === 429) {
    return "rate_limited";
  }
  if (status >= 500) {
    return "temporary_service_failure";
  }
  return "request_rejected";
}

/** `{ error: { code, type } }`, or a bare `{ code }`; the first string found. */
export function responsesErrorCodeOf(body: unknown): string | null {
  if (!isPlainObject(body)) {
    return null;
  }
  const error = body.error;
  if (isPlainObject(error)) {
    return readStringField(error, "code") ?? readStringField(error, "type");
  }
  return readStringField(body, "code");
}

/** The answer's first `output_text`, after any reasoning items. */
function textOf(body: unknown): string | null {
  if (!isPlainObject(body) || !Array.isArray(body.output)) {
    return null;
  }
  for (const item of body.output) {
    if (!isPlainObject(item) || item.type !== "message" || !Array.isArray(item.content)) {
      continue;
    }
    for (const part of item.content) {
      if (isPlainObject(part) && part.type === "output_text") {
        return readStringField(part, "text");
      }
    }
  }
  return null;
}

export function responsesProviderAdapter(options: {
  readonly id: ProviderId;
  readonly origin: string;
  readonly forwardedRequestHeaders: readonly string[];
}): ProviderAdapter {
  const adapter: ProviderAdapter = {
    id: options.id,
    defaultModel: recommendedModel(options.id),
    models: selectableModels(options.id),
    origin: options.origin,
    requestPath: "/v1/responses",
    shapes: ["openai-responses"],
    forwardedRequestHeaders: options.forwardedRequestHeaders,
    applyCredential(headers, credential) {
      headers.set("authorization", `Bearer ${credential}`);
    },
    textRequest(input) {
      return {
        model: input.model,
        instructions: input.system,
        input: input.user,
        max_output_tokens: Math.max(input.maxOutputTokens, RESPONSES_TEXT_FLOOR_TOKENS),
        // Nothing about a naming call is worth keeping on the provider's side.
        store: false,
      };
    },
    chatRequest(input) {
      return {
        model: input.model,
        instructions: input.system,
        input: input.turns.map((turn) => ({ role: turn.role, content: turn.text })),
        max_output_tokens: Math.max(input.maxOutputTokens, RESPONSES_TEXT_FLOOR_TOKENS),
        stream: true,
        // A side chat is the person's own question; nothing of it is kept on the provider's side.
        store: false,
        ...(input.effort === null ? {} : { reasoning: { effort: input.effort } }),
      };
    },
    streamTextOf(event) {
      if (!isPlainObject(event) || event.type !== "response.output_text.delta") {
        return null;
      }
      return readStringField(event, "delta");
    },
    textOf,
    async validate(input) {
      const headers = new Headers();
      adapter.applyCredential(headers, input.credential);
      const response = await fetchOrNull(input.fetchImpl, `${input.origin}/v1/models`, headers);
      if (response === null) {
        return { kind: "failed", category: "temporary_service_failure" };
      }
      if (response.ok) {
        return { kind: "ok", accountHint: credentialHint(input.credential) };
      }
      const parsed = safeJsonParse(await response.text());
      const errorCode = parsed.ok ? responsesErrorCodeOf(parsed.value) : null;
      return { kind: "failed", category: classifyResponsesError(response.status, errorCode) };
    },
    classify: classifyResponsesError,
    errorCodeOf: responsesErrorCodeOf,
  };
  return adapter;
}
