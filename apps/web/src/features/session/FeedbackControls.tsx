/**
 * Fix CI and Address feedback in the Pull request tab, and the card above the
 * composer that points at them (records 13, 14, and 16). A click starts a run
 * whose instruction OnCue writes; the checkbox is the click's own push
 * allowance, and the sentence beneath says where the round's push comes
 * from. Comments are GitHub's text from people with write access, drawn as
 * text nodes and never as markup.
 */

import type { CommandOutcome } from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import type { ReviewItemId, SessionView } from "@oncue/protocol";
import { MessageSquare } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  feedbackCardText,
  fixCiState,
  isAddressable,
  notImportedSentence,
  pushSentence,
  REVIEW_STATE_WORDS,
  restartSentence,
  reviewItemKind,
  sessionAllowsPush,
  shownReviewItems,
} from "./feedback-actions";

export interface FeedbackActions {
  readonly fixCi: (headSha: string, allowPush: boolean) => Promise<CommandOutcome | null>;
  readonly addressFeedback: (
    reviewItemIds: readonly string[],
    allowPush: boolean,
  ) => Promise<CommandOutcome | null>;
  readonly dismissReview: (reviewItemId: string) => Promise<CommandOutcome | null>;
}

function PushChoice({
  view,
  allowPush,
  onChange,
  testId,
}: {
  readonly view: SessionView;
  readonly allowPush: boolean;
  readonly onChange: (next: boolean) => void;
  readonly testId: string;
}) {
  const restart = restartSentence(view);
  return (
    <div className="space-y-1">
      {sessionAllowsPush(view) || view.policy.current?.push === "never" ? null : (
        <label className="flex items-center gap-2 text-[12px] text-text">
          <input
            type="checkbox"
            data-testid={`${testId}-allow-push`}
            checked={allowPush}
            onChange={(event) => onChange(event.target.checked)}
          />
          Let the agent push the fix
        </label>
      )}
      <p className="text-[12px] text-muted-foreground" data-testid={`${testId}-push-sentence`}>
        {pushSentence(view, allowPush)}
      </p>
      {restart === null ? null : <p className="text-[12px] text-muted-foreground">{restart}</p>}
    </div>
  );
}

/** Fix CI beneath GitHub's results, offered when GitHub reported a failed check. */
export function FixCiControl({
  view,
  actions,
}: {
  readonly view: SessionView;
  readonly actions: FeedbackActions;
}) {
  const state = fixCiState(view);
  const [allowPush, setAllowPush] = useState(false);
  const action = useCommandAction(`${view.ci.head?.sha ?? ""}:${view.run?.runId ?? ""}`);
  const head = view.ci.head;
  if (!state.offered || head === null) {
    return null;
  }
  return (
    <div className="space-y-1.5" data-testid="fix-ci">
      <Button
        variant="outline"
        size="sm"
        data-testid="fix-ci-button"
        disabled={state.off !== null || action.busy}
        aria-busy={action.busy}
        onClick={() => void action.run(() => actions.fixCi(head.sha, allowPush))}
        className="h-7 rounded-md px-2.5 text-[12px]"
      >
        Fix CI
      </Button>
      {state.off === null ? null : (
        <p className="text-[12px] text-muted-foreground" data-testid="fix-ci-off">
          {state.off}
        </p>
      )}
      {state.stillRunning ? (
        <p className="text-[12px] text-muted-foreground">
          CI is still running; you can fix the failures so far, or wait.
        </p>
      ) : null}
      <PushChoice view={view} allowPush={allowPush} onChange={setAllowPush} testId="fix-ci" />
      {action.problem === null ? null : (
        <p role="status" className="text-[12px] text-danger" data-testid="fix-ci-problem">
          {action.problem}
        </p>
      )}
    </div>
  );
}

