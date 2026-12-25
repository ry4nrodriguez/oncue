// @vitest-environment jsdom
/**
 * The stored-cost hook reads the route again only when the ledger moves, and
 * keeps the last good reading through a failed one.
 */
import type { SessionUsageView } from "@oncue/protocol";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionCostResult, StoredCost } from "../../src";
import { useStoredCost } from "../../src/react";

afterEach(cleanup);

function ledger(calls: number, since = "2026-12-03T10:00:00.000Z"): SessionUsageView {
  return {
    since,
    models: [{ provider: "anthropic", modelId: "claude-sonnet-5", calls }],
  } as unknown as SessionUsageView;
}

function stored(usd: number, since = "2026-12-03T10:00:00.000Z"): StoredCost {
  return { since, usd, estimatedCalls: 0, estimatedLongContextCalls: 0, unpricedCalls: 0 };
}

/** A fetch whose answers the test hands out, one per read. */
function routeDouble() {
  const reads: Array<(result: SessionCostResult) => void> = [];
  const fetchCost = (sessionId: string) => {
    expect(sessionId).toBe("sess_1");
    return new Promise<SessionCostResult>((resolve) => reads.push(resolve));
  };
  const answer = async (result: SessionCostResult) => {
    await act(async () => {
      reads.shift()?.(result);
    });
  };
  return { fetchCost, reads, answer };
}

describe("useStoredCost", () => {
  it("reads nothing before the session's first call", () => {
    const route = routeDouble();
    const { result } = renderHook(() => useStoredCost(route.fetchCost, "sess_1", null));
    expect(result.current).toBeNull();
    expect(route.reads).toHaveLength(0);
  });

  it("reads once per change of the call count or the ledger's start, and not on a render that changes neither", async () => {
    const route = routeDouble();
    const { result, rerender } = renderHook(
      ({ usage }) => useStoredCost(route.fetchCost, "sess_1", usage),
      { initialProps: { usage: ledger(1) } },
    );
    expect(route.reads).toHaveLength(1);
    await route.answer({ kind: "cost", cost: stored(0.5) });
    expect(result.current).toEqual(stored(0.5));

    rerender({ usage: ledger(1) });
    expect(route.reads).toHaveLength(0);

    rerender({ usage: ledger(2) });
    expect(route.reads).toHaveLength(1);
    await route.answer({ kind: "cost", cost: stored(0.75) });
    expect(result.current).toEqual(stored(0.75));

    rerender({ usage: ledger(2, "2026-12-04T00:00:00.000Z") });
    expect(route.reads).toHaveLength(1);
  });

  it("keeps the last good reading through a denied or failed read", async () => {
    const route = routeDouble();
    const { result, rerender } = renderHook(
      ({ usage }) => useStoredCost(route.fetchCost, "sess_1", usage),
      { initialProps: { usage: ledger(1) } },
    );
    await route.answer({ kind: "cost", cost: stored(0.5) });
    rerender({ usage: ledger(2) });
    await route.answer({ kind: "unreachable" });
    rerender({ usage: ledger(3) });
    await route.answer({ kind: "denied" });
    expect(result.current).toEqual(stored(0.5));
  });

  it("drops an answer that arrives after the ledger has moved on", async () => {
    const route = routeDouble();
    const { result, rerender } = renderHook(
      ({ usage }) => useStoredCost(route.fetchCost, "sess_1", usage),
      { initialProps: { usage: ledger(1) } },
    );
    rerender({ usage: ledger(2) });
    // The first read's answer comes after the second read began.
    await route.answer({ kind: "cost", cost: stored(0.1) });
    expect(result.current).toBeNull();
    await route.answer({ kind: "cost", cost: stored(0.2) });
    expect(result.current).toEqual(stored(0.2));
  });
});
