// Anthropic's Messages API: `POST /v1/messages`, the model in the body.

import { ANTHROPIC_MESSAGES_USAGE } from "@oncue/models/usage-reader";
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
 * Tools Anthropic runs on its side and charges per call or per hour, outside
 * the tokens. The client tools it defines (bash, the text editor, memory) run
 * in the sandbox and are left alone.
 */
const HOSTED_TOOL = /^(web_search|web_fetch|code_execution)_/;

/**
 * What the shape forwards once the effort is held: the body with the tools the
 * provider runs removed when `strip` (by default `PROVIDER_RUN_TOOLS`), and a
 * refusal for a `tool_choice` that forces a removed one; unchanged when they pass.
 */
export function anthropicHostedTools(
  body: Record<string, unknown>,
  changed: boolean,
  strip: boolean = PROVIDER_RUN_TOOLS === "strip",
): ShapeEnforcement {
  const tools = withoutHostedTools(body, (type) => HOSTED_TOOL.test(type), strip);
  const choice = tools.body.tool_choice;
  if (isObject(choice) && typeof choice.name === "string" && tools.dropped.includes(choice.name)) {
    return { kind: "refused", reason: "hosted_tool" };
  }
  return { kind: "forward", body: tools.body, changed: changed || tools.dropped.length > 0 };
}

export const anthropicMessagesShape: WireShape = {
  id: "anthropic-messages",
  modelInRoute: (route) => (route.rest === "" && route.query === "" ? null : false),
  enforce(body, rule): ShapeEnforcement {
    // Fast mode doubles the price and US-only inference adds a tenth; the
    // ledger prices the standard rate, so neither is allowed.
    if (
      !oneOf(body.speed, ["standard"]) ||
      !oneOf(body.inference_geo, ["global"]) ||
      !oneOf(body.service_tier, ["auto", "standard_only"])
    ) {
      return { kind: "refused", reason: "price_tier" };
    }
    // Remote MCP servers are reached from Anthropic's side, outside the sandbox.
    const mcp = body.mcp_servers;
    if (mcp !== undefined && !(Array.isArray(mcp) && mcp.length === 0)) {
      return { kind: "refused", reason: "hosted_tool" };
    }
    // A system message's own `output_config` changes the effort from that
    // point of the conversation on, so it is held to the run's like the top level.
    const messages = body.messages;
    if (
      Array.isArray(messages) &&
      !messages.every(
        (message) => !isObject(message) || effortAllowed(message.output_config, "effort", rule),
      )
    ) {
      return { kind: "refused", reason: "effort" };
    }
    const effort = withTopLevelEffort(body, "output_config", "effort", rule);
    if (effort === null) {
      return { kind: "refused", reason: "effort" };
    }
    return anthropicHostedTools(effort.body, effort.changed);
  },
  usage: ANTHROPIC_MESSAGES_USAGE,
  upstreamPath: () => "/v1/messages",
};
