/**
 * The annotation picker that runs inside the previewed app's page (record 09,
 * "Previews"). It does nothing until OnCue's page, and only OnCue's page,
 * tells it to enter annotation mode. Its outline, pins and bubbles live in a
 * closed shadow root, so the page's styles neither reach them nor are touched
 * by them, and while it is on the page's own pointer handlers do not fire.
 */

import {
  ANNOTATE_LIMITS,
  cssEscape,
  cssPath,
  type FrameAnnotation,
  type FrameMessage,
  MESSAGE_MARK,
  newAnnotationId,
  oneLine,
  type Point,
  pagePath,
  parentMessageOf,
  type SyncedAnnotation,
  sourceHint,
} from "./core";

const STYLE = `
:host { all: initial; }
.layer { position: fixed; inset: 0; pointer-events: none; display: none;
  font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg);
  --bg: #1f1f1f; --line: #383838; --fg: #f5f5f5; --quiet: #333; --quiet-hover: #444;
  --strong: #fff; --strong-fg: #111; --strong-hover: #e2e2e2; --off: #3a3a3a; --off-fg: #8a8a8a; }
.layer[data-theme="light"] { --bg: #fff; --line: #d6d6d6; --fg: #171717; --quiet: #ececec;
  --quiet-hover: #dedede; --strong: #111; --strong-fg: #fff; --strong-hover: #333; --off: #e5e5e5;
  --off-fg: #a3a3a3; }
.layer[data-on="true"] { display: block; }
.outline { position: fixed; display: none; box-sizing: border-box; pointer-events: none;
  border: 2px solid #3b82f6; border-radius: 3px; background: rgba(59, 130, 246, 0.08); }
.pin { position: fixed; box-sizing: border-box; width: 22px; height: 22px; margin: -11px 0 0 -11px;
  padding: 0; border: 2px solid var(--strong-fg); border-radius: 50%; background: var(--strong);
  color: var(--strong-fg); font: 600 11px/18px system-ui, sans-serif; text-align: center;
  cursor: pointer; pointer-events: auto; box-shadow: 0 1px 5px rgba(0, 0, 0, 0.45); }
.pin:focus-visible { outline: 2px solid #93c5fd; outline-offset: 2px; }
.bubble, .tip { position: fixed; box-sizing: border-box; pointer-events: auto; background: var(--bg);
  border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35); }
.tip { max-width: 240px; padding: 6px 8px; pointer-events: none; white-space: pre-wrap;
  overflow-wrap: anywhere; }
.bubble { width: 280px; padding: 5px 5px 5px 10px; display: flex; flex-wrap: wrap; gap: 6px;
  align-items: center; border-radius: 18px; }
.bubble input { flex: 1 1 160px; min-width: 0; padding: 4px 0; border: 0; outline: none;
  background: transparent; color: inherit; font: inherit; }
.bubble button { height: 26px; min-width: 26px; padding: 0 9px; border: 0; border-radius: 13px;
  background: var(--quiet); color: var(--fg); font: inherit; cursor: pointer; }
.bubble button:hover { background: var(--quiet-hover); }
.bubble button:focus-visible { outline: 2px solid #93c5fd; }
.bubble .send, .bubble .save { background: var(--strong); color: var(--strong-fg); font-weight: 500; }
.bubble .send:hover, .bubble .save:hover { background: var(--strong-hover); }
.bubble .send { display: inline-flex; align-items: center; justify-content: center; width: 28px;
  height: 28px; min-width: 28px; padding: 0; border-radius: 50%; }
.bubble .send:disabled { background: var(--off); color: var(--off-fg); cursor: default; }
.bubble .row { display: flex; width: 100%; justify-content: flex-end; gap: 4px; }
.bubble .trash { margin-right: auto; padding: 0 6px; }
`;

const ARROW_UP =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>';
const TRASH =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

/** The pointer events the page does not see while annotating. */
const BLOCKED_EVENTS = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "dblclick",
  "auxclick",
  "contextmenu",
] as const;

interface Pin {
  readonly id: string;
  number: number;
  note: string;
  element: Element | null;
  readonly point: Point;
  readonly page: Point;
  readonly node: HTMLButtonElement;
}

/** A pin placed but not yet saved, with what will be reported once it is. */
interface Draft {
  readonly kind: "new";
  readonly pin: Pin;
  readonly annotation: Omit<FrameAnnotation, "note">;
}

