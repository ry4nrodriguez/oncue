/**
 * The browser's `fetch` calls for `/api/limits` (record 06, "Spending
 * limit"). Each answer is read by the parser in `@oncue/client`.
 */

import { type LimitsResult, parseLimitsResponse, type SpendLimits } from "@oncue/client";

async function limitsFrom(request: Promise<Response>): Promise<LimitsResult> {
  try {
    const response = await request;
    const body = await response.json().catch(() => null);
    return parseLimitsResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

export function readLimits(): Promise<LimitsResult> {
  return limitsFrom(fetch("/api/limits"));
}

export function setSpendLimits(spend: SpendLimits): Promise<LimitsResult> {
  return limitsFrom(
    fetch("/api/limits/spend", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spend),
    }),
  );
}
