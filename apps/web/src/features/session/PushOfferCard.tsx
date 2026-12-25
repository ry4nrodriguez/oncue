/**
 * The box under the agent's reply that offers the push (record 07): one
 * question, and Yes or Not now. Yes is
 * the person's own Push, so it needs no setting and obeys the same rules as
 * the rail's button.
 */

import {
  type CommandOutcome,
  dismissOffer,
  gitButtonStates,
  offerDismissed,
  type PushOffer,
} from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import type { SessionView } from "@oncue/protocol";
import { useState } from "react";
import { browserStorage } from "@/lib/platform";
import { cn } from "@/lib/utils";

const BUTTON =
  "inline-flex h-7 items-center justify-center rounded-md border border-border px-3 text-[12px] transition-colors disabled:cursor-default disabled:opacity-50";

export function PushOfferCard({
  view,
  offer,
  existingBranch,
  onAccept,
}: {
  view: SessionView;
  offer: PushOffer;
  existingBranch: boolean;
  /** Sends the person's own push, with the pull request when the offer had one. */
  onAccept: (openPullRequest: boolean, pushAnyway: boolean) => Promise<CommandOutcome | null>;
}) {
  const [dismissed, setDismissed] = useState(() => offerDismissed(browserStorage, offer.runId));
  const action = useCommandAction(`${offer.runId}:${view.git.pushes.size}`);
  const states = gitButtonStates(view, { existingBranch });
  const question = offer.openPullRequest
    ? "Push this work and open a draft pull request?"
    : "Push this work to the branch?";
  if (dismissed) {
    return (
      <p className="mt-1 mb-3 text-[12px] text-faint" data-testid="push-offer-dismissed">
        Not pushed. Push from the session details when you want to.
      </p>
    );
  }
  return (
    <section
      aria-label="The agent offers to push"
      data-testid="push-offer"
      className="mt-1 mb-3 rounded-xl border border-border bg-surface px-3.5 py-3"
    >
      <p className="font-medium text-[13px] text-text">{question}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="push-offer-yes"
          disabled={states.pushOff !== null || action.busy}
          aria-busy={action.busy}
          onClick={() => void action.run(() => onAccept(offer.openPullRequest, false))}
          className={cn(
            BUTTON,
            "border-transparent bg-text font-medium text-canvas enabled:hover:opacity-90",
          )}
        >
          {offer.openPullRequest ? "Yes, push and open it" : "Yes, push"}
        </button>
        <button
          type="button"
          data-testid="push-offer-no"
          onClick={() => {
            dismissOffer(browserStorage, offer.runId);
            setDismissed(true);
          }}
          className={cn(BUTTON, "text-text hover:bg-hover")}
        >
          Not now
        </button>
      </div>
      {states.pushOff === null ? null : (
        <p className="mt-2 text-[12px] text-faint" data-testid="push-offer-off">
          {states.pushOff}
        </p>
      )}
      {action.problem === null ? null : (
        <p role="status" className="mt-2 text-[12px] text-danger" data-testid="push-offer-problem">
          {action.problem}
        </p>
      )}
    </section>
  );
}
