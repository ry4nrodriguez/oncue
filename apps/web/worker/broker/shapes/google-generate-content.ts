// Google's generateContent: `POST /{version}/models/{model}:generateContent`,
// or `:streamGenerateContent?alt=sse`. The model is in the path, and the JSON
// parser on Google's side takes each field in camelCase or snake_case, so
// every check reads both spellings.

import { GOOGLE_GENERATE_CONTENT_USAGE } from "@oncue/models/usage-reader";
import {
  isObject,
  PROVIDER_RUN_TOOLS,
  type RunRule,
  type ShapeEnforcement,
  type WireShape,
} from "./shape";

const ROUTE =
  /^\/(v1|v1beta)\/models\/([A-Za-z0-9._-]{1,128}):(generateContent|streamGenerateContent)$/;

/** The one query the stream needs; a key in the query is refused so the credential is only ever the broker's. */
const STREAM_QUERY = "alt=sse";

function routeParts(rest: string, query: string) {
  const match = ROUTE.exec(rest);
  if (match === null) {
    return null;
  }
  const [, version, model, method] = match as unknown as [string, string, string, string];
  const streaming = method === "streamGenerateContent";
  if (query !== (streaming ? STREAM_QUERY : "")) {
    return null;
  }
  return { version, model, method };
}

/** What a field reads as when both spellings are set to different values: never a value any check accepts. */
const CONFLICT = Symbol("conflict");

/** A field read under either spelling. */
function field(container: Record<string, unknown>, camel: string, snake: string): unknown {
  const a = container[camel];
  const b = container[snake];
  if (a !== undefined && b !== undefined && a !== b) {
    return CONFLICT;
  }
  return a ?? b;
}

/**
 * Google writes thinking levels in capitals in its SDKs and in lower case in
 * its examples, and accepts either; OnCue's level is the lower-case word.
 */
function levelOf(value: unknown): string | null {
  return typeof value === "string" ? value.toLowerCase() : null;
}

/** Tools Google runs on its side; only function declarations run in the sandbox. */
function isLocalTool(tool: unknown): boolean {
  if (!isObject(tool)) {
    return false;
  }
  const keys = Object.keys(tool);
  return (
    keys.length > 0 &&
    keys.every((key) => key === "functionDeclarations" || key === "function_declarations")
  );
}

function withRunEffort(body: Record<string, unknown>, rule: RunRule): ShapeEnforcement {
  const config = field(body, "generationConfig", "generation_config");
  if (config !== undefined && !isObject(config)) {
    return { kind: "refused", reason: "effort" };
  }
  const thinking =
    config === undefined ? undefined : field(config, "thinkingConfig", "thinking_config");
  if (thinking !== undefined && !isObject(thinking)) {
    return { kind: "refused", reason: "effort" };
  }
  // A token budget picks a level of Google's choosing, so only the level is allowed.
  if (
    thinking !== undefined &&
    field(thinking, "thinkingBudget", "thinking_budget") !== undefined
  ) {
    return { kind: "refused", reason: "effort" };
  }
  const named =
    thinking === undefined ? undefined : field(thinking, "thinkingLevel", "thinking_level");
  if (named !== undefined) {
    return levelOf(named) === rule.effort
      ? { kind: "forward", body, changed: false }
      : { kind: "refused", reason: "effort" };
  }
  if (rule.effort === null) {
    return { kind: "forward", body, changed: false };
  }
  // Written under the spelling the body already uses, so no field is sent twice.
  const configKey = body.generation_config !== undefined ? "generation_config" : "generationConfig";
  const thinkingKey =
    config !== undefined && config.thinking_config !== undefined
      ? "thinking_config"
      : "thinkingConfig";
  const levelKey = thinkingKey === "thinking_config" ? "thinking_level" : "thinkingLevel";
  return {
    kind: "forward",
    body: {
      ...body,
      [configKey]: {
        ...(config ?? {}),
        [thinkingKey]: { ...(thinking ?? {}), [levelKey]: rule.effort },
      },
    },
    changed: true,
  };
}

/**
 * Search, maps, code execution, URL context and the rest removed when
 * `strip` (by default `PROVIDER_RUN_TOOLS`), so a harness that lists one by
 * default still works without it; unchanged when they pass.
 */
export function googleHostedTools(
  effort: Extract<ShapeEnforcement, { kind: "forward" }>,
  strip: boolean = PROVIDER_RUN_TOOLS === "strip",
): ShapeEnforcement {
  const tools = effort.body.tools;
  if (!strip || !Array.isArray(tools) || tools.every(isLocalTool)) {
    return effort;
  }
  return {
    kind: "forward",
    body: { ...effort.body, tools: tools.filter(isLocalTool) },
    changed: true,
  };
}

export const googleGenerateContentShape: WireShape = {
  id: "google-generate-content",
  modelInRoute(route) {
    return routeParts(route.rest, route.query)?.model ?? false;
  },
  enforce(body, rule): ShapeEnforcement {
    // Flex and priority change the price; the ledger prices the standard rate.
    const tier = field(body, "serviceTier", "service_tier");
    if (tier !== undefined && levelOf(tier) !== "standard") {
      return { kind: "refused", reason: "price_tier" };
    }
    // An explicit cache is content Google stores and bills by the hour.
    if (field(body, "cachedContent", "cached_content") !== undefined) {
      return { kind: "refused", reason: "stored_state" };
    }
    const effort = withRunEffort(body, rule);
    if (effort.kind === "refused") {
      return effort;
    }
    return googleHostedTools(effort);
  },
  usage: GOOGLE_GENERATE_CONTENT_USAGE,
  upstreamPath(modelId, route) {
    const parts = routeParts(route.rest, route.query);
    if (parts === null) {
      return `/v1beta/models/${modelId}:generateContent`;
    }
    const query = parts.method === "streamGenerateContent" ? `?${STREAM_QUERY}` : "";
    return `/${parts.version}/models/${modelId}:${parts.method}${query}`;
  },
};
