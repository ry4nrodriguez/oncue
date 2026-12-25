// GitHub's CI in the browser's view: the latest read wins, a failed read keeps
// the last head it had, and nothing about CI reaches OnCue's own verification.

import { describe, expect, it } from "vitest";
import { parseCommandPayload } from "./commands";
import { parseEvent } from "./events";
import { makeCommittedEvent, makeEvent } from "./testing";
import { EMPTY_CI_VIEW, foldEvents } from "./view";

describe("the CI view", () => {
  it("starts empty", () => {
    expect(foldEvents([]).ci).toEqual(EMPTY_CI_VIEW);
  });

  it("holds the latest head read and clears a failure", () => {
    const view = foldEvents([
      makeCommittedEvent("ci.read_failed", {}, { sessionSequence: 1 }),
      makeCommittedEvent("ci.observed", {}, { sessionSequence: 2 }),
    ]);
    expect(view.ci.readFailure).toBeNull();
    expect(view.ci.lastReadAt).toBe("2026-11-21T10:05:00.000Z");
    expect(view.ci.head).toMatchObject({
      sha: "c0ffee0000000000000000000000000000000001",
      pushedBy: "oncue",
      settled: true,
      counts: { total: 1, failed: 1, passed: 0 },
    });
    expect(view.ci.head?.checks[0]?.conclusion).toBe("failure");
    expect(view.verification).toEqual(foldEvents([]).verification);
  });

  it("keeps the last head when a later read fails", () => {
    const view = foldEvents([
      makeCommittedEvent("ci.observed", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "ci.read_failed",
        { payload: { reason: "checks_unreadable", observedAt: "2026-11-21T11:00:00.000Z" } },
        { sessionSequence: 2 },
      ),
    ]);
    expect(view.ci.head?.sha).toBe("c0ffee0000000000000000000000000000000001");
    expect(view.ci.readFailure).toBe("checks_unreadable");
    expect(view.ci.lastReadAt).toBe("2026-11-21T11:00:00.000Z");
  });
});

describe("ci.observed's schema", () => {
  function parsed(payload: Record<string, unknown>) {
    const event = makeEvent("ci.observed");
    return parseEvent({ ...event, payload: { ...event.payload, ...payload } }, "control");
  }

  it("refuses a status or conclusion outside GitHub's set and unknown", () => {
    const check = makeEvent("ci.observed").payload.checks[0];
    expect(parsed({ checks: [{ ...check, conclusion: "passed_probably" }] }).ok).toBe(false);
    expect(parsed({ checks: [{ ...check, status: "done" }] }).ok).toBe(false);
    expect(parsed({ checks: [{ ...check, conclusion: "unknown", status: "unknown" }] }).ok).toBe(
      true,
    );
  });

  it("carries at most one hundred checks", () => {
    const check = makeEvent("ci.observed").payload.checks[0];
    expect(parsed({ checks: Array.from({ length: 100 }, () => check) }).ok).toBe(true);
    expect(parsed({ checks: Array.from({ length: 101 }, () => check) }).ok).toBe(false);
  });
});

describe("a fix run and review feedback in the protocol", () => {
  it("records a fix run's feedback on its instruction message, and none on a person's own", () => {
    const fix = makeCommittedEvent(
      "run.queued",
      {
        payload: {
          ...makeEvent("run.queued").payload,
          trigger: "ci_fix",
          feedback: { kind: "ci", headSha: "abcdef1", checkNames: ["test"] },
        } as never,
      },
      { sessionSequence: 1 },
    );
    const view = foldEvents([fix]);
    const message = view.messages.get(fix.payload.instruction.messageId);
    expect(message?.feedback).toEqual({ kind: "ci", headSha: "abcdef1", checkNames: ["test"] });
    const own = foldEvents([makeCommittedEvent("run.queued", {}, { sessionSequence: 1 })]);
    expect([...own.messages.values()][0]).not.toHaveProperty("feedback");
  });

  it("refuses a fix run's feedback past its bounds", () => {
    const queued = makeEvent("run.queued");
    const withFeedback = (feedback: unknown) =>
      parseEvent({ ...queued, payload: { ...queued.payload, feedback } }, "control").ok;
    expect(withFeedback({ kind: "ci", headSha: "abcdef1", checkNames: Array(11).fill("x") })).toBe(
      false,
    );
    expect(
      withFeedback({
        kind: "review",
        pullRequestNumber: 1,
        reviewItemIds: Array(21).fill("review:1"),
      }),
    ).toBe(false);
    expect(
      withFeedback({ kind: "review", pullRequestNumber: 1, reviewItemIds: ["review:1"] }),
    ).toBe(true);
    expect(withFeedback({ kind: "other" })).toBe(false);
  });

  it("keeps the newest review.synced counts", () => {
    const view = foldEvents([
      makeCommittedEvent("review.synced", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "review.synced",
        {
          payload: {
            ...makeEvent("review.synced").payload,
            notImported: { noWriteAccess: 5, bot: 0, overLimit: 0 },
          },
        },
        { sessionSequence: 2 },
      ),
    ]);
    expect(view.reviewSync?.notImported.noWriteAccess).toBe(5);
  });

  it("takes one to twenty review items to address", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `review:${index}`);
    expect(parseCommandPayload("review.address", { reviewItemIds: [] }).ok).toBe(false);
    expect(
      parseCommandPayload("review.address", { reviewItemIds: ids(20), allowPush: true }).ok,
    ).toBe(true);
    expect(parseCommandPayload("review.address", { reviewItemIds: ids(21) }).ok).toBe(false);
    expect(parseCommandPayload("ci.fix", { headSha: "not a sha" }).ok).toBe(false);
  });
});
