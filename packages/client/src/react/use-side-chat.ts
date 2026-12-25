import type {
  SideAsked,
  SideChatDetail,
  SideChatList,
  SideFrame,
  SideQuestion,
} from "@oncue/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SideChannel } from "../commands";
import {
  applySideFrame,
  EMPTY_SIDE_CHATS,
  type SideCallResult,
  type SideChatState,
  sideCallFailureCopy,
  withChatRead,
} from "../side-chat";

/** The calls a side chat makes, each made by the app with its own transport. */
export type SideChatTransport = {
  readonly list: () => Promise<SideCallResult<SideChatList>>;
  readonly read: (chatId: number) => Promise<SideCallResult<SideChatDetail>>;
  readonly ask: (
    chatId: number | null,
    question: SideQuestion,
  ) => Promise<SideCallResult<SideAsked>>;
  readonly stop: (chatId: number) => Promise<SideCallResult<null>>;
  readonly remove: (chatId: number) => Promise<SideCallResult<null>>;
};

export type SideChatControls = {
  readonly state: SideChatState;
  /** The chat shown, or null for a new one whose first question is not asked yet. */
  readonly openChatId: number | null;
  /** What the last call that failed came to, in the person's words. */
  readonly error: string | null;
  readonly open: (chatId: number | null) => void;
  /** Asks in the open chat, or starts one. True when the question was taken; the caller keeps its draft otherwise. */
  readonly ask: (text: string, quote?: string) => Promise<boolean>;
  readonly stop: () => Promise<void>;
  readonly remove: (chatId: number) => Promise<void>;
  readonly dismissError: () => void;
};

type Attempt = { readonly key: string; readonly messageId: string };

/**
 * A session's side chats for one screen. It reads the list on every new
 * socket, follows the socket's side frames, and reads the open chat again
 * whenever a frame shows text it never had.
 */
export function useSideChat(
  side: SideChannel,
  transport: SideChatTransport,
  newMessageId: () => string,
  initialChatId: number | null = null,
  /** False until the person first opens a side chat, so a screen that never does costs no request. */
  enabled = true,
): SideChatControls {
  const [state, setState] = useState<SideChatState>(EMPTY_SIDE_CHATS);
  const [openChatId, setOpenChatId] = useState<number | null>(initialChatId);
  const [error, setError] = useState<string | null>(null);
  // Refs, so callbacks stay stable and a late answer for another chat is dropped.
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const idRef = useRef(newMessageId);
  idRef.current = newMessageId;
  const openRef = useRef(openChatId);
  openRef.current = openChatId;
  // A question that could not be sent keeps its id, so sending it again is answered once.
  const attempt = useRef<Attempt | null>(null);

  const report = useCallback((result: SideCallResult<unknown>): boolean => {
    const words = sideCallFailureCopy(result);
    if (words !== null) {
      setError(words);
    }
    return words === null;
  }, []);

  const readChat = useCallback(
    async (chatId: number) => {
      const result = await transportRef.current.read(chatId);
      if (openRef.current !== chatId) {
        return;
      }
      if (result.kind === "ok") {
        setState((current) => withChatRead(current, result.value));
        return;
      }
      if (result.kind === "not_found") {
        setOpenChatId(null);
        openRef.current = null;
        setState((current) => ({ ...current, open: null, stale: false }));
      }
      report(result);
    },
    [report],
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }
    return side.subscribe((frame: SideFrame) =>
      setState((current) => applySideFrame(current, frame)),
    );
  }, [side, enabled]);

  // Every new socket: the frames missed while none was open are read whole.
  useEffect(() => {
    void side.epoch;
    if (!enabled) {
      return;
    }
    let cancelled = false;
    void transportRef.current.list().then((result) => {
      if (cancelled) {
        return;
      }
      if (result.kind === "ok") {
        setState((current) => ({ ...current, chats: result.value.chats }));
      } else {
        report(result);
      }
    });
    if (openRef.current !== null) {
      void readChat(openRef.current);
    }
    return () => {
      cancelled = true;
    };
  }, [side.epoch, enabled, readChat, report]);

  useEffect(() => {
    if (state.stale && openChatId !== null) {
      void readChat(openChatId);
    }
  }, [state.stale, openChatId, readChat]);

  const open = useCallback(
    (chatId: number | null) => {
      setOpenChatId(chatId);
      openRef.current = chatId;
      setError(null);
      setState((current) => ({
        ...current,
        open: current.open?.chat.chatId === chatId ? current.open : null,
        stale: false,
      }));
      if (chatId !== null) {
        void readChat(chatId);
      }
    },
    [readChat],
  );

  const ask = useCallback(
    async (text: string, quote?: string): Promise<boolean> => {
      const chatId = openRef.current;
      const key = JSON.stringify([chatId, text, quote ?? null]);
      const messageId = attempt.current?.key === key ? attempt.current.messageId : idRef.current();
      attempt.current = { key, messageId };
      setError(null);
      const result = await transportRef.current.ask(chatId, {
        messageId,
        text,
        ...(quote === undefined || quote.trim() === "" ? {} : { quote }),
      } as SideQuestion);
      if (result.kind === "unreachable") {
        report(result);
        return false;
      }
      attempt.current = null;
      if (result.kind !== "ok") {
        report(result);
        return false;
      }
      if (openRef.current === chatId) {
        setOpenChatId(result.value.chatId);
        openRef.current = result.value.chatId;
      }
      // The frames that started the chat may have come before it was open here.
      await readChat(result.value.chatId);
      return true;
    },
    [readChat, report],
  );

  const stop = useCallback(async () => {
    const chatId = openRef.current;
    if (chatId !== null) {
      report(await transportRef.current.stop(chatId));
    }
  }, [report]);

  const remove = useCallback(
    async (chatId: number) => {
      const result = await transportRef.current.remove(chatId);
      // A chat already gone is what deleting it asked for.
      if (result.kind !== "not_found" && !report(result)) {
        return;
      }
      setState((current) =>
        applySideFrame(current, { type: "side.chat", chatId, change: "deleted" }),
      );
      if (openRef.current === chatId) {
        setOpenChatId(null);
        openRef.current = null;
      }
    },
    [report],
  );

  const dismissError = useCallback(() => setError(null), []);

  return { state, openChatId, error, open, ask, stop, remove, dismissError };
}
