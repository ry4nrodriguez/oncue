// The Google adapter: Gemini on the Gemini API's generateContent, with the
// key in `x-goog-api-key`. The model is part of the request path, which the
// wire shape builds.

import { safeJsonParse } from "../../json";
import {
  credentialHint,
  fetchOrNull,
  isPlainObject,
  type ProviderAdapter,
  type ProviderCategory,
  readStringField,
} from "./adapter";
import { recommendedModel, selectableModels } from "./catalog";

/** The least output allowance a short text request is sent with, since thinking spends from it first. */
export const GOOGLE_TEXT_FLOOR_TOKENS = 512;

/**
 * Status first, one signal per `if`. Google answers a key it does not accept
 * with a 400 whose reason is `API_KEY_INVALID`, not a 401; a 429 is
 * `RESOURCE_EXHAUSTED` whether a rate or a quota ran out, so it is read as
 * rate limiting until a live test tells them apart.
 */
function classify(status: number, errorCode: string | null): ProviderCategory {
  if (status === 400) {
    if (errorCode === "API_KEY_INVALID") {
      return "authentication_failed";
    }
    return "request_rejected";
  }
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

/**
 * `{ error: { code, message, status, details: [{ reason }] } }`. A detail's
 * `reason` is the most specific signal, so it is preferred to `status`.
 */
function errorCodeOf(body: unknown): string | null {
  if (!isPlainObject(body)) {
    return null;
  }
  const error = body.error;
  if (!isPlainObject(error)) {
    return null;
  }
  if (Array.isArray(error.details)) {
    for (const detail of error.details) {
      const reason = isPlainObject(detail) ? readStringField(detail, "reason") : null;
      if (reason !== null) {
        return reason;
      }
    }
  }
  return readStringField(error, "status");
}

function googleHeaders(credential: string): Headers {
  const headers = new Headers();
  googleAdapter.applyCredential(headers, credential);
  return headers;
}

export const googleAdapter: ProviderAdapter = {
  id: "google",
  defaultModel: recommendedModel("google"),
  models: selectableModels("google"),
  origin: "https://generativelanguage.googleapis.com",
  requestPath: "/v1beta/models/",
  shapes: ["google-generate-content"],
  forwardedRequestHeaders: [],
  applyCredential(headers, credential) {
    headers.set("x-goog-api-key", credential);
  },
  textRequest(input) {
    return {
      systemInstruction: { parts: [{ text: input.system }] },
      contents: [{ role: "user", parts: [{ text: input.user }] }],
      generationConfig: {
        maxOutputTokens: Math.max(input.maxOutputTokens, GOOGLE_TEXT_FLOOR_TOKENS),
      },
    };
  },
  chatRequest(input) {
    return {
      systemInstruction: { parts: [{ text: input.system }] },
      // Google caches a long shared prefix by itself, so a turn's cache mark asks nothing of it.
      contents: input.turns.map((turn) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.text }],
      })),
      generationConfig: {
        maxOutputTokens: Math.max(input.maxOutputTokens, GOOGLE_TEXT_FLOOR_TOKENS),
        ...(input.effort === null ? {} : { thinkingConfig: { thinkingLevel: input.effort } }),
      },
    };
  },
  streamTextOf(event) {
    // Each streamed event is a whole response holding the new text; thought summaries are not the answer.
    if (!isPlainObject(event) || !Array.isArray(event.candidates)) {
      return null;
    }
    const first = event.candidates[0];
    const content = isPlainObject(first) ? first.content : null;
    if (!isPlainObject(content) || !Array.isArray(content.parts)) {
      return null;
    }
    let text: string | null = null;
    for (const part of content.parts) {
      const piece =
        isPlainObject(part) && part.thought !== true ? readStringField(part, "text") : null;
      if (piece !== null) {
        text = (text ?? "") + piece;
      }
    }
    return text;
  },
  textOf(body) {
    if (!isPlainObject(body) || !Array.isArray(body.candidates)) {
      return null;
    }
    const first = body.candidates[0];
    const content = isPlainObject(first) ? first.content : null;
    if (!isPlainObject(content) || !Array.isArray(content.parts)) {
      return null;
    }
    // A thought summary is a part of its own, marked `thought`; the answer is the first other text.
    for (const part of content.parts) {
      if (isPlainObject(part) && part.thought !== true) {
        const text = readStringField(part, "text");
        if (text !== null) {
          return text;
        }
      }
    }
    return null;
  },
  async validate(input) {
    const response = await fetchOrNull(
      input.fetchImpl,
      `${input.origin}/v1beta/models`,
      googleHeaders(input.credential),
    );
    if (response === null) {
      return { kind: "failed", category: "temporary_service_failure" };
    }
    if (response.ok) {
      return { kind: "ok", accountHint: credentialHint(input.credential) };
    }
    const parsed = safeJsonParse(await response.text());
    const errorCode = parsed.ok ? errorCodeOf(parsed.value) : null;
    return { kind: "failed", category: classify(response.status, errorCode) };
  },
  classify,
  errorCodeOf,
};
