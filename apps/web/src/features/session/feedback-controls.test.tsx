// Fix CI, the review comments, the card, and the fix run's row: what each
// offers from the view, and that GitHub's text is drawn as text.

import { type CommittedEvent, foldEvents, type SessionView } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedbackCard, FixCiControl, ReviewComments } from "./FeedbackControls";
import {
  feedbackCardText,
  fixCiState,
  notImportedSentence,
  pushSentence,
  restartSentence,
  reviewItemKind,
} from "./feedback-actions";
import { MessageRow } from "./Timeline";

afterEach(cleanup);

/** Folds the events in the order given, numbered from 1 as a session's log is. */
function fold(events: readonly CommittedEvent[]): SessionView {
  return foldEvents(events.map((event, index) => ({ ...event, sessionSequence: index + 1 })));
}

const HEAD = "c0ffee0000000000000000000000000000000001";
let sequence = 0;
function next() {
  sequence += 1;
  return { sessionSequence: sequence };
}

function observed(failed = 1, overrides: Record<string, unknown> = {}) {
  const base = makeCommittedEvent("ci.observed").payload;
  return makeCommittedEvent(
    "ci.observed",
    {
      payload: {
        ...base,
        counts: { total: 2, completed: 2, passed: 2 - failed, failed, unknown: 0 },
        ...overrides,
      } as never,
    },
    next(),
  );
}

function imported(id: string, overrides: Record<string, unknown> = {}) {
  const base = makeCommittedEvent("review.imported").payload;
  return makeCommittedEvent(
    "review.imported",
    { payload: { ...base, reviewItemId: id, githubId: id, ...overrides } as never },
    next(),
  );
}

function policy(push: "auto" | "manual" | "never") {
  const base = makeCommittedEvent("policy.updated").payload;
  return makeCommittedEvent(
    "policy.updated",
    { payload: { ...base, to: { ...base.to, push } } as never },
    next(),
  );
}

function actions() {
  return {
    fixCi: vi.fn(async () => ({ kind: "acknowledged" as const })),
    addressFeedback: vi.fn(async () => ({ kind: "acknowledged" as const })),
    dismissReview: vi.fn(async () => ({ kind: "acknowledged" as const })),
  };
}

describe("feedback-actions", () => {
  it("offers Fix CI only for a head with a failure, off while a run is open", () => {
    expect(fixCiState(fold([])).offered).toBe(false);
    expect(fixCiState(fold([observed(0)])).offered).toBe(false);
    expect(fixCiState(fold([observed(1)]))).toEqual({
      offered: true,
      off: null,
      stillRunning: false,
    });
    const running = fold([
      observed(1, { counts: { total: 3, completed: 2, passed: 1, failed: 1, unknown: 0 } }),
      makeCommittedEvent("run.queued", {}, next()),
    ]);
    expect(fixCiState(running)).toMatchObject({
      off: "Available when this run ends.",
      stillRunning: true,
    });
  });

  it("says where the push comes from", () => {
    const view = fold([]);
    expect(pushSentence(view, false)).toContain("press Push");
    expect(pushSentence(view, true)).toContain("OnCue pushes the fix");
    expect(pushSentence(fold([policy("auto")]), false)).toContain("OnCue pushes the fix");
    expect(pushSentence(fold([policy("never")]), true)).toContain("Pushing is off");
    expect(restartSentence(view)).toContain("Starts the sandbox again");
  });

  it("names each kind of item in OnCue's words", () => {
    const view = fold([
      imported("review:1", {
        sourceType: "review",
        githubState: "changes_requested",
        location: null,
      }),
      imported("review:2", { sourceType: "review", githubState: "approved", location: null }),
      imported("review:3", { sourceType: "review", githubState: "commented", location: null }),
      imported("issue_comment:4", { sourceType: "issue_comment", location: null }),
      imported("review_comment:5", { sourceType: "review_comment", location: null }),
      imported("review_comment:6", {
        sourceType: "reply",
        location: { path: "a.ts", line: null, side: "RIGHT", commitSha: "abcdef1" },
      }),
      imported("review_comment:7", {
        sourceType: "review_comment",
        location: { path: "a.ts", line: 3, side: "RIGHT", commitSha: "abcdef1" },
      }),
    ]);
    expect([...view.reviews.items.values()].map(reviewItemKind)).toEqual([
      "Review: changes requested",
      "Review: approved",
      "Review",
      "Comment",
      "Comment on the diff",
      "Comment on a.ts",
      "Comment on a.ts line 3",
    ]);
  });

  it("counts what was not imported, in words, and nothing when all was", () => {
    const synced = (notImported: Record<string, number>) =>
      fold([
        makeCommittedEvent(
          "review.synced",
          {
            payload: {
              ...makeCommittedEvent("review.synced").payload,
              notImported: { noWriteAccess: 0, bot: 0, overLimit: 0, ...notImported },
            } as never,
          },
          next(),
        ),
      ]);
    expect(notImportedSentence(fold([]))).toBeNull();
    expect(notImportedSentence(synced({}))).toBeNull();
    expect(notImportedSentence(synced({ noWriteAccess: 1 }))).toBe(
      "1 comment from people without write access to the repository was not imported. Read them on GitHub.",
    );
    expect(notImportedSentence(synced({ noWriteAccess: 2, bot: 1, overLimit: 3 }))).toBe(
      "2 comments from people without write access to the repository, 1 from a bot, 3 past the 200 this session keeps were not imported. Read them on GitHub.",
    );
    expect(notImportedSentence(synced({ bot: 2 }))).toContain("2 from bots");
  });

  it("puts failed CI and new comments on the card until a fix run takes the head", () => {
    expect(feedbackCardText(fold([]))).toBeNull();
    const view = fold([observed(1), imported("issue_comment:1"), imported("issue_comment:2")]);
    expect(feedbackCardText(view)).toBe(
      "CI failed on #12: 1 of 2 checks failed at c0ffee0. 2 new review comments on GitHub.",
    );
    const noPullRequest = fold([
      observed(1, { pullRequestNumber: null }),
      imported("issue_comment:1"),
    ]);
    expect(feedbackCardText(noPullRequest)).toBe(
      "CI failed: 1 of 2 checks failed at c0ffee0. 1 new review comment on GitHub.",
    );
    const fixing = fold([
      observed(1),
      makeCommittedEvent(
        "run.queued",
        {
          payload: {
            ...makeCommittedEvent("run.queued").payload,
            trigger: "ci_fix",
            feedback: { kind: "ci", headSha: HEAD, checkNames: ["test"] },
          } as never,
        },
        next(),
      ),
    ]);
    expect(feedbackCardText(fixing)).toBeNull();
  });
});

