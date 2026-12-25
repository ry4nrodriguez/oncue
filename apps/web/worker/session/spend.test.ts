import { describe, expect, it } from "vitest";
import { findModel } from "../broker/providers/catalog";
import {
  DEFAULT_SPEND_LIMITS,
  decideSpend,
  dollars,
  INITIAL_SPEND_STATE,
  isValidSpendLimits,
  type LedgerModel,
  limitCents,
  MAX_SPEND_LIMIT_CENTS,
  pauseDetail,
  raisedMessage,
  raiseSpend,
  SPEND_RAISE_CENTS,
  spentFromLedger,
} from "./spend";

function model(
  overrides: Partial<Omit<LedgerModel, "tokens">> & {
    tokens?: Partial<LedgerModel["tokens"]>;
  } = {},
) {
  return {
    provider: "anthropic",
    modelId: "claude-sonnet-5",
    cacheWrite1hTokens: 0,
    ...overrides,
    tokens: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      ...overrides.tokens,
    },
  } as LedgerModel;
}

const running = { id: "run_1", state: "running" };

describe("what a session has spent", () => {
  it("prices each kind of token at the catalog's list price, rounding up to a cent", () => {
    // Sonnet 5: $2 in, $10 out, $0.20 cache read, $2.50 cache write per million.
    expect(spentFromLedger([model({ tokens: { inputTokens: 1_000_000 } })])).toEqual({
      cents: 200,
      unpriced: 0,
    });
    expect(
      spentFromLedger([
        model({
          tokens: {
            inputTokens: 100_000,
            outputTokens: 50_000,
            reasoningTokens: 50_000,
            cachedInputTokens: 1_000_000,
            cacheWriteTokens: 200_000,
          },
        }),
      ]).cents,
    ).toBe(20 + 100 + 20 + 50);
    // A tenth of a cent is a whole cent: the limit is never reached late by rounding.
    expect(spentFromLedger([model({ tokens: { inputTokens: 500 } })]).cents).toBe(1);
    expect(spentFromLedger([]).cents).toBe(0);
  });

  it("charges a one-hour cache write at its own price, or the short write's where none is listed", () => {
    // Sonnet 5 lists $4 for it; no OpenAI model lists one.
    expect(spentFromLedger([model({ cacheWrite1hTokens: 1_000_000 })]).cents).toBe(400);
    const luna = findModel("openai", "gpt-6-luna")?.price;
    expect(luna?.cacheWrite1hPerMTok).toBeUndefined();
    expect(
      spentFromLedger([
        model({ provider: "openai", modelId: "gpt-6-luna", cacheWrite1hTokens: 1_000_000 }),
      ]).cents,
    ).toBe(Math.ceil((luna?.cacheWritePerMTok ?? 0) * 100));
  });

  it("leaves out a model the catalog has no price for, and says how many", () => {
    expect(
      spentFromLedger([
        model({ modelId: "unheard-of", tokens: { inputTokens: 1_000_000 } }),
        model({ tokens: { inputTokens: 1_000_000 } }),
      ]),
    ).toEqual({ cents: 200, unpriced: 1 });
  });
});

describe("what a report calls for", () => {
  it("starts at the defaults: warn at $1, pause at $2", () => {
    expect(DEFAULT_SPEND_LIMITS).toEqual({ warnCents: 100, pauseCents: 200 });
    expect(limitCents(INITIAL_SPEND_STATE)).toBe(200);
  });

  it("warns once past the warning, and not again", () => {
    expect(decideSpend(INITIAL_SPEND_STATE, 99, running)).toEqual({ kind: "none" });
    expect(decideSpend(INITIAL_SPEND_STATE, 100, running)).toEqual({ kind: "warn" });
    expect(decideSpend(INITIAL_SPEND_STATE, 150, null)).toEqual({ kind: "warn" });
    expect(decideSpend({ ...INITIAL_SPEND_STATE, warned: true }, 150, running)).toEqual({
      kind: "none",
    });
  });

  it("pauses only a running run at the limit, raised by what the person allowed", () => {
    expect(decideSpend(INITIAL_SPEND_STATE, 200, running)).toEqual({
      kind: "pause",
      runId: "run_1",
    });
    for (const state of ["waiting_for_approval", "paused", "completed"]) {
      expect(
        decideSpend({ ...INITIAL_SPEND_STATE, warned: true }, 500, { id: "run_1", state }),
      ).toEqual({ kind: "none" });
    }
    // Past the limit with no run working: nothing to pause, and no warning either.
    expect(decideSpend(INITIAL_SPEND_STATE, 500, null)).toEqual({ kind: "none" });
    const raised = { ...INITIAL_SPEND_STATE, warned: true, raisedCents: 100 };
    expect(decideSpend(raised, 250, running)).toEqual({ kind: "none" });
    expect(decideSpend(raised, 300, running)).toEqual({ kind: "pause", runId: "run_1" });
  });

  it("never lets the limit pass the ceiling", () => {
    expect(
      limitCents({ ...INITIAL_SPEND_STATE, pauseCents: MAX_SPEND_LIMIT_CENTS, raisedCents: 500 }),
    ).toBe(MAX_SPEND_LIMIT_CENTS);
  });
});

