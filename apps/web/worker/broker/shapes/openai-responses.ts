// The Responses API: `POST /v1/responses`, the model in the body. OpenAI,
// xAI and Meta each serve it.

import { OPENAI_RESPONSES_USAGE } from "@oncue/models/usage-reader";
import {
  effortAllowed,
  isObject,
  oneOf,
  PROVIDER_RUN_TOOLS,
  type ShapeEnforcement,
  type WireShape,
  withoutHostedTools,
  withTopLevelEffort,
} from "./shape";

/**
 * Tools the provider runs on its side and charges per call, outside the
 * tokens: OpenAI's, and the search and execution tools xAI and Meta add.
 */
const HOSTED_TOOL =
  /^(web_search|file_search|code_interpreter|image_generation|mcp|x_search|code_execution|collections_search|attachment_search)/;

/**
 * What the shape forwards once the effort is held: the body with the tools the
 * provider runs removed when `strip` (by default `PROVIDER_RUN_TOOLS`), and a
 * refusal for a `tool_choice` that forces a removed one; unchanged when they pass.
 */
export function responsesHostedTools(
  body: Record<string, unknown>,
  changed: boolean,
  strip: boolean = PROVIDER_RUN_TOOLS === "strip",
): ShapeEnforcement {
  if (!strip) {
    return { kind: "forward", body, changed };
  }
  const tools = withoutHostedTools(body, (type) => HOSTED_TOOL.test(type), true);
  const choice = tools.body.tool_choice;
  if (isObject(choice) && typeof choice.type === "string" && HOSTED_TOOL.test(choice.type)) {
    return { kind: "refused", reason: "hosted_tool" };
  }
  return { kind: "forward", body: tools.body, changed: changed || tools.dropped.length > 0 };
}

export const openaiResponsesShape: WireShape = {
  id: "openai-responses",
  modelInRoute: (route) => (route.rest === "" && route.query === "" ? null : false),
  enforce(body, rule): ShapeEnforcement {
    // Fast, ultrafast and flex change the price; the ledger prices the standard rate.
    if (!oneOf(body.service_tier, ["auto", "default"])) {
      return { kind: "refused", reason: "price_tier" };
    }
    // Both continue a conversation the provider holds, which bills every
    // earlier turn again and keeps content outside OnCue.
    if (
      (body.previous_response_id !== undefined && body.previous_response_id !== null) ||
      (body.conversation !== undefined && body.conversation !== null)
    ) {
      return { kind: "refused", reason: "stored_state" };
    }
    // A background response keeps running, and billing, after the sandbox has gone.
    if (body.background === true) {
      return { kind: "refused", reason: "background" };
    }
    // A `configuration_update` input item changes the effort from that point
    // on; some clients also send a top-level `reasoning_effort`.
    const input = body.input;
    const updates = Array.isArray(input)
      ? input.filter((item) => isObject(item) && item.type === "configuration_update")
      : [];
    if (
      !effortAllowed(body, "reasoning_effort", rule) ||
      !updates.every((item) =>
        effortAllowed((item as Record<string, unknown>).reasoning, "effort", rule),
      )
    ) {
      return { kind: "refused", reason: "effort" };
    }
    const effort = withTopLevelEffort(body, "reasoning", "effort", rule);
    if (effort === null) {
      return { kind: "refused", reason: "effort" };
    }
    return responsesHostedTools(effort.body, effort.changed);
  },
  usage: OPENAI_RESPONSES_USAGE,
  upstreamPath: () => "/v1/responses",
};
