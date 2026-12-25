/**
 * The messages waiting for the next run (record 10), above the composer.
 * Each can be edited, removed, or sent now. The object decides every action
 * and answers with the whole list again, so this keeps no copy of its own
 * beyond an edit in progress and the last failure.
 */
import {
  heldSummary,
  type QueueActionResult,
  queueActionFailureCopy,
  SEND_NOW_DISMISSES_QUESTION,
} from "@oncue/client";
import type { HeldMessageView, QueueAction } from "@oncue/protocol";
import { Clock, Pencil, Send, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { queueAction as postQueueAction } from "@/lib/api/sessions";
import { cn } from "@/lib/utils";

export type QueueActionCall = (
  messageId: string,
  action: QueueAction,
  text?: string,
) => Promise<QueueActionResult>;

export type HeldMessagesProps = {
  sessionId: string;
  messages: readonly HeldMessageView[];
  /** Whether the run is asking a question, which Send now would dismiss. */
  questionOpen?: boolean;
  /** Archived sessions keep remove and nothing else. */
  archived?: boolean;
  /** Tests pass their own; absent, the Worker's route. */
  act?: QueueActionCall;
};

export function HeldMessages({
  sessionId,
  messages,
  questionOpen = false,
  archived = false,
  act,
}: HeldMessagesProps) {
  const call = useCallback<QueueActionCall>(
    (messageId, action, text) =>
      act === undefined
        ? postQueueAction(sessionId, messageId, action, text)
        : act(messageId, action, text),
    [act, sessionId],
  );
  const [editing, setEditing] = useState<{ messageId: string; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const run = useCallback(
    async (messageId: string, action: QueueAction, text?: string) => {
      setBusy(messageId);
      setFailure(null);
      try {
        const result = await call(messageId, action, text);
        setFailure(queueActionFailureCopy(result));
        if (result.kind === "done" && action === "edit") {
          setEditing(null);
        }
      } finally {
        setBusy(null);
      }
    },
    [call],
  );

  if (messages.length === 0) {
    return null;
  }
  return (
    <section
      aria-label="Messages for the next run"
      data-testid="held-messages"
      className="mb-2 rounded-xl border border-border bg-surface px-3 py-2 text-[13px]"
    >
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <Clock className="size-3.5" aria-hidden="true" />
        {heldSummary(messages.length)}
      </p>
      <ol className="mt-1.5 space-y-1.5">
        {messages.map((message) => {
          const isEditing = editing?.messageId === message.messageId;
          const pending = busy === message.messageId;
          return (
            <li
              key={message.messageId}
              data-testid="held-message"
              data-message-id={message.messageId}
              className="flex items-start gap-2"
            >
              {isEditing ? (
                <form
                  className="flex flex-1 flex-col gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (editing.text.trim() !== "") {
                      void run(message.messageId, "edit", editing.text);
                    }
                  }}
                >
                  <textarea
                    aria-label="Edit the waiting message"
                    value={editing.text}
                    readOnly={pending}
                    onChange={(event) =>
                      setEditing({ messageId: message.messageId, text: event.target.value })
                    }
                    rows={2}
                    className="w-full resize-none rounded-lg border border-border bg-canvas px-2 py-1 text-[13px] outline-none"
                  />
                  <div className="flex gap-1.5">
                    <button
                      type="submit"
                      disabled={pending || editing.text.trim() === ""}
                      className="rounded-md bg-text px-2 py-0.5 text-canvas disabled:opacity-60"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="rounded-md px-2 py-0.5 text-muted-foreground hover:bg-hover"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <p
                    className="line-clamp-3 flex-1 whitespace-pre-wrap break-words text-text"
                    data-testid="held-message-text"
                  >
                    {message.text}
                    {message.attachments.length > 0 ? (
                      <span className="ml-1 text-muted-foreground">
                        ({message.attachments.length}{" "}
                        {message.attachments.length === 1 ? "file" : "files"})
                      </span>
                    ) : null}
                  </p>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {archived ? null : (
                      <>
                        <IconButton
                          label="Edit"
                          disabled={pending}
                          onClick={() =>
                            setEditing({ messageId: message.messageId, text: message.text })
                          }
                        >
                          <Pencil className="size-3.5" aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          label="Send now"
                          title={questionOpen ? SEND_NOW_DISMISSES_QUESTION : undefined}
                          disabled={pending}
                          onClick={() => void run(message.messageId, "send_now")}
                        >
                          <Send className="size-3.5" aria-hidden="true" />
                        </IconButton>
                      </>
                    )}
                    <IconButton
                      label="Remove"
                      disabled={pending}
                      onClick={() => void run(message.messageId, "remove")}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </IconButton>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ol>
      {questionOpen && !archived ? (
        <p className="mt-1.5 text-[12px] text-muted-foreground" data-testid="held-question-note">
          {SEND_NOW_DISMISSES_QUESTION}
        </p>
      ) : null}
      {failure === null ? null : (
        <p role="alert" className="mt-1.5 text-[12px] text-danger" data-testid="held-failure">
          {failure}
        </p>
      )}
    </section>
  );
}

function IconButton({
  label,
  title,
  disabled,
  onClick,
  children,
}: {
  label: string;
  title?: string | undefined;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors",
        "hover:bg-hover hover:text-text disabled:opacity-60",
      )}
    >
      {children}
    </button>
  );
}
