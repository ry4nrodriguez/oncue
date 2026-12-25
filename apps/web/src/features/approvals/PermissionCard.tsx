/**
 * The agent's own permission ask (record 09, "Agent permissions"): a card
 * above the composer while it waits, and one folded line in the timeline once
 * it is settled. Every word on the card was written by the session object.
 * The card shows what is asked in full (the whole command or path), never cut,
 * so an allow is never given on part of it. A click sends the approval id,
 * the decision, and how far it reaches, which is only this card's own kind of
 * request; the object refuses a reach the card did not offer.
 */

import {
  type AnswerHandler,
  APPROVAL_WAIT_WORDS,
  approvalWait,
  NO_REPOSITORY_WAIT_WORDS,
} from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import type { ApprovalScope, ApprovalView, SessionView } from "@oncue/protocol";
import { Check, X } from "lucide-react";
import { type KeyboardEvent, useId, useState } from "react";
import { ActionRow, DecisionCard } from "@/components/decision/DecisionCard";
import {
  CATEGORY_LABEL,
  cardScopes,
  DENY_DESCRIPTION,
  isPermissionCategory,
  SCOPE_BUTTON,
  scopeDescription,
  settledLine,
} from "./approval-modes";

export interface PermissionAnswer {
  readonly approvalId: string;
  readonly decision: "approved" | "rejected";
  readonly scope?: ApprovalScope;
}

/**
 * The card for one ask. The screen keys it by the approval's id, so a new ask
 * never inherits the last one's state. Its buttons are off while an answer is
 * out and once it is accepted; an answer that did not leave, that the object
 * refused, or that got no reply in time gives them back and says why. It has
 * no deadline: it says whether the sandbox still holds the call, or stopped
 * and starts again on an answer.
 */
export function PermissionCard({
  view,
  approval,
  detail,
  hasRepository = true,
  onAnswer,
}: {
  view: SessionView;
  approval: ApprovalView;
  /** What is asked, whole (`askedDetail` in `@oncue/client`). */
  detail: { readonly text: string; readonly command: boolean };
  /** A session with no repository loses its files when the sandbox stops, so the card says so. */
  hasRepository?: boolean;
  onAnswer?: AnswerHandler<PermissionAnswer> | undefined;
}) {
  const titleId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const decision = useCommandAction(approval.approvalId);
  if (!isPermissionCategory(approval.category)) {
    return null;
  }
  const answer = (choice: PermissionAnswer["decision"], scope?: ApprovalScope) => {
    if (onAnswer === undefined) {
      return;
    }
    void decision.run(() =>
      onAnswer({
        approvalId: approval.approvalId,
        decision: choice,
        ...(scope === undefined ? {} : { scope }),
      }),
    );
  };
  const title = <span data-testid="permission-title">{approval.title}</span>;
  const wait = approvalWait(view, approval);
  // Each allow the card offers, then Deny: one press answers.
  const category = approval.category;
  const choices = [
    ...cardScopes(category).map((scope) => ({
      key: `allow-${scope}`,
      label: SCOPE_BUTTON[scope],
      description: scopeDescription(scope, category),
      act: () => answer("approved", scope),
    })),
    {
      key: "deny",
      label: "Deny",
      description: DENY_DESCRIPTION,
      act: () => answer("rejected"),
    },
  ];
  // A number answers only while focus is in the card and no modifier is held.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      collapsed ||
      decision.busy ||
      onAnswer === undefined ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return;
    }
    const choice = choices[Number(event.key) - 1];
    if (/^[1-9]$/.test(event.key) && choice !== undefined) {
      event.preventDefault();
      choice.act();
    }
  };
  return (
    <DecisionCard
      testId="permission-card"
      titleId={titleId}
      title={title}
      collapsed={collapsed}
      collapsedLabel={title}
      onToggleCollapsed={() => setCollapsed(!collapsed)}
      onKeyDown={onKeyDown}
    >
      <div data-category={approval.category} className="flex flex-col gap-1 pb-2">
        <pre
          data-testid="permission-detail"
          className="mx-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-hover px-2.5 py-2 font-mono text-[12px] text-text"
        >
          {detail.command ? `$ ${detail.text}` : detail.text}
        </pre>
        {approval.intendedAction === detail.text ? null : (
          <p
            data-testid="permission-intent"
            className="break-words px-2 text-[12.5px] text-muted-foreground"
          >
            {approval.intendedAction}
          </p>
        )}
        <p
          data-testid="permission-wait"
          data-wait={wait}
          className="px-2 pb-1.5 text-[12.5px] text-muted-foreground"
        >
          {CATEGORY_LABEL[approval.category]} · {APPROVAL_WAIT_WORDS[wait]}
        </p>
        {hasRepository ? null : (
          <p
            data-testid="permission-no-repository"
            className="px-2 pb-1.5 text-[12.5px] text-muted-foreground"
          >
            {NO_REPOSITORY_WAIT_WORDS[wait]}
          </p>
        )}
        {onAnswer === undefined ? null : (
          <div aria-busy={decision.busy} className="flex flex-col gap-1">
            {choices.map((choice, at) => (
              <ActionRow
                key={choice.key}
                index={at + 1}
                label={choice.label}
                description={choice.description}
                disabled={decision.busy}
                onClick={choice.act}
                testId={choice.key === "deny" ? "permission-deny" : `permission-${choice.key}`}
              />
            ))}
          </div>
        )}
        {decision.problem === null ? null : (
          <p
            role="status"
            data-testid="permission-problem"
            className="px-2 pt-1 text-[12px] text-danger"
          >
            {decision.problem}
          </p>
        )}
      </div>
    </DecisionCard>
  );
}

/** The timeline's folded line for a settled ask: what was asked and how it was answered. */
export function PermissionLine({ approval }: { approval: ApprovalView }) {
  if (!isPermissionCategory(approval.category) || approval.state === "requested") {
    return null;
  }
  const allowed = approval.state === "approved";
  const Mark = allowed ? Check : X;
  return (
    <p
      data-testid="row-permission"
      data-state={approval.state}
      className="my-1 flex min-w-0 items-start gap-2 text-[12.5px] text-muted-foreground"
    >
      <Mark className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{settledLine(approval)}</span>
    </p>
  );
}
