/**
 * The workspace's usage (record 03, "Usage"), read from the route the web
 * reads. A Worker from before the route answers 404, which reads as
 * unreachable, so an older Worker leaves the page saying it could not read.
 */
import {
  parseReadUsageResponse,
  type ReadUsageResult,
  type UsageGroup,
  type UsageRange,
  usagePath,
} from "@oncue/client";
import { STANDARD, viaParser } from "./read";
import type { Api } from "./request";

export async function readUsage(
  api: Api,
  range: UsageRange,
  group: UsageGroup,
): Promise<ReadUsageResult> {
  return viaParser(await api.request(usagePath(range, group)), parseReadUsageResponse, STANDARD);
}
