import { CONNECTION_LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  choicesStillListed,
  connectionLabel,
  parseConnectionChoicesResponse,
  pickableConnections,
  SESSION_CONNECTION_COPY,
  toggleChoice,
} from "./session-connections";
import type { ToolConnectionProvider, ToolConnectionRow } from "./tool-connections";

const ROW: ToolConnectionRow = {
  connectionId: "tc_1",
  provider: "notion",
  status: "active",
  available: true,
  outsideWorkspaceName: "Acme",
  connectedAt: null,
  reconnectBy: null,
};

const PROVIDERS: readonly ToolConnectionProvider[] = [
  { id: "notion", name: "Notion", blurb: "", removeAccessHint: "", tools: [] },
];

describe("parseConnectionChoicesResponse", () => {
  it("reads choices, leaving out entries this build cannot read and repeats", () => {
    expect(
      parseConnectionChoicesResponse(200, {
        connections: [
          { connectionId: "tc_1", access: "read" },
          { connectionId: "tc_2", access: "admin" },
          { connectionId: "", access: "read" },
          "tc_3",
          { connectionId: "tc_1", access: "read_write" },
          { connectionId: "tc_4", access: "read_write" },
        ],
      }),
    ).toEqual({
      kind: "read",
      connections: [
        { connectionId: "tc_1", access: "read" },
        { connectionId: "tc_4", access: "read_write" },
      ],
    });
  });

  it.each([
    [200, { connections: "x" }, "unreachable"],
    [200, null, "unreachable"],
    [400, {}, "refused"],
    [404, {}, "not_found"],
    [401, {}, "denied"],
    [403, {}, "denied"],
    [502, {}, "unreachable"],
  ])("reads %s %j as %s", (status, body, kind) => {
    expect(parseConnectionChoicesResponse(status, body).kind).toBe(kind);
  });
});

describe("choosing connections", () => {
  it("offers only connections this deployment still serves", () => {
    expect(pickableConnections([ROW, { ...ROW, connectionId: "tc_2", available: false }])).toEqual([
      ROW,
    ]);
  });

  it("turns one on as read only, off again, and no further than the limit", () => {
    const on = toggleChoice([], "tc_1", true);
    expect(on).toEqual([{ connectionId: "tc_1", access: "read" }]);
    expect(toggleChoice(on, "tc_1", false)).toEqual([]);
    const full = Array.from({ length: CONNECTION_LIMITS.maxChosen }, (_, i) => ({
      connectionId: `tc_${i}`,
      access: "read" as const,
    }));
    expect(toggleChoice(full, "tc_new", true)).toBe(full);
    // Turning one already on again keeps the count.
    expect(toggleChoice(full, "tc_0", true)).toHaveLength(CONNECTION_LIMITS.maxChosen);
  });

  it("drops a choice whose connection is gone or turned off", () => {
    const choices = [
      { connectionId: "tc_1", access: "read" as const },
      { connectionId: "tc_gone", access: "read" as const },
    ];
    expect(choicesStillListed(choices, [ROW])).toEqual([choices[0]]);
  });

  it("names a connection by its provider and outside workspace", () => {
    expect(connectionLabel(ROW, PROVIDERS)).toBe("Notion · Acme");
    expect(connectionLabel({ ...ROW, outsideWorkspaceName: null }, PROVIDERS)).toBe("Notion");
    expect(connectionLabel({ ...ROW, provider: "later" }, PROVIDERS)).toBe("later · Acme");
  });

  it("says how many a session may have", () => {
    expect(SESSION_CONNECTION_COPY.tooMany).toContain(String(CONNECTION_LIMITS.maxChosen));
  });
});
