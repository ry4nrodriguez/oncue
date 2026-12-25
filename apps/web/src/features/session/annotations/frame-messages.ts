import type { Point, PreviewAnnotation } from "@oncue/client";
/**
 * The messages between OnCue's page and the annotation picker the preview
 * relay adds to the previewed page (record 09, "Previews"). The picker's own
 * side is `services/bridge/annotate/core.ts`; the two must agree on the mark
 * and the shapes. Everything the frame sends is untrusted: it is accepted
 * only from the preview's own frame and origin, checked against these
 * bounds, and only ever shown as text.
 */

export const ANNOTATE_MARK = "oncue-annotate";

export const ANNOTATION_LIMITS = {
  annotations: 20,
  noteChars: 500,
  textChars: 200,
  tagChars: 32,
  selectorChars: 300,
  pathChars: 500,
  sourceChars: 300,
  idChars: 64,
} as const;

export type FrameMessage =
  | { readonly type: "ready" }
  | { readonly type: "add"; readonly annotation: PreviewAnnotation }
  | { readonly type: "update"; readonly id: string; readonly note: string }
  | { readonly type: "remove"; readonly id: string };

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const ID = /^[A-Za-z0-9_-]+$/;

function isId(value: unknown): value is string {
  return text(value, ANNOTATION_LIMITS.idChars) && value.length > 0 && ID.test(value);
}

function isNote(value: unknown): value is string {
  return text(value, ANNOTATION_LIMITS.noteChars) && value.trim().length > 0;
}

function pointOf(value: unknown): Point | null {
  const fields = fieldsOf(value);
  return fields !== null && finite(fields.x) && finite(fields.y)
    ? { x: fields.x, y: fields.y }
    : null;
}

function annotationOf(value: unknown): PreviewAnnotation | null {
  const fields = fieldsOf(value);
  const rect = fieldsOf(fields?.rect);
  const viewport = fieldsOf(fields?.viewport);
  if (fields === null || rect === null || viewport === null) {
    return null;
  }
  const point = pointOf(fields.point);
  const page = pointOf(fields.page);
  const { id, note, tag, selector, path, source } = fields;
  if (
    !isId(id) ||
    !isNote(note) ||
    !text(tag, ANNOTATION_LIMITS.tagChars) ||
    !text(fields.text, ANNOTATION_LIMITS.textChars) ||
    !text(selector, ANNOTATION_LIMITS.selectorChars) ||
    !text(path, ANNOTATION_LIMITS.pathChars) ||
    !(source === null || text(source, ANNOTATION_LIMITS.sourceChars)) ||
    !finite(rect.x) ||
    !finite(rect.y) ||
    !finite(rect.width) ||
    !finite(rect.height) ||
    !finite(viewport.width) ||
    !finite(viewport.height) ||
    point === null ||
    page === null
  ) {
    return null;
  }
  return {
    id,
    note,
    tag,
    text: fields.text,
    selector,
    path,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    viewport: { width: viewport.width, height: viewport.height },
    point,
    page,
    source,
  };
}

/** A message from the picker, or null when it is not one, in shape or in bounds. */
export function frameMessageOf(data: unknown): FrameMessage | null {
  const fields = fieldsOf(data);
  if (fields === null || fields.mark !== ANNOTATE_MARK) {
    return null;
  }
  switch (fields.type) {
    case "ready":
      return { type: "ready" };
    case "add": {
      const annotation = annotationOf(fields.annotation);
      return annotation === null ? null : { type: "add", annotation };
    }
    case "update":
      return isId(fields.id) && isNote(fields.note)
        ? { type: "update", id: fields.id, note: fields.note }
        : null;
    case "remove":
      return isId(fields.id) ? { type: "remove", id: fields.id } : null;
    default:
      return null;
  }
}

/**
 * Whether a `message` event is the preview's own picker talking: from this
 * frame's window and from the tunnel origin its ticket was issued for. Any
 * other page, another frame, or the previewed app navigating elsewhere is
 * ignored.
 */
export function fromPreviewFrame(
  event: Pick<MessageEvent, "source" | "origin">,
  frame: Window | null,
  origin: string,
): boolean {
  return frame !== null && event.source === frame && event.origin === origin;
}

/** What OnCue's page sends the picker. */
export type ParentMessage =
  | { readonly type: "mode"; readonly on: boolean; readonly theme?: "light" | "dark" }
  | {
      readonly type: "sync";
      readonly annotations: ReadonlyArray<{
        readonly id: string;
        readonly number: number;
        readonly note: string;
        readonly path: string;
        readonly selector: string;
        readonly point: Point;
        readonly page: Point;
      }>;
    }
  | { readonly type: "edit"; readonly id: string };

export function syncMessage(annotations: readonly PreviewAnnotation[]): ParentMessage {
  return {
    type: "sync",
    annotations: annotations.map((one, index) => ({
      id: one.id,
      number: index + 1,
      note: one.note,
      path: one.path,
      selector: one.selector,
      point: one.point,
      page: one.page,
    })),
  };
}

/** Posts to the frame, addressed to the preview's origin only. */
export function postToFrame(frame: Window | null, origin: string, message: ParentMessage): void {
  frame?.postMessage({ mark: ANNOTATE_MARK, ...message }, origin);
}
