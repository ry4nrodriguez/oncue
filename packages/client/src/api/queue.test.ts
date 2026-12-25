import { QUEUE_REFUSALS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  parseQueueActionResponse,
  QUEUE_REFUSAL_COPY,
  queueActionFailureCopy,
  queueActionPath,
} from "./queue";

describe("queueActionPath", () => {
  it("names each action's segment and encodes both ids", () => {
    expect(queueActionPath("s 1", "m/1", "edit")).toBe("/api/sessions/s%201/queue/m%2F1/edit");
    expect(queueActionPath("s1", "m1", "remove")).toBe("/api/sessions/s1/queue/m1/remove");
    expect(queueActionPath("s1", "m1", "send_now")).toBe("/api/sessions/s1/queue/m1/send-now");
  });
});

describe("parseQueueActionResponse", () => {
  it("reads each answer the route gives", () => {
    expect(parseQueueActionResponse(200, {})).toEqual({ kind: "done" });
    expect(parseQueueActionResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseQueueActionResponse(403, null)).toEqual({ kind: "denied" });
    expect(parseQueueActionResponse(404, { error: "not_found" })).toEqual({
      kind: "refused",
      reason: "released",
    });
    expect(parseQueueActionResponse(400, { error: "bad_body" })).toEqual({ kind: "unreachable" });
    expect(parseQueueActionResponse(502, null)).toEqual({ kind: "unreachable" });
  });

  it.each(QUEUE_REFUSALS)("reads the %s refusal", (reason) => {
    expect(parseQueueActionResponse(409, { error: reason })).toEqual({ kind: "refused", reason });
  });

  it("does not trust a refusal it does not know", () => {
    expect(parseQueueActionResponse(409, { error: "something_new" })).toEqual({
      kind: "unreachable",
    });
    expect(parseQueueActionResponse(409, null)).toEqual({ kind: "unreachable" });
    expect(parseQueueActionResponse(409, "released")).toEqual({ kind: "unreachable" });
  });
});

describe("queueActionFailureCopy", () => {
  it("says nothing for a done action and something for each failure", () => {
    expect(queueActionFailureCopy({ kind: "done" })).toBeNull();
    expect(queueActionFailureCopy({ kind: "denied" })).toMatch(/access/);
    expect(queueActionFailureCopy({ kind: "unreachable" })).toMatch(/Try again/);
    for (const reason of QUEUE_REFUSALS) {
      expect(queueActionFailureCopy({ kind: "refused", reason })).toBe(QUEUE_REFUSAL_COPY[reason]);
    }
  });
});
