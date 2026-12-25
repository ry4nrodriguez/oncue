/**
 * The client's copy of the usage routes' contract (record 03, "Usage"):
 * `GET /api/usage`, a workspace's usage over a range of days, and
 * `GET /api/sessions/:id/usage`, one session's cost so far. Defensive
 * parsers returning discriminated unions; the app makes each call with its
 * own `fetch`. A field a newer Worker adds is ignored, and one an older
 * Worker lacks reads as unknown rather than failing the whole answer.
 */

export const USAGE_GROUPS = ["day", "model", "harness", "session"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

export interface UsageFigures {
  /** Runs, where a run counts once: by model and by session; otherwise `null`. */
  readonly runs: number | null;
  readonly calls: number;
  readonly interruptedCalls: number;
  readonly longContextCalls: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  /** At list prices; `null` when nothing in it had a price. */
  readonly estimatedUsd: number | null;
  readonly unpriced: boolean;
  readonly costLow: boolean;
  readonly longContext: boolean;
  /** `null` where sandbox time cannot be told apart: by model and by harness. */
  readonly sandboxSeconds: number | null;
  readonly sandboxSpans: number | null;
}

export interface UsageRow extends UsageFigures {
  readonly key: string;
  readonly provider: string | null;
  readonly modelId: string | null;
  readonly modelName: string | null;
  readonly runtimeId: string | null;
  readonly sessionId: string | null;
  readonly title: string | null;
  readonly sessionState: "active" | "archived" | null;
}

export interface UsageReport {
  readonly from: string;
  readonly to: string;
  readonly group: UsageGroup;
  /** When the list prices were read, or `null` if the Worker did not say. */
  readonly pricesAsOf: string | null;
  /** The first day any usage was recorded for the workspace, or `null` for none yet. */
  readonly recordedSince: string | null;
  readonly totals: UsageFigures;
  readonly rows: readonly UsageRow[];
  readonly truncated: boolean;
}

export type ReadUsageResult =
  | { readonly kind: "read"; readonly report: UsageReport }
  | { readonly kind: "invalid"; readonly error: string | null }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export interface SessionCost {
  /** When the session's ledger began; calls before it are not counted. */
  readonly since: string | null;
  readonly calls: number;
  readonly estimatedUsd: number | null;
  readonly unpriced: boolean;
  readonly costLow: boolean;
  readonly longContext: boolean;
  readonly pricesAsOf: string | null;
}

export type ReadSessionCostResult =
  | { readonly kind: "read"; readonly cost: SessionCost }
  | { readonly kind: "not_found" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export interface UsageRange {
  readonly from: string;
  readonly to: string;
}

/** The query string for a range and grouping, in the order the Worker reads them. */
export function usagePath(range: UsageRange, group: UsageGroup): string {
  const query = [`from=${encodeURIComponent(range.from)}`, `to=${encodeURIComponent(range.to)}`];
  return `/api/usage?${query.join("&")}&group=${group}`;
}

export function sessionUsagePath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/usage`;
}

/** The last `days` UTC days, today included. */
export function lastDays(days: number, now: Date): UsageRange {
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isGroup(value: unknown): value is UsageGroup {
  return (USAGE_GROUPS as readonly unknown[]).includes(value);
}

function parseFigures(raw: Record<string, unknown>): UsageFigures {
  return {
    runs: countOrNull(raw.runs),
    calls: count(raw.calls),
    interruptedCalls: count(raw.interruptedCalls),
    longContextCalls: count(raw.longContextCalls),
    inputTokens: count(raw.inputTokens),
    cachedInputTokens: count(raw.cachedInputTokens),
    cacheWriteTokens: count(raw.cacheWriteTokens),
    cacheWrite1hTokens: count(raw.cacheWrite1hTokens),
    outputTokens: count(raw.outputTokens),
    reasoningTokens: count(raw.reasoningTokens),
    estimatedUsd: countOrNull(raw.estimatedUsd),
    unpriced: raw.unpriced === true,
    costLow: raw.costLow === true,
    longContext: raw.longContext === true,
    sandboxSeconds: countOrNull(raw.sandboxSeconds),
    sandboxSpans: countOrNull(raw.sandboxSpans),
  };
}

function parseRow(raw: unknown): UsageRow | null {
  if (!isRecord(raw) || typeof raw.key !== "string") {
    return null;
  }
  return {
    key: raw.key,
    provider: textOrNull(raw.provider),
    modelId: textOrNull(raw.modelId),
    modelName: textOrNull(raw.modelName),
    runtimeId: textOrNull(raw.runtimeId),
    sessionId: textOrNull(raw.sessionId),
    title: textOrNull(raw.title),
    sessionState:
      raw.sessionState === "active" || raw.sessionState === "archived" ? raw.sessionState : null,
    ...parseFigures(raw),
  };
}

function pricesAsOfOf(raw: unknown): string | null {
  return isRecord(raw) ? textOrNull(raw.prices) : null;
}

/** A report that does not have its range, grouping, and totals is no report. */
export function parseUsageReport(raw: unknown): UsageReport | null {
  if (
    !isRecord(raw) ||
    typeof raw.from !== "string" ||
    typeof raw.to !== "string" ||
    !isGroup(raw.group) ||
    !isRecord(raw.totals) ||
    !Array.isArray(raw.rows)
  ) {
    return null;
  }
  const rows: UsageRow[] = [];
  for (const entry of raw.rows) {
    const row = parseRow(entry);
    if (row !== null) {
      rows.push(row);
    }
  }
  return {
    from: raw.from,
    to: raw.to,
    group: raw.group,
    pricesAsOf: pricesAsOfOf(raw.pricesReadOn),
    recordedSince: textOrNull(raw.recordedSince),
    totals: parseFigures(raw.totals),
    rows,
    truncated: raw.truncated === true,
  };
}

export function parseReadUsageResponse(status: number, body: unknown): ReadUsageResult {
  if (status === 200) {
    const report = parseUsageReport(body);
    return report === null ? { kind: "unreachable" } : { kind: "read", report };
  }
  if (status === 400) {
    return { kind: "invalid", error: isRecord(body) ? textOrNull(body.error) : null };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  return { kind: "unreachable" };
}

export function parseReadSessionCostResponse(status: number, body: unknown): ReadSessionCostResult {
  if (status === 200 && isRecord(body) && body.kind === "cost") {
    return {
      kind: "read",
      cost: {
        since: textOrNull(body.since),
        calls: count(body.calls),
        estimatedUsd: countOrNull(body.estimatedUsd),
        unpriced: body.unpriced === true,
        costLow: body.costLow === true,
        longContext: body.longContext === true,
        pricesAsOf: pricesAsOfOf(body.pricesReadOn),
      },
    };
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  return { kind: "unreachable" };
}
