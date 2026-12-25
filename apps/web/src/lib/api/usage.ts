/**
 * The browser's `fetch` calls for the usage routes (record 03, "Usage"). Each
 * answer is read by the parser in `@oncue/client`.
 */

import {
  parseReadUsageResponse,
  type ReadUsageResult,
  type UsageGroup,
  type UsageRange,
  usagePath,
} from "@oncue/client";

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

export async function readUsage(range: UsageRange, group: UsageGroup): Promise<ReadUsageResult> {
  try {
    const response = await fetch(usagePath(range, group));
    return parseReadUsageResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}
