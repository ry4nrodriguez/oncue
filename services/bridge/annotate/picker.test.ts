// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_MARK } from "./core";
import { installPicker, type PageWindow, type Picker } from "./picker";

/** The previewed page: a frame inside the test's window, which plays OnCue's page. */
let frame: HTMLIFrameElement;
let page: PageWindow;
let picker: Picker;
let posted: Array<Record<string, unknown>>;
const parentOrigin = window.location.origin;

beforeEach(() => {
  frame = document.createElement("iframe");
  document.body.append(frame);
  page = frame.contentWindow as PageWindow;
  page.document.body.innerHTML =
    '<nav class="nav"><a href="#">Home</a><button id="go" type="button">Getting  started</button></nav>';
  posted = [];
  vi.spyOn(page.parent, "postMessage").mockImplementation((data: unknown, target?: unknown) => {
    expect(target).toBe(parentOrigin);
    posted.push(data as Record<string, unknown>);
  });
  picker = installPicker(page, parentOrigin) as Picker;
});

afterEach(() => {
  picker.destroy();
  frame.remove();
  vi.restoreAllMocks();
});

function tell(data: Record<string, unknown>, options: { source?: Window; origin?: string } = {}) {
  page.dispatchEvent(
    new page.MessageEvent("message", {
      data: { mark: MESSAGE_MARK, ...data },
      origin: options.origin ?? parentOrigin,
      source: options.source ?? page.parent,
    }),
  );
}

function layerOn(): boolean {
  return (picker.root.querySelector(".layer") as HTMLElement).dataset.on === "true";
}

function pins(): string[] {
  return [...picker.root.querySelectorAll(".pin")].map((pin) => pin.textContent ?? "");
}

function bubbleInput(): HTMLInputElement | null {
  return picker.root.querySelector(".bubble input");
}

function clickPage(target: Element, detail = 1): void {
  target.dispatchEvent(
    new page.MouseEvent("click", { bubbles: true, composed: true, detail, clientX: 5, clientY: 6 }),
  );
}

