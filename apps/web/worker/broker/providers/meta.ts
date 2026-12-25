// The Meta adapter: the Muse models on Meta's Model API, through its Responses
// endpoint.

import { responsesProviderAdapter } from "./responses-provider";

export const metaAdapter = responsesProviderAdapter({
  id: "meta",
  origin: "https://api.meta.ai",
  forwardedRequestHeaders: [],
});
