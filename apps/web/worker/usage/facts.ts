// The usage facts a session object queues in its outbox (record 03, "Usage"):
// a run's per-model totals, and a sandbox generation's span. Counts, ids, and
// times only; never content.

/** A run's usage, per model, as absolute totals for the run so far. */
export const RUN_USAGE_FACT = "usage.run";

/** One sandbox generation, from its start to its stop. */
export const SANDBOX_SPAN_FACT = "usage.sandbox_span";

export const USAGE_FACT_SCHEMA_VERSION = 1;

/**
 * Why a sandbox stopped, as the usage view names it: a stop's own cause, or
 * the attachment's end. `stopped` is a stop with no recorded cause.
 */
export const SPAN_REASONS = [
  "idle",
  "lifetime_ceiling",
  "user_requested",
  "failed",
  "replaced",
  "stopped",
] as const;
export type SpanReason = (typeof SPAN_REASONS)[number];

/** Every token kind the ledger keeps, none overlapping another (`broker/usage-ledger.ts`). */
export interface UsageCounts {
  readonly calls: number;
  readonly interruptedCalls: number;
  readonly longContextCalls: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export const COUNT_KEYS = [
  "calls",
  "interruptedCalls",
  "longContextCalls",
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "cacheWrite1hTokens",
  "outputTokens",
  "reasoningTokens",
] as const satisfies readonly (keyof UsageCounts)[];

export interface ModelCounts extends UsageCounts {
  readonly provider: string;
  readonly modelId: string;
}

export interface RunUsageFact {
  readonly runId: string;
  /** The harness the run was queued with; null where its record named none, which reads as the session's. */
  readonly runtimeId: string | null;
  readonly modelConnectionId: string | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly models: readonly ModelCounts[];
}

export interface SandboxSpanFact {
  readonly generation: number;
  readonly provider: string | null;
  readonly startedAt: string;
  readonly stoppedAt: string;
  readonly reason: SpanReason;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function isInstant(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModel(value: unknown): ModelCounts | null {
  if (!isRecord(value) || !isText(value.provider) || !isText(value.modelId)) {
    return null;
  }
  if (!COUNT_KEYS.every((key) => isCount(value[key]))) {
    return null;
  }
  return value as unknown as ModelCounts;
}

/**
 * A stored run fact, or null. The object wrote it, but it crosses into D1 from
 * storage that an older or newer release may have written, so it is checked.
 */
export function parseRunUsageFact(payloadJson: string): RunUsageFact | null {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !isText(value.runId) ||
    !(value.runtimeId === null || isText(value.runtimeId)) ||
    !(value.modelConnectionId === null || isText(value.modelConnectionId)) ||
    !isInstant(value.startedAt) ||
    !isInstant(value.endedAt) ||
    !Array.isArray(value.models)
  ) {
    return null;
  }
  const models: ModelCounts[] = [];
  for (const entry of value.models) {
    const model = parseModel(entry);
    if (model === null) {
      return null;
    }
    models.push(model);
  }
  return {
    runId: value.runId,
    runtimeId: value.runtimeId,
    modelConnectionId: value.modelConnectionId,
    startedAt: value.startedAt,
    endedAt: value.endedAt,
    models,
  };
}

export function parseSandboxSpanFact(payloadJson: string): SandboxSpanFact | null {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.generation) ||
    !(value.provider === null || isText(value.provider)) ||
    !isInstant(value.startedAt) ||
    !isInstant(value.stoppedAt) ||
    !(SPAN_REASONS as readonly unknown[]).includes(value.reason)
  ) {
    return null;
  }
  return {
    generation: value.generation as number,
    provider: value.provider,
    startedAt: value.startedAt,
    stoppedAt: value.stoppedAt,
    reason: value.reason as SpanReason,
  };
}

/** The UTC calendar day of an instant, which the day tables are keyed by. */
export function utcDay(instant: string): string {
  return new Date(Date.parse(instant)).toISOString().slice(0, 10);
}

/** Whole seconds between two instants, never negative. */
export function spanSeconds(startedAt: string, stoppedAt: string): number {
  return Math.max(0, Math.round((Date.parse(stoppedAt) - Date.parse(startedAt)) / 1000));
}