describe("FixCiControl", () => {
  it("sends Fix CI with the checkbox's allowance", async () => {
    const sent = actions();
    render(<FixCiControl view={fold([observed(1)])} actions={sent} />);
    fireEvent.click(screen.getByTestId("fix-ci-allow-push"));
    fireEvent.click(screen.getByTestId("fix-ci-button"));
    await act(async () => {});
    expect(sent.fixCi).toHaveBeenCalledWith(HEAD, true);
  });

  it("is absent without a failure, and off with the reason while a run works", () => {
    const { rerender } = render(<FixCiControl view={fold([observed(0)])} actions={actions()} />);
    expect(screen.queryByTestId("fix-ci")).toBeNull();
    rerender(
      <FixCiControl
        view={fold([observed(1), makeCommittedEvent("run.queued", {}, next())])}
        actions={actions()}
      />,
    );
    expect(screen.getByTestId<HTMLButtonElement>("fix-ci-button").disabled).toBe(true);
    expect(screen.getByTestId("fix-ci-off").textContent).toBe("Available when this run ends.");
  });

  it("hides the checkbox when the session's own setting decides", () => {
    render(<FixCiControl view={fold([policy("auto"), observed(1)])} actions={actions()} />);
    expect(screen.queryByTestId("fix-ci-allow-push")).toBeNull();
  });

  it("says when the click was not accepted", async () => {
    const sent = {
      ...actions(),
      fixCi: vi.fn(async () => ({
        kind: "rejected" as const,
        reason: "unsupported",
        detail: "a run is still working",
      })),
    };
    render(<FixCiControl view={fold([observed(1)])} actions={sent} />);
    fireEvent.click(screen.getByTestId("fix-ci-button"));
    await act(async () => {});
    expect(screen.getByTestId("fix-ci-problem").textContent).toContain("a run is still working");
  });
});

