/**
 * The session's spending limit (record 06, "Spending limit"). At the limit the
 * object pauses the run and stops its sandbox; this card above the composer
 * offers to continue with a fixed amount more, or to stop the run. Past the
 * warning a quiet notice says so once. Every amount is the object's.
 */

import { type AnswerHandler, SPENDING_WORDS, type SpendingPause } from "@oncue/client";
import { useCommandAction } from "@oncue/client/react";
import { useId, useState } from "react";
import { ActionRow, DecisionCard } from "@/components/decision/DecisionCard";

export type SpendingChoice = "continue" | "stop";

export function SpendingCard({
  pause,
  onChoose,
}: {
  pause: SpendingPause;
  onChoose?: AnswerHandler<SpendingChoice> | undefined;
}) {
  const titleId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const action = useCommandAction(pause.runId);
  const title = <span data-testid="spending-title">{SPENDING_WORDS.title}</span>;
  const choose = (choice: SpendingChoice) => {
    if (onChoose !== undefined) {
      void action.run(() => onChoose(choice));
    }
  };
  return (
    <DecisionCard
      testId="spending-card"
      titleId={titleId}
      title={title}
      collapsed={collapsed}
      collapsedLabel={title}
      onToggleCollapsed={() => setCollapsed(!collapsed)}
    >
      <div className="flex flex-col gap-1 pb-2">
        <p
          data-testid="spending-detail"
          className="break-words px-2 text-[12.5px] text-muted-foreground"
        >
          {pause.detail}
        </p>
        {onChoose === undefined ? null : (
          <div aria-busy={action.busy} className="flex flex-col gap-1">
            <ActionRow
              index={1}
              label={SPENDING_WORDS.continue}
              description="Resumes the run on a new sandbox where it left off."
              disabled={action.busy}
              onClick={() => choose("continue")}
              testId="spending-continue"
            />
            <ActionRow
              index={2}
              label={SPENDING_WORDS.stop}
              description="Ends the run here, as Stop run does."
              disabled={action.busy}
              onClick={() => choose("stop")}
              testId="spending-stop"
            />
          </div>
        )}
        {action.problem === null ? null : (
          <p
            role="status"
            data-testid="spending-problem"
            className="px-2 pt-1 text-[12px] text-danger"
          >
            {action.problem}
          </p>
        )}
      </div>
    </DecisionCard>
  );
}

/** The quiet line past the warning, above the composer. */
export function SpendingNotice({ text }: { text: string }) {
  return (
    <p
      role="status"
      data-testid="spending-notice"
      className="mb-2 px-1 text-[12.5px] text-caution"
      title={SPENDING_WORDS.modalNote}
    >
      {text}
    </p>
  );
}
