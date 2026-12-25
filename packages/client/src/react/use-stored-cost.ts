/**
 * The session's stored cost (`GET /api/sessions/:id/cost`), read again each
 * time the ledger's call count moves, which `usage.updated` says. The app
 * supplies the request, so the web app and the phone each use their own.
 */
import type { SessionUsageView } from "@oncue/protocol";
import { useEffect, useState } from "react";
import type { SessionCostResult, StoredCost } from "../api/session-cost";

export type FetchSessionCost = (sessionId: string) => Promise<SessionCostResult>;

/** How many calls a ledger states: what moving means. */
function callsOf(usage: SessionUsageView | null): number | null {
  return usage === null ? null : usage.models.reduce((sum, model) => sum + model.calls, 0);
}

/**
 * The latest stored cost, or null before a session's first call, while the
 * first read is in flight, and when the Worker has no such route. A failed
 * read keeps the last good one, which the meter shows only while its `since`
 * matches the ledger.
 */
export function useStoredCost(
  fetchCost: FetchSessionCost,
  sessionId: string,
  usage: SessionUsageView | null,
): StoredCost | null {
  const [cost, setCost] = useState<StoredCost | null>(null);
  const calls = callsOf(usage);
  const since = usage?.since ?? null;
  useEffect(() => {
    if (calls === null || since === null) {
      return;
    }
    let current = true;
    void fetchCost(sessionId).then((result) => {
      if (current && result.kind === "cost") {
        setCost(result.cost);
      }
    });
    return () => {
      current = false;
    };
  }, [fetchCost, sessionId, calls, since]);
  return cost;
}