/** The pull request's imported review comments, with Address feedback and Dismiss. */
export function ReviewComments({
  view,
  actions,
}: {
  readonly view: SessionView;
  readonly actions: FeedbackActions | undefined;
}) {
  const items = shownReviewItems(view);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [allowPush, setAllowPush] = useState(false);
  const action = useCommandAction(`${view.run?.runId ?? ""}:${items.length}`);
  const dismiss = useCommandAction(`${items.map((item) => item.actionState).join(",")}`);
  const chosen = items.filter((item) => isAddressable(item) && !unticked.has(item.reviewItemId));
  const fresh = items.filter((item) => item.actionState === "unreviewed").length;
  const others = notImportedSentence(view);
  const busy = view.run !== null && view.run.outcome === null;
  return (
    <section data-testid="panel-review-comments">
      <h3 className="flex items-center gap-2 font-medium text-[13px] text-text">
        <MessageSquare className="size-4 text-muted-foreground" aria-hidden="true" />
        Review comments{fresh === 0 ? "" : ` · ${fresh} new`}
      </h3>
      <div className="mt-2 space-y-2">
        {items.length === 0 ? (
          <p className="text-[12px] text-muted-foreground" data-testid="review-comments-none">
            No review comments from people with write access yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {items.map((item) => {
              return (
                <li key={item.reviewItemId} className="space-y-1" data-testid="review-item">
                  <div className="flex items-center gap-2 text-[12px]">
                    {isAddressable(item) && actions !== undefined ? (
                      <input
                        type="checkbox"
                        aria-label={`Address ${reviewItemKind(item)} by ${item.author}`}
                        data-testid="review-item-choose"
                        checked={!unticked.has(item.reviewItemId)}
                        onChange={(event) => {
                          const next = new Set(unticked);
                          if (event.target.checked) {
                            next.delete(item.reviewItemId);
                          } else {
                            next.add(item.reviewItemId);
                          }
                          setUnticked(next);
                        }}
                      />
                    ) : null}
                    <span className="text-text">{item.author}</span>
                    <span className="text-muted-foreground">
                      on GitHub · {reviewItemKind(item)}
                    </span>
                    {item.locationCurrent ? null : (
                      <span className="text-muted-foreground">· Outdated</span>
                    )}
                    <span className="ml-auto text-muted-foreground" data-testid="review-item-state">
                      {REVIEW_STATE_WORDS[item.actionState]}
                    </span>
                  </div>
                  <pre
                    className="whitespace-pre-wrap break-words font-sans text-[12px] text-text"
                    data-testid="review-item-body"
                  >
                    {item.body}
                  </pre>
                  {isAddressable(item) && actions !== undefined ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="review-item-dismiss"
                      disabled={dismiss.busy}
                      onClick={() =>
                        void dismiss.run(() =>
                          actions.dismissReview(item.reviewItemId as ReviewItemId),
                        )
                      }
                      className="h-6 rounded-md px-2 text-[12px]"
                    >
                      Dismiss
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {others === null ? null : (
          <p className="text-[12px] text-muted-foreground" data-testid="review-not-imported">
            {others}
          </p>
        )}
        {actions === undefined || chosen.length === 0 ? null : (
          <div className="space-y-1.5">
            <Button
              variant="outline"
              size="sm"
              data-testid="address-feedback-button"
              disabled={busy || action.busy}
              aria-busy={action.busy}
              onClick={() =>
                void action.run(() =>
                  actions.addressFeedback(
                    chosen.slice(0, 20).map((item) => item.reviewItemId),
                    allowPush,
                  ),
                )
              }
              className="h-7 rounded-md px-2.5 text-[12px]"
            >
              Address feedback ({Math.min(chosen.length, 20)})
            </Button>
            {busy ? (
              <p className="text-[12px] text-muted-foreground">Available when this run ends.</p>
            ) : null}
            <PushChoice
              view={view}
              allowPush={allowPush}
              onChange={setAllowPush}
              testId="address-feedback"
            />
            {action.problem === null ? null : (
              <p role="status" className="text-[12px] text-danger">
                {action.problem}
              </p>
            )}
          </div>
        )}
        {dismiss.problem === null ? null : (
          <p role="status" className="text-[12px] text-danger">
            {dismiss.problem}
          </p>
        )}
      </div>
    </section>
  );
}

/** The card above the composer: something new waits on GitHub, and where to act on it. */
export function FeedbackCard({
  view,
  onOpen,
}: {
  readonly view: SessionView;
  readonly onOpen: () => void;
}) {
  const text = feedbackCardText(view);
  if (text === null) {
    return null;
  }
  return (
    <div
      className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 text-[12px] text-text"
      data-testid="feedback-card"
    >
      <span className="min-w-0 flex-1">{text}</span>
      <Button
        variant="outline"
        size="sm"
        data-testid="feedback-card-open"
        onClick={onOpen}
        className="h-7 shrink-0 rounded-md px-2.5 text-[12px]"
      >
        View
      </Button>
    </div>
  );
}
