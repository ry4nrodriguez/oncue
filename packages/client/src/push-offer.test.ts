import { type CommittedEvent, foldEvents } from "@oncue/protocol";
import { makeCommittedEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import type { KeyValueStorage } from "./ports";
import { dismissOffer, offerDismissed, pushOfferOf } from "./push-offer";

/** A run that asked to push and ended, then whatever followed. */
function viewWith(
  ask: Record<string, unknown> | null,
  after: (next: () => { sessionSequence: number }) => readonly CommittedEvent[] = () => [],
  ended = true,
  sandboxUp = false,
  changes: "files" | "unmeasured" | null = null,
) {
  const at = (second: number) => `2026-09-02T10:00:${String(second).padStart(2, "0")}.000Z`;
  let sequence = 0;
  const next = () => {
    sequence += 1;
    return { sessionSequence: sequence };
  };
  const events: CommittedEvent[] = [
    makeCommittedEvent("run.queued", { occurredAt: at(1) }, next()),
    makeCommittedEvent("run.started", { occurredAt: at(2) }, next()),
  ];
  if (sandboxUp) {
    events.push(
      makeCommittedEvent("sandbox.provisioning", { occurredAt: at(2) }, next()),
      makeCommittedEvent("sandbox.attached", { occurredAt: at(2) }, next()),
    );
  }
  if (ask !== null) {
    events.push(
      makeCommittedEvent("git.push.asked", { occurredAt: at(3), payload: ask } as never, next()),
    );
  }
  if (ended) {
    events.push(
      makeCommittedEvent(
        "run.completed",
        { occurredAt: at(4), ...(changes === null ? {} : { payload: { changes } }) } as never,
        next(),
      ),
    );
  }
  return foldEvents([...events, ...after(next)]);
}

const LATER = "2026-09-02T10:01:00.000Z";

describe("pushOfferOf", () => {
  it("is the agent's ask on the newest run once it has ended, with the pull request it wanted", () => {
    expect(pushOfferOf(viewWith({ openPullRequest: true }))).toEqual({
      runId: "run_1",
      openPullRequest: true,
    });
    expect(pushOfferOf(viewWith({ openPullRequest: false }))?.openPullRequest).toBe(false);
  });

  it("is nothing while the run is still working, or when a run neither asked nor changed files", () => {
    expect(pushOfferOf(viewWith({ openPullRequest: true }, () => [], false))).toBeNull();
    expect(pushOfferOf(viewWith(null))).toBeNull();
    expect(pushOfferOf(viewWith(null, () => [], false, false, "files"))).toBeNull();
  });

  it("is made for a run that changed files and never asked, with the pull request not opened yet", () => {
    const unasked = (after?: Parameters<typeof viewWith>[1]) =>
      viewWith(null, after, true, false, "files");
    expect(pushOfferOf(unasked())).toEqual({ runId: "run_1", openPullRequest: true });
    expect(pushOfferOf(viewWith(null, () => [], true, false, "unmeasured"))).not.toBeNull();
    // On a branch that existed before the session, only the push is offered unasked.
    expect(pushOfferOf(unasked(), { existingBranch: true })).toEqual({
      runId: "run_1",
      openPullRequest: false,
    });
    // An ask keeps what the agent asked for, wherever the branch came from.
    expect(
      pushOfferOf(viewWith({ openPullRequest: true }), { existingBranch: true })?.openPullRequest,
    ).toBe(true);
    // The person's own push during or after the run answers it.
    const pushed = unasked((next) => [
      makeCommittedEvent("git.push.requested", { occurredAt: LATER }, next()),
    ]);
    expect(pushOfferOf(pushed)).toBeNull();
  });

  it("ends when a push follows the ask, whoever made it", () => {
    const pushed = viewWith({ openPullRequest: true }, (next) => [
      makeCommittedEvent("git.push.requested", { occurredAt: LATER }, next()),
    ]);
    expect(pushOfferOf(pushed)).toBeNull();
  });

  it("ends when OnCue says why it did not push", () => {
    const refused = viewWith({ openPullRequest: false }, (next) => [
      makeCommittedEvent(
        "git.action.refused",
        {
          occurredAt: LATER,
          payload: {
            action: "push",
            source: "agent",
            reason: "nothing_to_push",
            message: "OnCue did not push: there is nothing new to push.",
          },
        },
        next(),
      ),
    ]);
    expect(pushOfferOf(refused)).toBeNull();
  });

  it("is not made where the person kept pushing to themselves, or turned pushing off", () => {
    const withPolicy = (to: Record<string, unknown>) =>
      viewWith({ openPullRequest: true }, (next) => [
        makeCommittedEvent(
          "policy.updated",
          {
            occurredAt: LATER,
            payload: { to: testSessionPolicy({ version: 2, ...to }) },
          } as never,
          next(),
        ),
      ]);
    expect(pushOfferOf(withPolicy({ agentPush: "off" }))).toBeNull();
    expect(pushOfferOf(withPolicy({ push: "never" }))).toBeNull();
    // With pull requests off, the offer is of the push alone.
    expect(pushOfferOf(withPolicy({ pullRequest: "never" }))).toEqual({
      runId: "run_1",
      openPullRequest: false,
    });
  });
});

describe("the offer's dismissal, through the storage port", () => {
  function memory(): KeyValueStorage & { readonly values: Map<string, string> } {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    };
  }

  it("remembers Not now per run in the storage it is given", () => {
    const storage = memory();
    expect(offerDismissed(storage, "run_1")).toBe(false);
    dismissOffer(storage, "run_1");
    expect(offerDismissed(storage, "run_1")).toBe(true);
    expect(offerDismissed(storage, "run_2")).toBe(false);
    expect([...storage.values.keys()]).toEqual(["oncue:push-offer-dismissed:run_1"]);
  });

  it("reads nothing and writes nothing when storage refuses, without throwing", () => {
    const refusing: KeyValueStorage = {
      getItem: () => {
        throw new Error("storage is off");
      },
      setItem: () => {
        throw new Error("storage is off");
      },
    };
    expect(offerDismissed(refusing, "run_1")).toBe(false);
    expect(() => dismissOffer(refusing, "run_1")).not.toThrow();
  });
});
