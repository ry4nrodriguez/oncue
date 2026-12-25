// Record 07: the state behind the Push and Create PR buttons.

import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import { gitButtonStates, PULL_REQUEST_OFF, PUSH_OFF } from "./git-actions";

type Spec = readonly [Parameters<typeof makeCommittedEvent>[0], Record<string, unknown>?];

/** The events in order, numbered from 1 as the object commits them. */
function fold(...specs: readonly Spec[]) {
  return foldEvents(
    specs.map(([type, payload], index) =>
      makeCommittedEvent(
        type,
        (payload === undefined
          ? { eventId: `evt_${index + 1}` }
          : { eventId: `evt_${index + 1}`, payload }) as never,
        { sessionSequence: index + 1 },
      ),
    ),
  );
}

const ENDED_RUN: readonly Spec[] = [
  ["run.queued"],
  ["run.started"],
  ["run.completed_with_warnings"],
];
const SANDBOX_UP: readonly Spec[] = [["sandbox.provisioning"], ["sandbox.attached"]];

describe("gitButtonStates", () => {
  it("offers Push once a run has ended with the sandbox up, and says why it is off otherwise", () => {
    expect(gitButtonStates(fold(), { existingBranch: false }).pushOff).toBe(PUSH_OFF.noRun);
    expect(
      gitButtonStates(fold(["run.queued"], ["run.started"]), { existingBranch: false }).pushOff,
    ).toBe(PUSH_OFF.running);
    expect(gitButtonStates(fold(...ENDED_RUN), { existingBranch: false }).pushOff).toBe(
      PUSH_OFF.stopped,
    );
    expect(
      gitButtonStates(fold(...SANDBOX_UP, ...ENDED_RUN), { existingBranch: false }).pushOff,
    ).toBeNull();
    expect(
      gitButtonStates(fold(...SANDBOX_UP, ...ENDED_RUN, ["git.push.requested"]), {
        existingBranch: false,
      }).pushOff,
    ).toBe(PUSH_OFF.pushing);
    const off = fold(...SANDBOX_UP, ...ENDED_RUN, [
      "policy.updated",
      {
        proposalId: null,
        from: testSessionPolicy(),
        to: testSessionPolicy({ version: 2, push: "never", pullRequest: "never" }),
        confirmedBy: "system",
        userId: null,
        effectiveAt: "2026-09-20T00:00:00.000Z",
      },
    ]);
    expect(gitButtonStates(off, { existingBranch: false })).toMatchObject({
      pushOff: PUSH_OFF.pushingOff,
      pullRequestOff: PULL_REQUEST_OFF.pullRequestsOff,
    });
  });

  it("offers Create PR once the branch is on GitHub, never on a finished pull request", () => {
    const view = fold(...SANDBOX_UP, ...ENDED_RUN);
    expect(gitButtonStates(view, { existingBranch: false }).pullRequestOff).toBe(
      PULL_REQUEST_OFF.notPushed,
    );
    expect(gitButtonStates(view, { existingBranch: true }).pullRequestOff).toBeNull();
    const pushed: readonly Spec[] = [
      ...SANDBOX_UP,
      ...ENDED_RUN,
      ["git.push.requested"],
      ["git.push.completed"],
    ];
    expect(gitButtonStates(fold(...pushed), { existingBranch: false })).toMatchObject({
      pullRequestOff: null,
      hasPullRequest: false,
    });
    const finished = fold(
      ...pushed,
      ["pull_request.created"],
      [
        "pull_request.state_changed",
        {
          number: 1,
          from: "draft",
          to: "merged",
          actor: "octocat",
          mergedSha: null,
          changedAt: "2026-09-20T00:00:00.000Z",
        },
      ],
    );
    expect(gitButtonStates(finished, { existingBranch: false })).toMatchObject({
      pullRequestOff: PULL_REQUEST_OFF.finished,
      hasPullRequest: true,
    });
  });

  it("offers Push anyway only after the object held the user's own push on its checks", () => {
    const refused = (reason: string, source = "user", action = "push") =>
      gitButtonStates(
        fold(...SANDBOX_UP, ...ENDED_RUN, [
          "git.action.refused",
          { action, source, reason, message: `Not pushed: ${reason}.` },
        ]),
        { existingBranch: false },
      );
    expect(refused("checks_failed")).toMatchObject({
      offersPushAnyway: true,
      refusal: "Not pushed: checks_failed.",
    });
    expect(refused("checks_held").offersPushAnyway).toBe(true);
    expect(refused("run_running").offersPushAnyway).toBe(false);
    expect(refused("checks_failed", "agent").offersPushAnyway).toBe(false);
    expect(refused("checks_failed", "user", "pull_request").offersPushAnyway).toBe(false);
    expect(gitButtonStates(fold(), { existingBranch: false }).refusal).toBeNull();
  });

  it("offers Push on a stopped sandbox whose work is saved at the hidden ref, until a push lands after it", () => {
    const saved: Spec = [
      "repository.checkpointed",
      { kind: "checkpoint_ref", chainSha: "1".repeat(40), ref: "refs/oncue/checkpoints/s" },
    ];
    const stopped = fold(...SANDBOX_UP, ...ENDED_RUN, saved, ["sandbox.stopped"]);
    expect(gitButtonStates(stopped, { existingBranch: false }).pushOff).toBeNull();
    const pushedAfter = fold(
      ...SANDBOX_UP,
      ...ENDED_RUN,
      saved,
      ["sandbox.stopped"],
      ["git.push.requested"],
      ["git.push.from_checkpoint"],
    );
    expect(gitButtonStates(pushedAfter, { existingBranch: false })).toMatchObject({
      pushOff: PUSH_OFF.stopped,
      pullRequestOff: null,
    });
  });

  it("ends a push that did not land as failed, and drops a refusal once its condition can have changed", () => {
    const notLanded = fold(
      ...SANDBOX_UP,
      ...ENDED_RUN,
      ["git.push.requested"],
      [
        "git.action.refused",
        {
          action: "push",
          source: "user",
          reason: "push_not_landed",
          message:
            "OnCue did not push: GitHub did not take the push. The work is kept; try Push again.",
          pushId: "push_1",
        },
      ],
    );
    expect(notLanded.git.pushes.get("push_1" as never)).toMatchObject({
      state: "failed",
      failure: { retryable: true },
    });
    expect(gitButtonStates(notLanded, { existingBranch: false }).pushOff).toBeNull();
    const refused: Spec = [
      "git.action.refused",
      { action: "push", source: "user", reason: "run_running", message: "Not now." },
    ];
    expect(gitButtonStates(fold(...SANDBOX_UP, refused), { existingBranch: false }).refusal).toBe(
      "Not now.",
    );
    expect(
      gitButtonStates(fold(...SANDBOX_UP, refused, ["run.queued"], ["run.started"]), {
        existingBranch: false,
      }).refusal,
    ).toBeNull();
  });

  it("ends a push the bridge found nothing new for, and only the push the refusal names", () => {
    const nothingNew = (pushId: string): Spec => [
      "git.action.refused",
      {
        action: "push",
        source: "user",
        reason: "nothing_to_push",
        message: "OnCue did not push: there is nothing new to push.",
        pushId,
      },
    ];
    const settled = fold(...SANDBOX_UP, ...ENDED_RUN, ["git.push.requested"], nothingNew("push_1"));
    expect(settled.git.pushes.get("push_1" as never)?.state).toBe("nothing_to_push");
    expect(gitButtonStates(settled, { existingBranch: false })).toMatchObject({
      pushOff: null,
      pullRequestOff: PULL_REQUEST_OFF.notPushed,
      refusal: "OnCue did not push: there is nothing new to push.",
    });
    const other = fold(...SANDBOX_UP, ...ENDED_RUN, ["git.push.requested"], nothingNew("push_9"));
    expect(gitButtonStates(other, { existingBranch: false }).pushOff).toBe(PUSH_OFF.pushing);
    const done = fold(
      ...SANDBOX_UP,
      ...ENDED_RUN,
      ["git.push.requested"],
      ["git.push.completed"],
      nothingNew("push_1"),
    );
    expect(done.git.pushes.get("push_1" as never)?.state).toBe("completed");
  });
});
