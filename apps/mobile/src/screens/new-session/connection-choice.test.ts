import { describe, expect, it } from "@jest/globals";
import { SESSION_CONNECTION_COPY, type SessionConnectionChoice } from "@oncue/client";
import { CONNECTION_LIMITS } from "@oncue/protocol";
import {
  type ConnectionList,
  choiceCount,
  choiceProblem,
  listedChoice,
  sameChoice,
  toggled,
} from "./connection-choice";

const on = (connectionId: string): SessionConnectionChoice => ({ connectionId, access: "read" });

const ROW = {
  connectionId: "tc_1",
  provider: "notion",
  status: "active" as const,
  available: true,
  outsideWorkspaceName: "Acme",
  connectedAt: null,
  reconnectBy: null,
};

describe("a connection switch", () => {
  it("turns one on read only, or off, keeping the rest", () => {
    expect(toggled([on("a")], "b", true)).toEqual([on("a"), on("b")]);
    expect(toggled([on("a"), on("b")], "a", false)).toEqual([on("b")]);
  });

  it("leaves a choice alone when the switch already says so", () => {
    const choices = [{ connectionId: "a", access: "read_write" as const }];
    expect(toggled(choices, "a", true)).toBe(choices);
    expect(toggled(choices, "b", false)).toBe(choices);
  });

  it("refuses one more than the limit, but still turns one off at it", () => {
    const full = Array.from({ length: CONNECTION_LIMITS.maxChosen }, (_, index) => on(`c${index}`));
    expect(toggled(full, "extra", true)).toBe("too_many");
    expect(toggled(full, "c0", false)).toHaveLength(CONNECTION_LIMITS.maxChosen - 1);
  });
});

describe("the choice's helpers", () => {
  it("drop a choice the read list no longer offers, and keep all before it is read", () => {
    const read: ConnectionList = { kind: "read", rows: [ROW], providers: [] };
    expect(listedChoice([on("tc_1"), on("tc_gone")], read)).toEqual([on("tc_1")]);
    expect(listedChoice([on("tc_gone")], { kind: "loading" })).toEqual([on("tc_gone")]);
    expect(
      listedChoice([on("tc_1")], {
        kind: "read",
        rows: [{ ...ROW, available: false }],
        providers: [],
      }),
    ).toEqual([]);
  });

  it("compare two choices by connection and access, in any order", () => {
    expect(sameChoice([on("a"), on("b")], [on("b"), on("a")])).toBe(true);
    expect(sameChoice([on("a")], [on("a"), on("b")])).toBe(false);
    expect(sameChoice([on("a")], [{ connectionId: "a", access: "read_write" }])).toBe(false);
    expect(sameChoice([on("a")], [on("b")])).toBe(false);
  });

  it("word a change that did not take", () => {
    expect(choiceProblem({ kind: "read", connections: [] })).toBeNull();
    expect(choiceProblem({ kind: "refused" })).toBe(SESSION_CONNECTION_COPY.refused);
    for (const kind of ["not_found", "denied", "unreachable"] as const) {
      expect(choiceProblem({ kind })).toBe(SESSION_CONNECTION_COPY.unreachable);
    }
  });

  it("count what is on", () => {
    expect(choiceCount([])).toBe("Off");
    expect(choiceCount([on("a"), on("b")])).toBe("2 on");
  });
});
