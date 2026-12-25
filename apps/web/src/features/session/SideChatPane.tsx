/**
 * The side panel's Side chat (record 13, "Side chat"): questions about the
 * session, answered by its model from what the session recorded. Nothing here
 * reaches the agent; "Use in message" only adds text to the main composer's
 * draft. Answers are drawn from untrusted session content, so an image in one
 * is shown as its words and never fetched.
 */
import { sideAnswerFooter, sideAnswerNote } from "@oncue/client";
import type { SideChatControls } from "@oncue/client/react";
import type { SideMessageView } from "@oncue/protocol";
import { ChevronDown, CornerDownLeft, Info, Square, Trash2, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { UrlTransform } from "streamdown";
import { MessageResponse } from "@/components/ai-elements/message";
import { DANGER_ACTION, NEUTRAL_BUTTON, ROW_ACTION } from "@/components/ui/button-classes";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { CopyResponse } from "./CopyResponse";
import { replyUrlTransform } from "./sandbox-links";

export type SideChatPaneProps = {
  readonly sessionId: string;
  readonly controls: SideChatControls;
  /** An archived session's chats can be read, not continued. */
  readonly archived: boolean;
  /** Adds an answer to the main composer's draft; absent where nothing can be sent. */
  readonly onUseInMessage?: ((text: string) => void) | undefined;
  /** Text "Ask about this" quoted into the next question; null when none waits. */
  readonly quote: string | null;
  readonly onClearQuote: () => void;
  /** Changes each time the keyboard shortcut asks for the field; 0 until it first does. */
  readonly focusRequest?: number | undefined;
};

/** The one line above the field: what the side chat reads, and that the agent never sees it. */
export const SIDE_CHAT_LINE = "Side chat can read this session. Nothing here reaches the agent.";

/** What an answer costs, kept on the line's tooltip. */
export const SIDE_CHAT_COST =
  "Answers come from what the session recorded, using the session's model at its lowest effort. Their tokens count in the session's cost.";

export const SIDE_CHAT_ARCHIVED =
  "This session is archived. Its side chats can be read, not continued.";

/** Images in an answer keep their words and lose their address, so nothing is fetched. */
const answerUrlTransform: UrlTransform = (url, key, node) =>
  key === "src" ? null : replyUrlTransform(url, key, node);

const ANSWER_COMPONENTS = {
  img: ({ alt }: { alt?: string | undefined }) => (
    <span data-testid="side-image-words" className="text-muted-foreground">
      {alt === undefined || alt === "" ? "[image]" : `[image: ${alt}]`}
    </span>
  ),
};

function draftKey(sessionId: string, chatId: number | null): string {
  return `oncue:side-draft:${sessionId}:${chatId ?? "new"}`;
}

/** The draft kept per chat, since only the active pane stays mounted; storage may be refused. */
function loadSideDraft(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function saveSideDraft(key: string, text: string): void {
  try {
    if (text === "") {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, text);
    }
  } catch {
    // The draft stays in memory.
  }
}

function SideMessage({
  message,
  onUseInMessage,
}: {
  message: SideMessageView;
  onUseInMessage: ((text: string) => void) | undefined;
}) {
  if (message.role === "user") {
    return (
      <div className="flex justify-end" data-testid="side-question">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-secondary px-3 py-2 text-[14px] text-text">
          {message.text}
        </div>
      </div>
    );
  }
  const note = sideAnswerNote(message);
  const footer = sideAnswerFooter(message);
  const answering = message.state === "answering";
  return (
    <div data-testid="side-answer" data-state={message.state} className="flex flex-col gap-1">
      {message.text === "" && answering ? (
        <p className="text-[13px] text-muted-foreground">Reading the session…</p>
      ) : (
        <div className="text-[14px]">
          <MessageResponse
            urlTransform={answerUrlTransform}
            components={ANSWER_COMPONENTS}
            isAnimating={answering}
          >
            {message.text}
          </MessageResponse>
        </div>
      )}
      {note === null ? null : (
        <p className="text-[12px] text-muted-foreground" data-testid="side-answer-note">
          {note}
        </p>
      )}
      {answering || message.text === "" ? null : (
        <div className="flex items-center gap-1">
          <CopyResponse text={message.text} />
          {onUseInMessage === undefined ? null : (
            <button
              type="button"
              data-testid="side-use-in-message"
              onClick={() => onUseInMessage(message.text)}
              className={ROW_ACTION}
            >
              Use in message
            </button>
          )}
        </div>
      )}
      {footer === null ? null : (
        <p className="text-[11px] text-faint" data-testid="side-answer-footer">
          {footer}
        </p>
      )}
    </div>
  );
}

export function SideChatPane({
  sessionId,
  controls,
  archived,
  onUseInMessage,
  quote,
  onClearQuote,
  focusRequest = 0,
}: SideChatPaneProps) {
  const { state, openChatId, error } = controls;
  const key = draftKey(sessionId, openChatId);
  const [draft, setDraftState] = useState(() => loadSideDraft(key));
  const [asking, setAsking] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const end = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraftState(loadSideDraft(key));
  }, [key]);

  useEffect(() => {
    if (quote !== null) {
      field.current?.focus();
    }
  }, [quote]);

  // On mount too, since the shortcut may be what opened the pane.
  useEffect(() => {
    if (focusRequest > 0) {
      field.current?.focus();
    }
  }, [focusRequest]);

  const messages = openChatId === null ? [] : (state.open?.messages ?? []);
  const lastText = messages.at(-1)?.text;
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows each new message and each new piece of text
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [messages.length, lastText]);

  const setDraft = (text: string) => {
    setDraftState(text);
    saveSideDraft(key, text);
  };

  const openChat = state.open !== null && state.open.chat.chatId === openChatId ? state.open : null;
  const answering = openChat?.chat.answering === true;
  const canAsk = !archived && !asking && !answering && draft.trim() !== "";

  const ask = async (text: string) => {
    if (archived || asking || text.trim() === "") {
      return;
    }
    setAsking(true);
    const taken = await controls.ask(text, quote ?? undefined);
    setAsking(false);
    if (taken) {
      // The draft belonged to the chat it was typed in, which may now have its number.
      saveSideDraft(key, "");
      setDraftState("");
      onClearQuote();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void ask(draft);
    }
  };

  const title = openChat?.chat.title ?? "Earlier chats";
  const chats = state.chats ?? [];
  // A new chat starts from the panel's own add menu, so with no chat saved there is no bar.
  const showsBar = chats.length > 0 || openChat !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="panel-side-chat">
      <div
        className={cn(
          "h-10 shrink-0 items-center gap-1 border-border border-b px-3",
          showsBar ? "flex" : "hidden",
        )}
      >
        <DropdownMenu>
          <DropdownMenuTrigger
            data-testid="side-chat-switch"
            className="flex min-w-0 items-center gap-1 rounded-md px-2 py-1 text-[13px] text-text hover:bg-hover"
          >
            <span className="truncate">{title}</span>
            <ChevronDown className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={6}
            className="min-w-[220px] border-border bg-popover p-1 shadow-xl"
          >
            {chats.map((chat) => (
              <DropdownMenuItem
                key={chat.chatId}
                onClick={() => controls.open(chat.chatId)}
                className="text-[13px] data-[highlighted]:bg-hover"
              >
                <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                {chat.answering ? (
                  <span className="ml-2 text-[11px] text-muted-foreground">Answering</span>
                ) : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        {openChat === null ? null : (
          <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
            <button
              type="button"
              aria-label="Delete this side chat"
              data-testid="side-chat-delete"
              onClick={() => setConfirmDelete(true)}
              className="flex size-7 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-text"
            >
              <Trash2 className="size-4" aria-hidden="true" />
            </button>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Delete this side chat?</DialogTitle>
                <DialogDescription>
                  Its questions and answers are removed. The session is not changed.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose className={NEUTRAL_BUTTON}>Keep it</DialogClose>
                <button
                  type="button"
                  data-testid="side-chat-delete-confirm"
                  className={DANGER_ACTION}
                  onClick={() => {
                    setConfirmDelete(false);
                    void controls.remove(openChat.chat.chatId);
                  }}
                >
                  Delete
                </button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>

      {/* Empty until a question is asked: the field below is the whole invitation. */}
      <div
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3"
        data-testid={messages.length === 0 ? "side-chat-empty" : undefined}
      >
        {messages.map((message) => (
          <SideMessage
            key={message.messageId}
            message={message}
            onUseInMessage={archived ? undefined : onUseInMessage}
          />
        ))}
        <div ref={end} />
      </div>

      {error === null ? null : (
        <div
          role="alert"
          data-testid="side-chat-error"
          className="mx-3 mb-2 flex items-start gap-2 rounded-md border border-border px-3 py-2 text-[12px] text-text"
        >
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={controls.dismissError}
            className="text-faint hover:text-text"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="flex shrink-0 flex-col gap-2 p-3">
        <p
          data-testid="side-chat-notice"
          title={archived ? undefined : SIDE_CHAT_COST}
          className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-[12.5px] text-muted-foreground"
        >
          <Info className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
          <span className="min-w-0 flex-1">{archived ? SIDE_CHAT_ARCHIVED : SIDE_CHAT_LINE}</span>
        </p>
        {archived ? null : (
          <>
            {quote === null ? null : (
              <div
                data-testid="side-chat-quote"
                className="flex items-start gap-2 rounded-md border-border border-l-2 bg-hover px-2 py-1 text-[12px] text-muted-foreground"
              >
                <span className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap">{quote}</span>
                <button
                  type="button"
                  aria-label="Remove the quote"
                  onClick={onClearQuote}
                  className="text-faint hover:text-text"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
            <div className="flex items-end gap-2 rounded-lg border border-border bg-hover px-3 py-2 focus-within:border-text/30">
              <textarea
                ref={field}
                aria-label="Ask about this session"
                data-testid="side-chat-field"
                rows={1}
                value={draft}
                placeholder="Ask a quick question…"
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={onKeyDown}
                className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent text-[14px] text-text outline-none placeholder:text-faint"
              />
              {answering ? (
                <button
                  type="button"
                  aria-label="Stop the answer"
                  data-testid="side-chat-stop"
                  onClick={() => void controls.stop()}
                  className="flex size-6 shrink-0 items-center justify-center rounded-md text-text hover:bg-hover-strong"
                >
                  <Square className="size-3.5" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Ask"
                  data-testid="side-chat-ask"
                  disabled={!canAsk}
                  onClick={() => void ask(draft)}
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-md transition-colors",
                    canAsk ? "text-text hover:bg-hover-strong" : "text-faint",
                  )}
                >
                  <CornerDownLeft className="size-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
