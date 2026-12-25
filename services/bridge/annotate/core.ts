/**
 * The pure parts of the preview's annotation picker (record 09, "Previews",
 * and record 13): the bounds, the messages it exchanges with OnCue's page,
 * and what it reads from an element. The picker runs inside the previewed
 * app's page, so nothing here may assume the page is friendly: every message
 * is checked against its shape and bounds before it is used.
 */

export const ANNOTATE_LIMITS = {
  annotations: 20,
  noteChars: 500,
  textChars: 200,
  tagChars: 32,
  selectorChars: 300,
  pathChars: 500,
  sourceChars: 300,
  idChars: 64,
  /** How far up the tree a selector or a source hint looks. */
  depth: 8,
} as const;

/** Every message either side sends carries this marker, so other `postMessage` traffic is ignored. */
export const MESSAGE_MARK = "oncue-annotate";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One annotation as the frame reports it. */
export interface FrameAnnotation {
  readonly id: string;
  readonly note: string;
  readonly tag: string;
  readonly text: string;
  readonly selector: string;
  readonly path: string;
  readonly rect: Rect;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The click relative to the element's top-left corner, so the pin follows the element. */
  readonly point: Point;
  /** The click in page coordinates, the fallback when the element is gone. */
  readonly page: Point;
  readonly source: string | null;
}

/** What OnCue's page tells the frame about an annotation it holds. */
export interface SyncedAnnotation {
  readonly id: string;
  readonly number: number;
  readonly note: string;
  readonly path: string;
  readonly selector: string;
  readonly point: Point;
  readonly page: Point;
}

export type ParentMessage =
  | {
      readonly type: "mode";
      readonly on: boolean;
      /** OnCue's own light or dark, so the picker's bubbles match the page they sit beside. */
      readonly theme?: "light" | "dark";
    }
  | { readonly type: "sync"; readonly annotations: readonly SyncedAnnotation[] }
  | { readonly type: "edit"; readonly id: string };

export type FrameMessage =
  | { readonly type: "ready" }
  | { readonly type: "add"; readonly annotation: FrameAnnotation }
  | { readonly type: "update"; readonly id: string; readonly note: string }
  | { readonly type: "remove"; readonly id: string };

const ID = /^[A-Za-z0-9_-]+$/;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

