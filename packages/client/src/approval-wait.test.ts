import { APPROVAL_NO_DEADLINE, type ApprovalView, foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_WAIT_WORDS,
  approvalWait,
  NO_REPOSITORY_WAIT_WORDS,
  unansweredWords,
} from "./approval-wait";

const started = makeCommittedEvent("run.started", { eventId: "evt_1" }, { sessionSequence: 1 });

function asked(expiresAt = APPROVAL_NO_DEADLINE) {
  return makeCommittedEvent(
    "approval.requested",
    {
      eventId: "evt_2",
      payload: {
        approvalId: "apr_1",
        title: "Read /etc/hosts, outside the project",
        intendedAction: "x",
        category: "outside_project",
        risk: "low",
        resource: "/etc/hosts",
        requestedScope: "x",
        expiresAt,
        toolCallId: null,
      },
    },
    { sessionSequence: 2 },
  );
}

const paused = makeCommittedEvent(
  "run.paused",
  { eventId: "evt_3", payload: { reason: "idle_stop", detail: "", checkpointId: null } },
  { sessionSequence: 3 },
);

const interrupted = makeCommittedEvent(
  "run.interrupted",
  { eventId: "evt_3" },
  { sessionSequence: 3 },
);

function expired(effect: "tool_denied" | "run_paused") {
  return makeCommittedEvent(
    "approval.expired",
    { eventId: "evt_4", payload: { approvalId: "apr_1", effect } },
    // Folded straight after the ask: a view applies only the next sequence.
    { sessionSequence: 3 },
  );
}

function cardOf(events: Parameters<typeof foldEvents>[0]): ApprovalView {
  const view = foldEvents(events);
  const approval = view.approvals.get("apr_1" as ApprovalView["approvalId"]);
  if (approval === undefined) {
    throw new Error("no card");
  }
  return approval;
}

describe("approvalWait", () => {
  it("waits while the run holds the call, and is parked once the sandbox stopped", () => {
    const waiting = foldEvents([started, asked()]);
    expect(approvalWait(waiting, cardOf([started, asked()]))).toBe("waiting");
    const parked = foldEvents([started, asked(), paused]);
    expect(approvalWait(parked, cardOf([started, asked(), paused]))).toBe("parked");
    const lost = foldEvents([started, asked(), interrupted]);
    expect(approvalWait(lost, cardOf([started, asked(), interrupted]))).toBe("parked");
  });

  it("reads a card whose run the view does not hold as waiting", () => {
    const card = cardOf([started, asked()]);
    expect(approvalWait(foldEvents([]), card)).toBe("waiting");
  });

  it("has words for each, with no deadline in them", () => {
    expect(APPROVAL_WAIT_WORDS.waiting).toBe("Waiting for you");
    expect(APPROVAL_WAIT_WORDS.parked).toBe("The sandbox has stopped. Answering starts it again.");
    expect(NO_REPOSITORY_WAIT_WORDS.waiting).toContain("its files are lost");
    expect(NO_REPOSITORY_WAIT_WORDS.parked).toContain("were lost");
  });
});

describe("unansweredWords", () => {
  it("says a new card's tool_denied was the agent's call ending, and an old card's a deadline", () => {
    expect(unansweredWords(cardOf([started, asked(), expired("tool_denied")]))).toBe(
      "Withdrawn, the agent's call ended",
    );
    expect(
      unansweredWords(cardOf([started, asked("2026-09-21T12:10:00.000Z"), expired("tool_denied")])),
    ).toBe("Denied, no answer in time");
  });

  it("says a card that ended with its run ended without an answer", () => {
    expect(unansweredWords(cardOf([started, asked(), expired("run_paused")]))).toBe(
      "Ended without an answer",
    );
  });
});
