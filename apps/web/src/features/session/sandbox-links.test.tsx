import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { isSandboxLocalUrl, replyUrlTransform } from "./sandbox-links";

afterEach(cleanup);

describe("isSandboxLocalUrl", () => {
  it.each([
    "http://127.0.0.1:4321",
    "http://127.0.0.1:4321/docs/",
    "http://localhost:3000",
    "https://localhost/",
    "http://0.0.0.0:8080",
    "http://[::1]:5173/",
    "http://app.localhost:3000/",
    "HTTP://LOCALHOST:3000",
  ])("is true for %s", (url) => {
    expect(isSandboxLocalUrl(url)).toBe(true);
  });

  it.each([
    "https://example.com",
    "https://127.0.0.1.example.com/",
    "https://localhost.example.com/",
    "http://10.0.0.5:3000",
    "ftp://localhost/file",
    "mailto:someone@localhost",
    "/docs/getting-started",
    "not a url",
    "",
  ])("is false for %s", (url) => {
    expect(isSandboxLocalUrl(url)).toBe(false);
  });
});

describe("a reply's links", () => {
  it("keeps a loopback address as text and gives it nowhere to go", () => {
    render(
      <MessageResponse urlTransform={replyUrlTransform}>
        {
          "The site is at http://127.0.0.1:4321 and the docs are at [the docs](https://example.com/docs)."
        }
      </MessageResponse>,
    );
    // The address is still readable.
    expect(document.body.textContent).toContain("http://127.0.0.1:4321");
    // Nothing on the page links to the loopback address.
    const targets = [...document.querySelectorAll("a, button")].map(
      (element) => element.getAttribute("href") ?? element.getAttribute("data-href") ?? "",
    );
    expect(targets.some((target) => target.includes("127.0.0.1"))).toBe(false);
    // An ordinary link is untouched.
    expect(screen.getByText("the docs")).toBeTruthy();
  });

  it("does the same for a named link to localhost", () => {
    render(
      <MessageResponse urlTransform={replyUrlTransform}>
        {"Open [the app](http://localhost:3000/) to see it."}
      </MessageResponse>,
    );
    expect(document.body.textContent).toContain("the app");
    expect(document.querySelector('[href*="localhost"]')).toBeNull();
  });
});