function press(target: Element, key: string): void {
  target.dispatchEvent(new page.KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
}

function lastPosted(): Record<string, unknown> | undefined {
  return posted.at(-1);
}

describe("the picker", () => {
  it("is not installed in a page nobody frames", () => {
    expect(installPicker(window as PageWindow, parentOrigin)).toBeNull();
  });

  it("says it is ready, and does nothing until OnCue's page turns it on", () => {
    expect(posted).toEqual([{ mark: MESSAGE_MARK, type: "ready" }]);
    const clicked = vi.fn();
    page.document.getElementById("go")?.addEventListener("click", clicked);
    clickPage(page.document.getElementById("go") as Element);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(pins()).toEqual([]);
  });

  it("listens only to OnCue's own page and only to well-formed messages", () => {
    tell({ type: "mode", on: true }, { origin: "https://evil.example" });
    tell({ type: "mode", on: true }, { source: page });
    tell({ type: "mode", on: "yes" });
    expect(layerOn()).toBe(false);
    tell({ type: "mode", on: true });
    expect(layerOn()).toBe(true);
    tell({ type: "mode", on: true });
    expect(layerOn()).toBe(true);
  });

  it("wears OnCue's theme: dark until told, then whichever the mode message names", () => {
    const layer = picker.root.querySelector(".layer") as HTMLElement;
    tell({ type: "mode", on: true });
    expect(layer.dataset.theme).toBeUndefined();
    tell({ type: "mode", on: true, theme: "light" });
    expect(layer.dataset.theme).toBe("light");
    // A mode message with no theme keeps the last one.
    tell({ type: "mode", on: true });
    expect(layer.dataset.theme).toBe("light");
    tell({ type: "mode", on: true, theme: "dark" });
    expect(layer.dataset.theme).toBe("dark");
  });

  it("pins a click, keeps it from the page, and reports the note", () => {
    tell({ type: "mode", on: true });
    const button = page.document.getElementById("go") as HTMLButtonElement;
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    // Hovering outlines the element under the pointer.
    button.dispatchEvent(new page.MouseEvent("mousemove", { bubbles: true, composed: true }));
    expect((picker.root.querySelector(".outline") as HTMLElement).style.display).toBe("block");
    page.document.body.dispatchEvent(
      new page.MouseEvent("mousemove", { bubbles: true, composed: true }),
    );
    expect((picker.root.querySelector(".outline") as HTMLElement).style.display).toBe("none");
    clickPage(button);
    expect(clicked).not.toHaveBeenCalled();
    expect(pins()).toEqual(["1"]);
    const input = bubbleInput() as HTMLInputElement;
    expect(input.placeholder).toBe("Describe the change");
    expect(picker.root.activeElement).toBe(input);
    const send = picker.root.querySelector(".send") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    input.value = "make this bold";
    input.dispatchEvent(new page.Event("input"));
    expect(send.disabled).toBe(false);
    press(input, "Enter");
    expect(bubbleInput()).toBeNull();
    const message = lastPosted();
    expect(message).toMatchObject({
      mark: MESSAGE_MARK,
      type: "add",
      annotation: {
        note: "make this bold",
        tag: "button",
        text: "Getting started",
        selector: "#go",
        path: "blank",
        point: { x: 5, y: 6 },
        source: null,
      },
    });
    const annotation = message?.annotation as { id: string };
    expect(annotation.id).toMatch(/^a[0-9a-f]{18}$/);
    // The parent numbers it; hovering shows the note.
    tell({
      type: "sync",
      annotations: [
        {
          id: annotation.id,
          number: 1,
          note: "make this bold",
          path: "blank",
          selector: "#go",
          point: { x: 5, y: 6 },
          page: { x: 5, y: 6 },
        },
      ],
    });
    const pin = picker.root.querySelector(".pin") as HTMLButtonElement;
    expect(pin.getAttribute("aria-label")).toBe("Annotation 1");
    pin.dispatchEvent(new page.MouseEvent("mouseenter"));
    expect(picker.root.querySelector(".tip")?.textContent).toBe("make this bold");
    pin.dispatchEvent(new page.MouseEvent("mouseleave"));
    expect(picker.root.querySelector(".tip")).toBeNull();
    pin.dispatchEvent(new page.FocusEvent("focus"));
    expect(picker.root.querySelector(".tip")).not.toBeNull();
    pin.dispatchEvent(new page.FocusEvent("blur"));
    expect(picker.root.querySelector(".tip")).toBeNull();
  });

  it("edits a pin's note, cancels, and removes it", () => {
    tell({ type: "mode", on: true });
    const link = page.document.querySelector("a") as HTMLAnchorElement;
    clickPage(link);
    const input = bubbleInput() as HTMLInputElement;
    input.value = "first";
    input.dispatchEvent(new page.Event("input"));
    (picker.root.querySelector(".send") as HTMLButtonElement).click();
    const added = posted.filter((one) => one.type === "add").at(-1)?.annotation as {
      id: string;
      selector: string;
    };
    const id = added.id;
    expect(added.selector).toBe("nav.nav > a:nth-child(1)");
    const pin = picker.root.querySelector(".pin") as HTMLButtonElement;
    pin.click();
    const edit = bubbleInput() as HTMLInputElement;
    expect(edit.value).toBe("first");
    // An empty note is not saved.
    edit.value = "  ";
    (picker.root.querySelector(".save") as HTMLButtonElement).click();
    expect(bubbleInput()).not.toBeNull();
    edit.value = "second";
    press(edit, "Enter");
    expect(lastPosted()).toEqual({ mark: MESSAGE_MARK, type: "update", id, note: "second" });
    pin.click();
    (picker.root.querySelector(".cancel") as HTMLButtonElement).click();
    expect(bubbleInput()).toBeNull();
    pin.click();
    press(bubbleInput() as HTMLInputElement, "Escape");
    expect(bubbleInput()).toBeNull();
    pin.click();
    (picker.root.querySelector(".bubble .save") as HTMLButtonElement).click();
    expect(lastPosted()).toEqual({ mark: MESSAGE_MARK, type: "update", id, note: "second" });
    pin.click();
    (picker.root.querySelector(".trash") as HTMLButtonElement).click();
    expect(lastPosted()).toEqual({ mark: MESSAGE_MARK, type: "remove", id });
    expect(pins()).toEqual([]);
  });

  it("drops a pin on Escape or a click away with no note, and keeps a written one", () => {
    tell({ type: "mode", on: true });
    const button = page.document.getElementById("go") as HTMLButtonElement;
    clickPage(button);
    press(bubbleInput() as HTMLInputElement, "Escape");
    expect(pins()).toEqual([]);
    clickPage(button);
    press(page.document.body, "Escape");
    expect(pins()).toEqual([]);
    clickPage(button);
    clickPage(page.document.body);
    expect(pins()).toEqual([]);
    expect(posted.filter((one) => one.type === "add")).toHaveLength(0);
    clickPage(button);
    (bubbleInput() as HTMLInputElement).value = "kept";
    clickPage(page.document.body);
    expect(pins()).toEqual(["1"]);
    expect(lastPosted()).toMatchObject({ type: "add", annotation: { note: "kept" } });
    // A click with an edit open only closes it.
    (picker.root.querySelector(".pin") as HTMLButtonElement).click();
    clickPage(page.document.body);
    expect(bubbleInput()).toBeNull();
    expect(pins()).toEqual(["1"]);
  });

  it("keeps a keyboard click from the page without pinning it", () => {
    tell({ type: "mode", on: true });
    const clicked = vi.fn();
    const button = page.document.getElementById("go") as HTMLButtonElement;
    button.addEventListener("click", clicked);
    clickPage(button, 0);
    expect(clicked).not.toHaveBeenCalled();
    expect(pins()).toEqual([]);
    const down = new page.MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("follows the parent: removes what it no longer holds, restores pins on this page, and opens one to edit", () => {
    tell({ type: "mode", on: true });
    const base = { note: "n", selector: "#go", point: { x: 1, y: 1 }, page: { x: 9, y: 9 } };
    tell({
      type: "sync",
      annotations: [
        { ...base, id: "a1", number: 1, path: "blank" },
        { ...base, id: "a2", number: 2, path: "/elsewhere" },
        { ...base, id: "a3", number: 3, path: "blank", selector: "::bad(" },
        { ...base, id: "a4", number: 4, path: "blank", selector: "" },
      ],
    });
    expect(pins()).toEqual(["1", "3", "4"]);
    tell({ type: "edit", id: "a3" });
    expect((bubbleInput() as HTMLInputElement).value).toBe("n");
    tell({ type: "edit", id: "missing" });
    // A new pin in progress is numbered after the saved ones.
    clickPage(page.document.body);
    clickPage(page.document.getElementById("go") as Element);
    expect(pins()).toEqual(["1", "3", "4", "4"]);
    tell({ type: "sync", annotations: [{ ...base, id: "a1", number: 1, path: "blank" }] });
    expect(pins()).toEqual(["1", "2"]);
    tell({ type: "sync", annotations: [] });
    expect(pins()).toEqual(["1"]);
  });

  it("hides everything when annotation mode ends", () => {
    tell({ type: "mode", on: true });
    clickPage(page.document.getElementById("go") as Element);
    tell({ type: "mode", on: false });
    expect(layerOn()).toBe(false);
    expect(bubbleInput()).toBeNull();
    const clicked = vi.fn();
    page.document.getElementById("go")?.addEventListener("click", clicked);
    clickPage(page.document.getElementById("go") as Element);
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("places no more than twenty pins", () => {
    tell({ type: "mode", on: true });
    const base = { note: "n", selector: "", point: { x: 1, y: 1 }, page: { x: 1, y: 1 } };
    tell({
      type: "sync",
      annotations: Array.from({ length: 20 }, (_, index) => ({
        ...base,
        id: `a${index}`,
        number: index + 1,
        path: "blank",
      })),
    });
    clickPage(page.document.getElementById("go") as Element);
    expect(bubbleInput()).toBeNull();
    expect(pins()).toHaveLength(20);
  });
});
