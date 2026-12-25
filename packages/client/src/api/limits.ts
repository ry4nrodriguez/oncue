/**
 * The client's copy of the `/api/limits` contract (record 06, "Spending
 * limit"): the workspace's amounts, read by a defensive parser that never
 * throws.
 */

export interface SpendLimits {
  readonly warnCents: number;
  readonly pauseCents: number;
}

export interface WorkspaceLimits {
  readonly spend: SpendLimits;
}

export type LimitsResult =
  | { readonly kind: "read"; readonly limits: WorkspaceLimits }
  | { readonly kind: "invalid" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Pure. Never throws. A body it cannot read is unreachable, never the defaults. */
export function parseLimitsResponse(status: number, body: unknown): LimitsResult {
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  if (status === 400) {
    return { kind: "invalid" };
  }
  if (status !== 200 || !isRecord(body) || !isRecord(body.spend)) {
    return { kind: "unreachable" };
  }
  const { warnCents, pauseCents } = body.spend;
  if (!isCents(warnCents) || !isCents(pauseCents)) {
    return { kind: "unreachable" };
  }
  return { kind: "read", limits: { spend: { warnCents, pauseCents } } };
}

/**
 * Whole dollars typed in Settings, as cents: "2" or "2.50", never negative or
 * past the ceiling. Null for anything else, so the form says so before sending.
 */
export function centsFromDollars(text: string): number | null {
  const trimmed = text.trim().replace(/^\$/, "");
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(trimmed)) {
    return null;
  }
  const cents = Math.round(Number(trimmed) * 100);
  return cents <= 100_000 ? cents : null;
}
