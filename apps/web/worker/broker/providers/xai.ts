// The xAI adapter: Grok on the Responses API. Requests from one conversation
// carry `x-grok-conv-id` so they reach the same server, without which xAI's
// cache rarely hits and every turn is billed at the full input price.

import { responsesProviderAdapter } from "./responses-provider";

export const xaiAdapter = responsesProviderAdapter({
  id: "xai",
  origin: "https://api.x.ai",
  forwardedRequestHeaders: ["x-grok-conv-id"],
});