describe("ReviewComments", () => {
  const view = (): SessionView =>
    fold([
      imported("review_comment:1", { body: "<b>Rename</b> this", author: "maintainer" }),
      imported("issue_comment:2", {
        sourceType: "issue_comment",
        location: null,
        locationCurrent: false,
      }),
      imported("issue_comment:3", { sourceType: "issue_comment", location: null }),
      makeCommittedEvent(
        "review.dismissed",
        {
          payload: {
            ...makeCommittedEvent("review.dismissed").payload,
            reviewItemId: "issue_comment:3",
          } as never,
        },
        next(),
      ),
    ]);

  it("lists writers' items as text, leaves out dismissed ones, and addresses the ticked ones", async () => {
    const sent = actions();
    render(<ReviewComments view={view()} actions={sent} />);
    const items = screen.getAllByTestId("review-item");
    expect(items).toHaveLength(2);
    expect(screen.getAllByTestId("review-item-body")[0]?.textContent).toBe("<b>Rename</b> this");
    expect(document.querySelector("[data-testid=review-item-body] b")).toBeNull();
    expect(items[1]?.textContent).toContain("Outdated");
    fireEvent.click(screen.getAllByTestId("review-item-choose")[1] as HTMLElement);
    fireEvent.click(screen.getByTestId("address-feedback-allow-push"));
    fireEvent.click(screen.getByTestId("address-feedback-button"));
    await act(async () => {});
    expect(sent.addressFeedback).toHaveBeenCalledWith(["review_comment:1"], true);
    fireEvent.click(screen.getAllByTestId("review-item-choose")[1] as HTMLElement);
    fireEvent.click(screen.getAllByTestId("review-item-dismiss")[0] as HTMLElement);
    await act(async () => {});
    expect(sent.dismissReview).toHaveBeenCalledWith("review_comment:1");
  });

  it("offers nothing to address on a read-only surface, or with nothing addressable, and says so with none", () => {
    const { rerender } = render(<ReviewComments view={view()} actions={undefined} />);
    expect(screen.queryByTestId("address-feedback-button")).toBeNull();
    expect(screen.queryByTestId("review-item-dismiss")).toBeNull();
    rerender(<ReviewComments view={fold([])} actions={actions()} />);
    expect(screen.getByTestId("review-comments-none")).toBeTruthy();
  });

  it("keeps Address feedback off while a run works", () => {
    render(
      <ReviewComments
        view={fold([imported("issue_comment:9"), makeCommittedEvent("run.queued", {}, next())])}
        actions={actions()}
      />,
    );
    expect(screen.getByTestId<HTMLButtonElement>("address-feedback-button").disabled).toBe(true);
  });

  it("says when a click was not accepted", async () => {
    const refused = async () => ({ kind: "unanswered" as const });
    const sent = { ...actions(), addressFeedback: vi.fn(refused), dismissReview: vi.fn(refused) };
    render(<ReviewComments view={view()} actions={sent} />);
    fireEvent.click(screen.getByTestId("address-feedback-button"));
    fireEvent.click(screen.getAllByTestId("review-item-dismiss")[0] as HTMLElement);
    await act(async () => {});
    expect(screen.getAllByRole("status")).toHaveLength(2);
  });
});

describe("FeedbackCard", () => {
  it("opens the Pull request tab, and is absent with nothing new", () => {
    const onOpen = vi.fn();
    const { rerender } = render(<FeedbackCard view={fold([observed(1)])} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId("feedback-card-open"));
    expect(onOpen).toHaveBeenCalledOnce();
    rerender(<FeedbackCard view={fold([])} onOpen={onOpen} />);
    expect(screen.queryByTestId("feedback-card")).toBeNull();
  });
});

describe("the fix run's row", () => {
  function queued(feedback: unknown) {
    return fold([
      makeCommittedEvent(
        "run.queued",
        {
          payload: {
            ...makeCommittedEvent("run.queued").payload,
            instruction: {
              messageId: "msg_fix",
              text: "OnCue: <<<untrusted-github n=1>>>",
              attachments: [],
            },
            trigger: "ci_fix",
            feedback,
          } as never,
        },
        next(),
      ),
    ]);
  }

  it("is drawn as OnCue's, with the text it sent one disclosure away", () => {
    const view = queued({ kind: "ci", headSha: HEAD, checkNames: ["test"] });
    render(<MessageRow message={view.messages.get("msg_fix" as never) as never} />);
    expect(screen.getByTestId("row-fix-run").textContent).toContain(
      "Fix CI · you asked · 1 failing check at c0ffee0",
    );
    expect(screen.getByTestId("row-fix-run-text").textContent).toBe(
      "OnCue: <<<untrusted-github n=1>>>",
    );
    expect(screen.queryByTestId("row-message-user")).toBeNull();
  });

  it("counts several checks and the review items", () => {
    const ci = queued({ kind: "ci", headSha: HEAD, checkNames: ["a", "b"] });
    render(<MessageRow message={ci.messages.get("msg_fix" as never) as never} />);
    expect(screen.getByTestId("row-fix-run").textContent).toContain("2 failing checks");
    cleanup();
    const one = queued({ kind: "review", pullRequestNumber: 3, reviewItemIds: ["review:1"] });
    render(<MessageRow message={one.messages.get("msg_fix" as never) as never} />);
    expect(screen.getByTestId("row-fix-run").textContent).toContain(
      "Address feedback · you asked · 1 comment on #3",
    );
    cleanup();
    const two = queued({
      kind: "review",
      pullRequestNumber: 3,
      reviewItemIds: ["review:1", "review:2"],
    });
    render(<MessageRow message={two.messages.get("msg_fix" as never) as never} />);
    expect(screen.getByTestId("row-fix-run").textContent).toContain("2 comments");
  });
});