export function isAnnotationId(value: unknown): value is string {
  return boundedString(value, ANNOTATE_LIMITS.idChars) && value.length > 0 && ID.test(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function pointOf(value: unknown): Point | null {
  const fields = record(value);
  return fields !== null && finite(fields.x) && finite(fields.y)
    ? { x: fields.x, y: fields.y }
    : null;
}

function syncedOf(value: unknown): SyncedAnnotation | null {
  const fields = record(value);
  if (fields === null) {
    return null;
  }
  const { id, number, note, path, selector } = fields;
  const point = pointOf(fields.point);
  const page = pointOf(fields.page);
  if (
    !isAnnotationId(id) ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number < 1 ||
    number > ANNOTATE_LIMITS.annotations ||
    !boundedString(note, ANNOTATE_LIMITS.noteChars) ||
    !boundedString(path, ANNOTATE_LIMITS.pathChars) ||
    !boundedString(selector, ANNOTATE_LIMITS.selectorChars) ||
    point === null ||
    page === null
  ) {
    return null;
  }
  return { id, number, note, path, selector, point, page };
}

/** A message from OnCue's page, or null when it is not one this picker understands. */
export function parentMessageOf(data: unknown): ParentMessage | null {
  const fields = record(data);
  if (fields === null || fields.mark !== MESSAGE_MARK) {
    return null;
  }
  switch (fields.type) {
    case "mode":
      if (typeof fields.on !== "boolean") {
        return null;
      }
      return fields.theme === "light" || fields.theme === "dark"
        ? { type: "mode", on: fields.on, theme: fields.theme }
        : { type: "mode", on: fields.on };
    case "edit":
      return isAnnotationId(fields.id) ? { type: "edit", id: fields.id } : null;
    case "sync": {
      const list = fields.annotations;
      if (!Array.isArray(list) || list.length > ANNOTATE_LIMITS.annotations) {
        return null;
      }
      const annotations: SyncedAnnotation[] = [];
      for (const item of list) {
        const one = syncedOf(item);
        if (one === null) {
          return null;
        }
        annotations.push(one);
      }
      return { type: "sync", annotations };
    }
    default:
      return null;
  }
}

/** Collapses whitespace and cuts to `max` characters. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** `CSS.escape` where the page has it, else the same rules for the characters a selector meets. */
export function cssEscape(value: string): string {
  const native = (globalThis as { CSS?: { escape?: (text: string) => string } }).CSS?.escape;
  if (typeof native === "function") {
    return native(value);
  }
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    const code = value.charCodeAt(index);
    const leadingDigit = index === 0 && code >= 48 && code <= 57;
    if (leadingDigit) {
      out += `\\${code.toString(16)} `;
    } else if (/[A-Za-z0-9_-]/.test(char) || code >= 0x80) {
      out += char;
    } else {
      out += `\\${char}`;
    }
  }
  return out;
}

/** The parts of an element a selector and a source hint read; a DOM `Element` satisfies it. */
export interface ElementLike {
  readonly tagName: string;
  readonly id: string;
  readonly classList: Iterable<string>;
  readonly parentElement: ElementLike | null;
  readonly children: ArrayLike<unknown>;
  getAttribute(name: string): string | null;
}

/**
 * A best-effort CSS path: an id where the page has a unique one, else tag,
 * up to two classes and the element's place among its siblings, at most
 * `ANNOTATE_LIMITS.depth` steps up and `selectorChars` long.
 */
export function cssPath(element: ElementLike, isUniqueId: (id: string) => boolean): string {
  const steps: string[] = [];
  let current: ElementLike | null = element;
  while (current !== null && steps.length < ANNOTATE_LIMITS.depth) {
    const tag = current.tagName.toLowerCase();
    if (tag === "html" || tag === "body") {
      break;
    }
    if (current.id.length > 0 && current.id.length <= 64 && isUniqueId(current.id)) {
      steps.unshift(`#${cssEscape(current.id)}`);
      break;
    }
    let step = tag;
    const classes = Array.from(current.classList)
      .filter((name) => name.length > 0 && name.length <= 40)
      .slice(0, 2);
    for (const name of classes) {
      step += `.${cssEscape(name)}`;
    }
    const parent: ElementLike | null = current.parentElement;
    if (parent !== null && parent.children.length > 1) {
      const index = Array.prototype.indexOf.call(parent.children, current) + 1;
      if (index > 0) {
        step += `:nth-child(${index})`;
      }
    }
    steps.unshift(step);
    current = parent;
  }
  const path = steps.join(" > ");
  return path.length <= ANNOTATE_LIMITS.selectorChars
    ? path
    : path.slice(path.length - ANNOTATE_LIMITS.selectorChars);
}

function location(file: unknown, line: unknown, column?: unknown): string | null {
  if (typeof file !== "string" || file.length === 0) {
    return null;
  }
  const lineNumber = typeof line === "string" ? Number(line) : line;
  const columnNumber = typeof column === "string" ? Number(column) : column;
  let text = file;
  if (typeof lineNumber === "number" && Number.isInteger(lineNumber) && lineNumber > 0) {
    text += `:${lineNumber}`;
    if (typeof columnNumber === "number" && Number.isInteger(columnNumber) && columnNumber > 0) {
      text += `:${columnNumber}`;
    }
  }
  return oneLine(text, ANNOTATE_LIMITS.sourceChars);
}

/** `file:line[:column]` from attributes the common development plugins write. */
function attributeSource(element: ElementLike): string | null {
  const astroFile = element.getAttribute("data-astro-source-file");
  if (astroFile !== null) {
    const loc = element.getAttribute("data-astro-source-loc") ?? "";
    const [line, column] = loc.split(":");
    return location(astroFile, line, column);
  }
  // `file:line:column`, sometimes with the tag name after it.
  for (const name of ["data-v-inspector", "data-insp-path", "data-source", "data-source-loc"]) {
    const value = element.getAttribute(name);
    if (value !== null) {
      const match = /^(.+?):(\d+)(?::(\d+))?(?::[A-Za-z0-9-]*)?$/.exec(value);
      return match === null ? location(value, null) : location(match[1], match[2], match[3]);
    }
  }
  const inspectorPath = element.getAttribute("data-inspector-relative-path");
  if (inspectorPath !== null) {
    return location(
      inspectorPath,
      element.getAttribute("data-inspector-line"),
      element.getAttribute("data-inspector-column"),
    );
  }
  return null;
}

/** The debug fields a development build hangs on its elements. */
function debugFieldSource(element: object): string | null {
  const own = element as Record<string, unknown>;
  // Svelte in development: `__svelte_meta.loc`.
  const svelte = record(own.__svelte_meta);
  const loc = svelte === null ? null : record(svelte.loc);
  if (loc !== null) {
    return location(loc.file, loc.line, typeof loc.column === "number" ? loc.column + 1 : null);
  }
  // React before 19 in development: the fiber's `_debugSource`, here or on an owner.
  for (const key of Object.keys(own)) {
    if (!key.startsWith("__reactFiber$")) {
      continue;
    }
    let fiber = record(own[key]);
    for (let step = 0; fiber !== null && step < ANNOTATE_LIMITS.depth; step += 1) {
      const source = record(fiber._debugSource);
      if (source !== null) {
        return location(source.fileName, source.lineNumber, source.columnNumber);
      }
      fiber = record(fiber._debugOwner) ?? record(fiber.return);
    }
    return null;
  }
  return null;
}

/**
 * Where in the source the element came from, when a development build says:
 * Astro's, Vue's inspector's, code-inspector's and react-dev-inspector's
 * attributes, Svelte's `__svelte_meta`, and React's fiber `_debugSource`.
 * Looks at the element and a few ancestors; anything unexpected is no hint.
 */
export function sourceHint(element: ElementLike): string | null {
  let current: ElementLike | null = element;
  for (let step = 0; current !== null && step < ANNOTATE_LIMITS.depth; step += 1) {
    try {
      const found = attributeSource(current) ?? debugFieldSource(current);
      if (found !== null) {
        return found;
      }
    } catch {
      return null;
    }
    current = current.parentElement;
  }
  return null;
}

/** The page's path and query, bounded. */
export function pagePath(pathname: string, search: string): string {
  return `${pathname}${search}`.slice(0, ANNOTATE_LIMITS.pathChars);
}

/** An id for a new annotation from random bytes. */
export function newAnnotationId(bytes: Uint8Array): string {
  let id = "a";
  for (const byte of bytes) {
    id += byte.toString(16).padStart(2, "0");
  }
  return id;
}
