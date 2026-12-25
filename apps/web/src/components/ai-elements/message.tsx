// Derived from Vercel AI Elements (Copyright 2023 Vercel, Inc., Apache License 2.0)
// and changed for OnCue; see THIRD_PARTY_NOTICES.md at the repository root.
"use client";

import type { ComponentProps, HTMLAttributes } from "react";
import { memo } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";
import { answerHighlighter } from "./answer-highlighter";
import type { UIMessage } from "./types";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full max-w-[95%] flex-col gap-2",
      from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
      className,
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({ children, className, ...props }: MessageContentProps) => (
  <div
    className={cn(
      // The composer's size and leading, so what is read matches what is typed.
      "flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-[15px] leading-6",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-lg group-[.is-user]:bg-secondary group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground",
      "group-[.is-assistant]:text-foreground",
      className,
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

const HIGHLIGHT = { code: answerHighlighter };

/**
 * A task item's box is read, never ticked. Markdown gives it no label, so a
 * screen reader would announce a nameless control; its state is its name.
 */
function TaskBox({ node: _node, ...props }: ComponentProps<"input"> & { node?: unknown }) {
  if (props.type !== "checkbox") {
    return <input {...props} />;
  }
  return <input {...props} aria-label={props.checked === true ? "Done" : "Not done"} />;
}

const PARTS = { input: TaskBox };

// A table in an answer is read, not exported, so it has no toolbar; a fence
// keeps Copy alone (record 13, "Answers").
const CONTROLS = { table: false, mermaid: false, code: { copy: true, download: false } };

/**
 * An agent's Markdown. `answer` is the class `styles/answer.css` draws every
 * element of it under. While the text still grows (`isAnimating`), a fence is
 * left plain: colouring it again at every new word would cost more each time.
 */
export const MessageResponse = memo(
  ({ className, components, isAnimating = false, ...props }: MessageResponseProps) => (
    <Streamdown
      className={cn("answer size-full", className)}
      components={components === undefined ? PARTS : { ...PARTS, ...components }}
      controls={CONTROLS}
      isAnimating={isAnimating}
      lineNumbers={false}
      // A table shows whole; the renderer would otherwise scroll it in a short box.
      tableMaxHeight="none"
      {...(isAnimating ? {} : { plugins: HIGHLIGHT })}
      {...props}
    />
  ),
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children && prevProps.isAnimating === nextProps.isAnimating,
);

MessageResponse.displayName = "MessageResponse";
