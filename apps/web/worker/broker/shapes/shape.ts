// The wire shapes the broker speaks (record 06). A shape is one provider API's
// request and answer format; a provider names the shapes it accepts. The shape
// decides what a request may ask for, so a rule about effort, price tiers or
// stored state is written once per format, whichever provider serves it.

import type { UsageRules } from "@oncue/models/usage-reader";
import type { EffortLevel } from "@oncue/protocol";

export const WIRE_SHAPE_IDS = [
  "anthropic-messages",
  "openai-responses",
  "google-generate-content",
] as const;
export type WireShapeId = (typeof WIRE_SHAPE_IDS)[number];

/** What follows the shape in the route: the rest of the path and the query string, each possibly empty. */
export interface ShapeRoute {
  readonly rest: string;
  readonly query: string;
}

/** What the run's token allows, which every request is held to. */
export interface RunRule {
  readonly effort: EffortLevel | null;
}

/**
 * Why a request was refused, named so the agent's error says which rule it
 * broke. `effort` is answered like a wrong model, as before; the rest are
 * requests OnCue does not price or does not allow.
 */
export type ShapeRefusal = "effort" | "price_tier" | "hosted_tool" | "stored_state" | "background";

export type ShapeEnforcement =
  | {
      readonly kind: "forward";
      readonly body: Record<string, unknown>;
      /** False when the body is exactly what was sent, so its bytes go on unchanged. */
      readonly changed: boolean;
    }
  | { readonly kind: "refused"; readonly reason: ShapeRefusal };

export interface WireShape {
  readonly id: WireShapeId;
  /**
   * The model the route names, or null when the model is in the body; `false`
   * when the route is not one this shape serves.
   */
  modelInRoute(route: ShapeRoute): string | null | false;
  /** Writes the run's effort, refuses another one anywhere in the body, and refuses priced extras. */
  enforce(body: Record<string, unknown>, rule: RunRule): ShapeEnforcement;
  /** Where the provider's answer states its counts. */
  readonly usage: UsageRules;
  /** The provider's own path and query for this request. */
  upstreamPath(modelId: string, route: ShapeRoute): string;
}

export function parseWireShapeId(value: string): WireShapeId | null {
  return (WIRE_SHAPE_IDS as readonly string[]).includes(value) ? (value as WireShapeId) : null;
}

// Helpers the shapes share.

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The effort a container names, held to the run's: absent passes, the run's
 * own passes, anything else (including any effort when the run has none) is
 * refused.
 */
export function effortAllowed(container: unknown, key: string, rule: RunRule): boolean {
  if (!isObject(container) || container[key] === undefined) {
    return true;
  }
  return container[key] === rule.effort;
}

/**
 * The body with the run's effort written into `container.key` when the body
 * names none there; `null` when the body names another.
 */
export function withTopLevelEffort(
  body: Record<string, unknown>,
  containerKey: string,
  key: string,
  rule: RunRule,
): { readonly body: Record<string, unknown>; readonly changed: boolean } | null {
  const container = body[containerKey];
  if (!effortAllowed(container, key, rule)) {
    return null;
  }
  const named = isObject(container) ? container[key] : undefined;
  if (named !== undefined || rule.effort === null) {
    return { body, changed: false };
  }
  return {
    body: {
      ...body,
      [containerKey]: { ...(isObject(container) ? container : {}), [key]: rule.effort },
    },
    changed: true,
  };
}

/** A string field is absent or one of `allowed`. */
export function oneOf(value: unknown, allowed: readonly string[]): boolean {
  return value === undefined || (typeof value === "string" && allowed.includes(value));
}

/**
 * Whether the broker removes the tools a provider runs on its side (web
 * search, code execution, and the like). `pass` forwards them as before the
 * wire shapes, because Codex's and Claude Code's web search use them today;
 * `strip` removes them, so nothing is billed outside the tokens the ledger
 * counts. The lead's default until it is decided.
 */
export const PROVIDER_RUN_TOOLS: "pass" | "strip" = "pass";

/**
 * Drops each tool whose `type` the provider runs and charges for itself, and
 * says which names it dropped, so a `tool_choice` that forces one is refused.
 * Removing them keeps a harness that lists one by default working: the model
 * simply has no such tool. With `strip` false it drops nothing.
 */
export function withoutHostedTools(
  body: Record<string, unknown>,
  hosted: (type: string) => boolean,
  strip: boolean,
): { readonly body: Record<string, unknown>; readonly dropped: readonly string[] } {
  const tools = body.tools;
  if (!strip || !Array.isArray(tools)) {
    return { body, dropped: [] };
  }
  const dropped: string[] = [];
  const kept = tools.filter((tool) => {
    if (isObject(tool) && typeof tool.type === "string" && hosted(tool.type)) {
      dropped.push(typeof tool.name === "string" ? tool.name : tool.type);
      return false;
    }
    return true;
  });
  return dropped.length === 0 ? { body, dropped } : { body: { ...body, tools: kept }, dropped };
}
