import { describe, expect, it } from "vitest";
import { centsFromDollars, parseLimitsResponse } from "./limits";

describe("parseLimitsResponse", () => {
  it("reads the workspace's amounts", () => {
    expect(parseLimitsResponse(200, { spend: { warnCents: 100, pauseCents: 200 } })).toEqual({
      kind: "read",
      limits: { spend: { warnCents: 100, pauseCents: 200 } },
    });
  });

  it("is denied on 401 and 403, invalid on 400, and unreachable on anything it cannot read", () => {
    expect(parseLimitsResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseLimitsResponse(403, null)).toEqual({ kind: "denied" });
    expect(parseLimitsResponse(400, { error: "invalid_request" })).toEqual({ kind: "invalid" });
    expect(parseLimitsResponse(500, { spend: { warnCents: 1, pauseCents: 2 } })).toEqual({
      kind: "unreachable",
    });
    expect(parseLimitsResponse(200, null)).toEqual({ kind: "unreachable" });
    expect(parseLimitsResponse(200, { spend: null })).toEqual({ kind: "unreachable" });
    expect(parseLimitsResponse(200, { spend: { warnCents: "1", pauseCents: 2 } })).toEqual({
      kind: "unreachable",
    });
    expect(parseLimitsResponse(200, { spend: { warnCents: 1, pauseCents: -2 } })).toEqual({
      kind: "unreachable",
    });
    expect(parseLimitsResponse(200, { spend: { warnCents: 1.5, pauseCents: 2 } })).toEqual({
      kind: "unreachable",
    });
  });
});

describe("centsFromDollars", () => {
  it("reads dollars and cents, with or without a sign", () => {
    expect(centsFromDollars("2")).toBe(200);
    expect(centsFromDollars(" $2.50 ")).toBe(250);
    expect(centsFromDollars("0.5")).toBe(50);
    expect(centsFromDollars("1000")).toBe(100_000);
  });

  it("refuses what is not an amount, a fraction of a cent, or past the ceiling", () => {
    for (const text of ["", "two", "-1", "2.555", "1000.01", "10000", "1e3", "2.", ".5"]) {
      expect(centsFromDollars(text)).toBeNull();
    }
  });
});
