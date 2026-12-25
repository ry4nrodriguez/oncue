/**
 * `GET /api/sessions/:id/cost` (record 06, "Cost"): what the session's model
 * calls cost as the broker priced each one when it ended. The meter shows it
 * in place of its own estimate; an older Worker without the route leaves the
 * estimate standing.
 */

/** The session's stored cost, as the meter reads it. */
export interface StoredCost {
  /** When the ledger began; the cost belongs to the `usage.updated` with the same `since`. */
  readonly since: string;
  /** USD, every priced call and every estimate; `null` when nothing in it has a price. */
  readonly usd: number | null;
  /** Calls recorded before costs were stored, priced together as an estimate. */
  readonly estimatedCalls: number;
  /** Of those, calls that read past their model's line, which the estimate prices low. */
  readonly estimatedLongContextCalls: number;
  /** Calls with no listed price, which the cost leaves out. */
  readonly unpricedCalls: number;
}

export type SessionCostResult =
  | { readonly kind: "cost"; readonly cost: StoredCost | null }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** One model's row, or null when it is malformed. */
function parseModel(raw: unknown): {
  readonly priced: boolean;
  readonly estimate: { calls: number; longContextCalls: number; priced: boolean } | null;
  readonly unpricedCalls: number;
} | null {
  if (
    !isRecord(raw) ||
    !isCount(raw.costNanoUsd) ||
    !isCount(raw.pricedCalls) ||
    !isCount(raw.unpricedCalls)
  ) {
    return null;
  }
  const estimate = raw.estimate;
  if (estimate === null) {
    return { priced: raw.pricedCalls > 0, estimate: null, unpricedCalls: raw.unpricedCalls };
  }
  if (
    !isRecord(estimate) ||
    !isCount(estimate.calls) ||
    !isCount(estimate.longContextCalls) ||
    !(estimate.nanoUsd === null || isCount(estimate.nanoUsd))
  ) {
    return null;
  }
  return {
    priced: raw.pricedCalls > 0,
    estimate: {
      calls: estimate.calls,
      longContextCalls: estimate.longContextCalls,
      priced: estimate.nanoUsd !== null,
    },
    unpricedCalls: raw.unpricedCalls,
  };
}

/** The route's answer; a body that does not parse reads as unreachable, so the estimate stands. */
export function parseSessionCostResponse(status: number, body: unknown): SessionCostResult {
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  if (status !== 200 || !isRecord(body) || !("cost" in body)) {
    return { kind: "unreachable" };
  }
  const cost = body.cost;
  if (cost === null) {
    return { kind: "cost", cost: null };
  }
  if (
    !isRecord(cost) ||
    typeof cost.since !== "string" ||
    !isCount(cost.totalNanoUsd) ||
    !Array.isArray(cost.models)
  ) {
    return { kind: "unreachable" };
  }
  const models = cost.models.map(parseModel);
  if (models.some((model) => model === null)) {
    return { kind: "unreachable" };
  }
  const rows = models as NonNullable<(typeof models)[number]>[];
  const anyPrice = rows.some((row) => row.priced || row.estimate?.priced === true);
  return {
    kind: "cost",
    cost: {
      since: cost.since,
      usd: anyPrice ? cost.totalNanoUsd / 1e9 : null,
      estimatedCalls: rows.reduce((sum, row) => sum + (row.estimate?.calls ?? 0), 0),
      estimatedLongContextCalls: rows.reduce(
        (sum, row) => sum + (row.estimate?.longContextCalls ?? 0),
        0,
      ),
      unpricedCalls: rows.reduce(
        // An estimate with no price leaves its calls out, as an unpriced call does.
        (sum, row) =>
          sum +
          row.unpricedCalls +
          (row.estimate !== null && !row.estimate.priced ? row.estimate.calls : 0),
        0,
      ),
    },
  };
}

/** The route for a session, its id one encoded path segment. */
export function sessionCostPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/cost`;
}
