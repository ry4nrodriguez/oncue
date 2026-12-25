import type { PreviewAnnotation } from "../annotation-block";

/** An annotation for tests, as the picker would report one. */
export function annotation(overrides: Partial<PreviewAnnotation> = {}): PreviewAnnotation {
  return {
    id: "a1",
    note: "make this bold",
    tag: "a",
    text: "Getting started",
    selector: ".nav > a:nth-child(2)",
    path: "/docs/",
    rect: { x: 1, y: 2, width: 30, height: 10 },
    viewport: { width: 800, height: 600 },
    point: { x: 3, y: 4 },
    page: { x: 4, y: 6 },
    source: "src/components/Nav.astro:14",
    ...overrides,
  };
}