describe("the card's Continue", () => {
  it("allows a fixed amount more for the run the limit paused, and clears the pause", () => {
    const paused = { ...INITIAL_SPEND_STATE, warned: true, pausedRunId: "run_1" };
    expect(raiseSpend(paused, "run_1", 150)).toEqual({
      kind: "raised",
      state: { ...paused, raisedCents: SPEND_RAISE_CENTS, pausedRunId: null },
    });
  });

  it("raises past what was spent when the session is already past its limit", () => {
    // A ledger from before the limit existed: $15 spent against the default $2.
    const paused = { ...INITIAL_SPEND_STATE, warned: true, pausedRunId: "run_1" };
    const raised = raiseSpend(paused, "run_1", 1_500);
    expect(raised).toEqual({
      kind: "raised",
      state: { ...paused, raisedCents: 1_600 - paused.pauseCents, pausedRunId: null },
    });
    if (raised.kind !== "raised") throw new Error("expected a raise");
    expect(limitCents(raised.state)).toBe(1_600);
    expect(decideSpend(raised.state, 1_550, { id: "run_1", state: "running" })).toEqual({
      kind: "none",
    });
    // Near the ceiling the raise stops at it.
    const near = raiseSpend(paused, "run_1", MAX_SPEND_LIMIT_CENTS - 10);
    if (near.kind !== "raised") throw new Error("expected a raise");
    expect(limitCents(near.state)).toBe(MAX_SPEND_LIMIT_CENTS);
  });

  it("refuses another run, a run nothing paused, and a session at the ceiling", () => {
    expect(raiseSpend({ ...INITIAL_SPEND_STATE, pausedRunId: "run_1" }, "run_2", 0)).toMatchObject({
      kind: "refuse",
    });
    expect(raiseSpend(INITIAL_SPEND_STATE, "run_1", 0)).toMatchObject({ kind: "refuse" });
    expect(
      raiseSpend(
        { ...INITIAL_SPEND_STATE, pauseCents: MAX_SPEND_LIMIT_CENTS, pausedRunId: "run_1" },
        "run_1",
        0,
      ),
    ).toEqual({
      kind: "refuse",
      detail: "this session is at the highest spending limit OnCue allows",
    });
  });
});

describe("a workspace's amounts", () => {
  it("are whole cents within the ceiling, with the warning at or below the limit", () => {
    expect(isValidSpendLimits({ warnCents: 100, pauseCents: 200 })).toBe(true);
    expect(isValidSpendLimits({ warnCents: 0, pauseCents: 1 })).toBe(true);
    expect(isValidSpendLimits({ warnCents: 200, pauseCents: 200 })).toBe(true);
    expect(isValidSpendLimits({ warnCents: 300, pauseCents: 200 })).toBe(false);
    expect(isValidSpendLimits({ warnCents: -1, pauseCents: 200 })).toBe(false);
    expect(isValidSpendLimits({ warnCents: 0, pauseCents: 0 })).toBe(false);
    expect(isValidSpendLimits({ warnCents: 0, pauseCents: MAX_SPEND_LIMIT_CENTS + 1 })).toBe(false);
    expect(isValidSpendLimits({ warnCents: 1.5, pauseCents: 200 })).toBe(false);
    expect(isValidSpendLimits({ warnCents: 100, pauseCents: 2.5 })).toBe(false);
  });
});

describe("the object's words", () => {
  it("names the spend and the limit in dollars, and says Modal is not counted", () => {
    expect(dollars(204)).toBe("$2.04");
    expect(pauseDetail(204, 200)).toBe(
      "Model spend reached about $2.04 this session, at its $2.00 limit. Modal's compute is not counted.",
    );
    expect(raisedMessage(300)).toContain("up to $3.00");
  });
});