interface Editing {
  readonly kind: "edit";
  readonly pin: Pin;
}

export interface Picker {
  /** For tests: the shadow root the picker draws in. */
  readonly root: ShadowRoot;
  destroy(): void;
}

/** The page's window, with its own constructors, so `instanceof` checks use the page's realm. */
export type PageWindow = Window & typeof globalThis;

export function installPicker(win: PageWindow, parentOrigin: string): Picker | null {
  // Only a page OnCue frames has anyone to talk to.
  if (win.parent === win) {
    return null;
  }
  const doc = win.document;
  const host = doc.createElement("oncue-annotate");
  host.setAttribute(
    "style",
    "all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;",
  );
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>${STYLE}</style><div class="layer" data-on="false"><div class="outline"></div></div>`;
  const layer = root.querySelector(".layer") as HTMLDivElement;
  const outline = root.querySelector(".outline") as HTMLDivElement;

  let on = false;
  const pins = new Map<string, Pin>();
  let open: Draft | Editing | null = null;
  let bubble: HTMLDivElement | null = null;
  let tip: HTMLDivElement | null = null;
  let frame: number | null = null;

  function post(message: FrameMessage): void {
    win.parent.postMessage({ mark: MESSAGE_MARK, ...message }, parentOrigin);
  }

  function attach(): void {
    if (!host.isConnected) {
      doc.documentElement.append(host);
    }
  }

  function ours(event: Event): boolean {
    return event.composedPath().includes(host);
  }

  function pinPosition(pin: Pin): Point {
    if (pin.element?.isConnected) {
      const rect = pin.element.getBoundingClientRect();
      return { x: rect.left + pin.point.x, y: rect.top + pin.point.y };
    }
    return { x: pin.page.x - win.scrollX, y: pin.page.y - win.scrollY };
  }

  /** Beside the pin, kept inside the viewport. */
  function placeBeside(node: HTMLElement, at: Point): void {
    const width = node.offsetWidth || 260;
    const height = node.offsetHeight || 40;
    const left = Math.max(4, Math.min(at.x + 16, win.innerWidth - width - 4));
    const top = Math.max(4, Math.min(at.y - 14, win.innerHeight - height - 4));
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  }

  function layout(): void {
    for (const pin of pins.values()) {
      const at = pinPosition(pin);
      pin.node.style.left = `${at.x}px`;
      pin.node.style.top = `${at.y}px`;
    }
    if (open !== null && bubble !== null) {
      const at = pinPosition(open.pin);
      open.pin.node.style.left = `${at.x}px`;
      open.pin.node.style.top = `${at.y}px`;
      placeBeside(bubble, at);
    }
  }

  function tick(): void {
    // A framework that re-renders the whole document can drop the host; it goes back.
    attach();
    layout();
    frame = on ? (win.requestAnimationFrame?.(tick) ?? null) : null;
  }

  function hideTip(): void {
    tip?.remove();
    tip = null;
  }

  function showTip(pin: Pin): void {
    hideTip();
    if (open !== null || pin.note.length === 0) {
      return;
    }
    tip = doc.createElement("div");
    tip.className = "tip";
    tip.setAttribute("role", "tooltip");
    tip.textContent = pin.note;
    layer.append(tip);
    placeBeside(tip, pinPosition(pin));
  }

  function pinNode(number: number): HTMLButtonElement {
    const node = doc.createElement("button");
    node.type = "button";
    node.className = "pin";
    label(node, number);
    layer.append(node);
    return node;
  }

  function label(node: HTMLButtonElement, number: number): void {
    node.textContent = String(number);
    node.setAttribute("aria-label", `Annotation ${number}`);
  }

  function addSavedPin(pin: Pin): void {
    pins.set(pin.id, pin);
    pin.node.addEventListener("mouseenter", () => showTip(pin));
    pin.node.addEventListener("mouseleave", hideTip);
    pin.node.addEventListener("focus", () => showTip(pin));
    pin.node.addEventListener("blur", hideTip);
    pin.node.addEventListener("click", (event) => {
      event.preventDefault();
      startEdit(pin);
    });
  }

  function closeBubble(): void {
    bubble?.remove();
    bubble = null;
    if (open?.kind === "new") {
      open.pin.node.remove();
    }
    open = null;
  }

  function button(className: string, text: string, labelText: string): HTMLButtonElement {
    const node = doc.createElement("button");
    node.type = "button";
    node.className = className;
    if (text.startsWith("<svg")) {
      node.innerHTML = text;
    } else {
      node.textContent = text;
    }
    node.setAttribute("aria-label", labelText);
    return node;
  }

  function noteInput(value: string): HTMLInputElement {
    const input = doc.createElement("input");
    input.type = "text";
    input.maxLength = ANNOTATE_LIMITS.noteChars;
    input.placeholder = "Describe the change";
    input.setAttribute("aria-label", "Describe the change");
    input.value = value;
    return input;
  }

  function mountBubble(node: HTMLDivElement, input: HTMLInputElement): void {
    bubble = node;
    node.setAttribute("role", "dialog");
    node.setAttribute("aria-label", "Annotation");
    layer.append(node);
    layout();
    input.focus();
  }

  function saveDraft(draft: Draft, note: string): void {
    const text = note.trim();
    if (text.length === 0) {
      closeBubble();
      return;
    }
    bubble?.remove();
    bubble = null;
    open = null;
    draft.pin.note = text;
    addSavedPin(draft.pin);
    post({ type: "add", annotation: { ...draft.annotation, note: text } });
    layout();
  }

  function startNew(draft: Draft): void {
    open = draft;
    const node = doc.createElement("div");
    node.className = "bubble";
    const input = noteInput("");
    const send = button("send", ARROW_UP, "Save annotation");
    send.disabled = true;
    input.addEventListener("input", () => {
      send.disabled = input.value.trim().length === 0;
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveDraft(draft, input.value);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeBubble();
      }
    });
    send.addEventListener("click", () => saveDraft(draft, input.value));
    node.append(input, send);
    mountBubble(node, input);
  }

  function startEdit(pin: Pin): void {
    hideTip();
    closeBubble();
    open = { kind: "edit", pin };
    const node = doc.createElement("div");
    node.className = "bubble";
    const input = noteInput(pin.note);
    const row = doc.createElement("div");
    row.className = "row";
    const trash = button("trash", TRASH, "Remove annotation");
    const cancel = button("cancel", "Cancel", "Cancel");
    const save = button("save", "Save", "Save");
    const commit = () => {
      const text = input.value.trim();
      if (text.length === 0) {
        return;
      }
      pin.note = text;
      post({ type: "update", id: pin.id, note: text });
      closeBubble();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeBubble();
      }
    });
    trash.addEventListener("click", () => {
      closeBubble();
      removePin(pin.id);
      post({ type: "remove", id: pin.id });
    });
    cancel.addEventListener("click", closeBubble);
    save.addEventListener("click", commit);
    row.append(trash, cancel, save);
    node.append(input, row);
    mountBubble(node, input);
  }

  function removePin(id: string): void {
    const pin = pins.get(id);
    if (pin === undefined) {
      return;
    }
    if (open?.pin === pin) {
      closeBubble();
    }
    pin.node.remove();
    pins.delete(id);
  }

  function elementAt(event: Event): Element | null {
    const first = event.composedPath()[0];
    return first instanceof win.Element ? first : null;
  }

  function hover(event: Event): void {
    if (!on || !(event instanceof win.MouseEvent)) {
      return;
    }
    const element = ours(event) || open !== null ? null : elementAt(event);
    if (element === null || element === doc.documentElement || element === doc.body) {
      outline.style.display = "none";
      return;
    }
    const rect = element.getBoundingClientRect();
    outline.style.display = "block";
    outline.style.left = `${rect.left}px`;
    outline.style.top = `${rect.top}px`;
    outline.style.width = `${rect.width}px`;
    outline.style.height = `${rect.height}px`;
  }

  function place(event: MouseEvent): void {
    const element = elementAt(event);
    if (element === null || pins.size >= ANNOTATE_LIMITS.annotations) {
      return;
    }
    const rect = element.getBoundingClientRect();
    const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const page = { x: event.clientX + win.scrollX, y: event.clientY + win.scrollY };
    const number = pins.size + 1;
    const pin: Pin = {
      id: newAnnotationId(win.crypto.getRandomValues(new Uint8Array(9))),
      number,
      note: "",
      element,
      point,
      page,
      node: pinNode(number),
    };
    const text = (element as HTMLElement).innerText ?? element.textContent ?? "";
    outline.style.display = "none";
    startNew({
      kind: "new",
      pin,
      annotation: {
        id: pin.id,
        tag: element.tagName.toLowerCase().slice(0, ANNOTATE_LIMITS.tagChars),
        text: oneLine(text, ANNOTATE_LIMITS.textChars),
        selector: cssPath(element, (id) => {
          try {
            return doc.querySelectorAll(`#${cssEscape(id)}`).length === 1;
          } catch {
            return false;
          }
        }),
        path: pagePath(win.location.pathname, win.location.search),
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        viewport: { width: win.innerWidth, height: win.innerHeight },
        point,
        page,
        source: sourceHint(element),
      },
    });
  }

  function block(event: Event): void {
    if (!on || ours(event)) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    // A click from the keyboard has no point to pin; it is only kept from the page.
    if (event.type !== "click" || !(event instanceof win.MouseEvent) || event.detail === 0) {
      return;
    }
    if (open !== null) {
      // A click away: a written note is kept, an empty one or an edit is dropped.
      if (open.kind === "new" && bubble !== null) {
        const input = bubble.querySelector("input") as HTMLInputElement;
        saveDraft(open, input.value);
      } else {
        closeBubble();
      }
      return;
    }
    place(event);
  }

  function key(event: KeyboardEvent): void {
    if (on && event.key === "Escape" && open !== null && !ours(event)) {
      closeBubble();
    }
  }

  function setOn(next: boolean): void {
    if (next === on) {
      return;
    }
    on = next;
    layer.dataset.on = String(on);
    if (on) {
      attach();
      tick();
    } else {
      closeBubble();
      hideTip();
      outline.style.display = "none";
      if (frame !== null) {
        win.cancelAnimationFrame?.(frame);
        frame = null;
      }
    }
  }

  function findElement(selector: string): Element | null {
    if (selector.length === 0) {
      return null;
    }
    try {
      return doc.querySelector(selector);
    } catch {
      return null;
    }
  }

  function sync(list: readonly SyncedAnnotation[]): void {
    const keep = new Set(list.map((one) => one.id));
    for (const id of [...pins.keys()]) {
      if (!keep.has(id)) {
        removePin(id);
      }
    }
    const here = pagePath(win.location.pathname, win.location.search);
    for (const one of list) {
      const pin = pins.get(one.id);
      if (pin !== undefined) {
        pin.number = one.number;
        pin.note = one.note;
        label(pin.node, one.number);
      } else if (one.path === here) {
        // A pin from before this page loaded, found again by its selector.
        addSavedPin({
          id: one.id,
          number: one.number,
          note: one.note,
          element: findElement(one.selector),
          point: one.point,
          page: one.page,
          node: pinNode(one.number),
        });
      }
    }
    if (open?.kind === "new") {
      label(open.pin.node, pins.size + 1);
    }
    layout();
  }

  function onMessage(event: MessageEvent): void {
    if (event.source !== win.parent || event.origin !== parentOrigin) {
      return;
    }
    const message = parentMessageOf(event.data);
    if (message === null) {
      return;
    }
    if (message.type === "mode") {
      if (message.theme !== undefined) {
        layer.dataset.theme = message.theme;
      }
      setOn(message.on);
    } else if (message.type === "sync") {
      sync(message.annotations);
    } else {
      const pin = pins.get(message.id);
      if (pin !== undefined) {
        setOn(true);
        startEdit(pin);
      }
    }
  }

  // The page's own shortcuts do not see what is typed into a bubble.
  const keepKeys = (event: Event) => event.stopPropagation();
  for (const name of ["keydown", "keyup", "keypress"]) {
    host.addEventListener(name, keepKeys);
  }
  const relayout = () => layout();
  for (const name of BLOCKED_EVENTS) {
    win.addEventListener(name, block, true);
  }
  win.addEventListener("pointermove", hover, true);
  win.addEventListener("mousemove", hover, true);
  win.addEventListener("keydown", key, true);
  win.addEventListener("scroll", relayout, true);
  win.addEventListener("resize", relayout);
  win.addEventListener("message", onMessage);
  post({ type: "ready" });

  return {
    root,
    destroy() {
      setOn(false);
      for (const name of BLOCKED_EVENTS) {
        win.removeEventListener(name, block, true);
      }
      win.removeEventListener("pointermove", hover, true);
      win.removeEventListener("mousemove", hover, true);
      win.removeEventListener("keydown", key, true);
      win.removeEventListener("scroll", relayout, true);
      win.removeEventListener("resize", relayout);
      win.removeEventListener("message", onMessage);
      host.remove();
    },
  };
}
