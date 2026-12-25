import { render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { CodeBlock } from "./code-block";
import { Conversation, ConversationContent } from "./conversation";
import { Message, MessageContent, MessageResponse } from "./message";

// Smoke coverage for the vendored AI Elements source, which record 24 treats as maintained source.
describe("ai elements", () => {
  beforeAll(() => {
    // `conversation` uses use-stick-to-bottom, which needs ResizeObserver; jsdom lacks it.
    if (!("ResizeObserver" in globalThis)) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    // A growing fence is kept scrolled to its newest line; jsdom has no `scrollTo`.
    if (!("scrollTo" in Element.prototype)) {
      Object.defineProperty(Element.prototype, "scrollTo", { value: () => {}, writable: true });
    }
  });

  it("renders a conversation with its content", () => {
    render(
      <Conversation>
        <ConversationContent>
          <p>No messages</p>
        </ConversationContent>
      </Conversation>,
    );
    expect(screen.getByText("No messages")).toBeTruthy();
  });

  it("renders a message", () => {
    render(
      <Message from="assistant">
        <MessageContent>Backoff is in.</MessageContent>
      </Message>,
    );
    expect(screen.getByText("Backoff is in.")).toBeTruthy();
  });

  it("renders a code block", async () => {
    // shiki highlights asynchronously, so the first paint is empty.
    const { container } = render(<CodeBlock code="const budget = 5;" language="ts" />);
    await waitFor(() => expect(container.textContent).toContain("const budget = 5;"));
  });

  it("renders a user message's markdown response", () => {
    render(
      <Message from="user">
        <MessageContent>
          <MessageResponse>Add a retry budget.</MessageResponse>
        </MessageContent>
      </Message>,
    );
    expect(screen.getByText("Add a retry budget.")).toBeTruthy();
  });

  // What `styles/answer.css` draws an answer by: the class on the root and the
  // renderer's own mark on each element. `e2e/answer.spec.ts` checks the look.
  it("marks an answer and each element of it for the answer stylesheet", () => {
    const { container } = render(
      <MessageResponse>
        {[
          "## Plan",
          "",
          "Edit `apps/web/src/main.tsx` and **ship** it. See [the pull request](https://example.com/pr/1).",
          "",
          "- one",
          "- two",
          "",
          "1. first",
          "",
          "> a quote",
          "",
          "---",
          "",
          "| Job | Result |",
          "| --- | --- |",
          "| check | passed |",
        ].join("\n")}
      </MessageResponse>,
    );
    const answer = container.querySelector(".answer");
    expect(answer).not.toBeNull();
    const marks = [
      "heading-2",
      "inline-code",
      "strong",
      "link",
      "unordered-list",
      "ordered-list",
      "list-item",
      "blockquote",
      "horizontal-rule",
      "table-wrapper",
      "table",
      "table-header-cell",
      "table-cell",
    ];
    for (const mark of marks) {
      expect(answer?.querySelector(`[data-streamdown="${mark}"]`), mark).not.toBeNull();
    }
    expect(answer?.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe(
      "apps/web/src/main.tsx",
    );
  });

  it("names a task item's box by its state, and keeps a caller's own parts", () => {
    const { container } = render(
      <MessageResponse components={{ hr: () => <hr data-testid="mine" /> }}>
        {["- [x] built", "- [ ] not yet", "", "---"].join("\n")}
      </MessageResponse>,
    );
    const boxes = [...container.querySelectorAll('input[type="checkbox"]')];
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual(["Done", "Not done"]);
    // Read, never ticked.
    expect(boxes.every((box) => (box as HTMLInputElement).disabled)).toBe(true);
    expect(screen.getByTestId("mine")).toBeTruthy();
  });

  it("keeps a caller's class beside the answer's own", () => {
    const { container } = render(<MessageResponse className="mine">Hello.</MessageResponse>);
    expect(container.querySelector(".answer.mine")).not.toBeNull();
  });

  it("gives a fence Copy alone, no line numbers, and no toolbar on a table", async () => {
    const { container } = render(
      <MessageResponse>
        {["```ts", "const budget = 5;", "```", "", "| a | b |", "| - | - |", "| 1 | 2 |"].join(
          "\n",
        )}
      </MessageResponse>,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-streamdown="code-block"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-streamdown="code-block-copy-button"]')).not.toBeNull();
    expect(container.querySelector('[data-streamdown="code-block-download-button"]')).toBeNull();
    expect(container.querySelector('[data-streamdown="code-block-header"]')?.textContent).toBe(
      "ts",
    );
    // A numbered line would carry a counter; the code is the only text.
    const body = container.querySelector('[data-streamdown="code-block-body"]');
    expect(body?.textContent?.trim()).toBe("const budget = 5;");
    expect(body?.querySelector('[class*="counter"]')).toBeNull();
    expect(container.querySelector('[data-streamdown="table-wrapper"] button')).toBeNull();
  });

  it("colours a fence once its grammar has loaded", async () => {
    const { container } = render(
      <MessageResponse>{["```ts", "const coloured = 1;", "```"].join("\n")}</MessageResponse>,
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-streamdown="code-block-body"] span[style*="--shiki-dark"]'),
      ).not.toBeNull(),
    );
    expect(container.querySelector('[data-streamdown="code-block-body"]')?.textContent).toContain(
      "const coloured = 1;",
    );
  });

  it("leaves a fence plain while the answer still grows, and colours it once it stops", async () => {
    const text = ["```ts", "const growing = 1;", "```"].join("\n");
    const { container, rerender } = render(<MessageResponse isAnimating>{text}</MessageResponse>);
    const coloured = () =>
      container.querySelector('[data-streamdown="code-block-body"] span[style*="--shiki-dark"]');
    await waitFor(() =>
      expect(container.querySelector('[data-streamdown="code-block-body"]')?.textContent).toContain(
        "const growing = 1;",
      ),
    );
    // Long enough for a highlight to have landed, had one been asked for.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(coloured()).toBeNull();

    // The same words, no longer growing: drawn again, and coloured.
    rerender(<MessageResponse>{text}</MessageResponse>);
    await waitFor(() => expect(coloured()).not.toBeNull());
  });

  it("renders code block children beside the highlighted code", async () => {
    const { container } = render(
      <CodeBlock code="ok" language="ts">
        <span>Copy</span>
      </CodeBlock>,
    );
    expect(screen.getByText("Copy")).toBeTruthy();
    await waitFor(() => expect(container.textContent).toContain("ok"));
  });
});
