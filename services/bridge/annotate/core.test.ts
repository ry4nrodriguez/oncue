import { describe, expect, it } from "vitest";
import {
  ANNOTATE_LIMITS,
  cssEscape,
  cssPath,
  type ElementLike,
  isAnnotationId,
  MESSAGE_MARK,
  newAnnotationId,
  oneLine,
  pagePath,
  parentMessageOf,
  sourceHint,
} from "./core";

/** A tiny element tree, enough for the selector and the source hint. */
function el(
  tagName: string,
  options: {
    id?: string;
    classes?: string[];
    attrs?: Record<string, string>;
    fields?: Record<string, unknown>;
    children?: ElementLike[];
  } = {},
): ElementLike & { children: ElementLike[] } {
  const node = {
    tagName: tagName.toUpperCase(),
    id: options.id ?? "",
    classList: options.classes ?? [],
    parentElement: null as ElementLike | null,
    children: [] as ElementLike[],
    getAttribute: (name: string) => options.attrs?.[name] ?? null,
    ...options.fields,
  };
  for (const child of options.children ?? []) {
    (child as { parentElement: ElementLike | null }).parentElement = node;
    node.children.push(child);
  }
  return node;
}

const synced = {
  id: "a1",
  number: 1,
  note: "make it bold",
  path: "/docs/",
  selector: "nav > a",
  point: { x: 1, y: 2 },
  page: { x: 3, y: 4 },
};

describe("parentMessageOf", () => {
  it("reads the three messages OnCue's page sends", () => {
    expect(parentMessageOf({ mark: MESSAGE_MARK, type: "mode", on: true })).toEqual({
      type: "mode",
      on: true,
    });
    // The theme rides with the mode when it is one of the two, and is dropped otherwise.
    expect(parentMessageOf({ mark: MESSAGE_MARK, type: "mode", on: true, theme: "light" })).toEqual(
      { type: "mode", on: true, theme: "light" },
    );
    expect(
      parentMessageOf({ mark: MESSAGE_MARK, type: "mode", on: false, theme: "sepia" }),
    ).toEqual({ type: "mode", on: false });
    expect(parentMessageOf({ mark: MESSAGE_MARK, type: "edit", id: "a1" })).toEqual({
      type: "edit",
      id: "a1",
    });
    expect(
      parentMessageOf({ mark: MESSAGE_MARK, type: "sync", annotations: [synced, synced] }),
    ).toEqual({ type: "sync", annotations: [synced, synced] });
  });

  it("refuses anything without the mark, of another type, or out of bounds", () => {
    const bad: unknown[] = [
      null,
      "mode",
      [],
      { type: "mode", on: true },
      { mark: "other", type: "mode", on: true },
      { mark: MESSAGE_MARK, type: "mode", on: "yes" },
      { mark: MESSAGE_MARK, type: "edit", id: "" },
      { mark: MESSAGE_MARK, type: "edit", id: "a b" },
      { mark: MESSAGE_MARK, type: "edit", id: "a".repeat(ANNOTATE_LIMITS.idChars + 1) },
      { mark: MESSAGE_MARK, type: "sync", annotations: "x" },
      {
        mark: MESSAGE_MARK,
        type: "sync",
        annotations: Array.from({ length: ANNOTATE_LIMITS.annotations + 1 }, () => synced),
      },
      { mark: MESSAGE_MARK, type: "sync", annotations: [null] },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, number: 0 }] },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, number: 1.5 }] },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, number: "1" }] },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, number: 21 }] },
      {
        mark: MESSAGE_MARK,
        type: "sync",
        annotations: [{ ...synced, note: "x".repeat(ANNOTATE_LIMITS.noteChars + 1) }],
      },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, path: 1 }] },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, selector: null }] },
      {
        mark: MESSAGE_MARK,
        type: "sync",
        annotations: [{ ...synced, point: { x: Number.NaN, y: 1 } }],
      },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, page: { x: 1 } }] },
      { mark: MESSAGE_MARK, type: "sync", annotations: [{ ...synced, page: null }] },
      { mark: MESSAGE_MARK, type: "close" },
    ];
    for (const data of bad) {
      expect(parentMessageOf(data), JSON.stringify(data)).toBeNull();
    }
  });
});

describe("small helpers", () => {
  it("collapses whitespace and cuts long text", () => {
    expect(oneLine("  a \n\t b  ", 10)).toBe("a b");
    expect(oneLine("abcdefghij", 5)).toBe("abcd…");
  });

  it("escapes a selector part without CSS.escape", () => {
    const original = (globalThis as { CSS?: unknown }).CSS;
    (globalThis as { CSS?: unknown }).CSS = undefined;
    try {
      expect(cssEscape("nav-item_2")).toBe("nav-item_2");
      expect(cssEscape("1st")).toBe("\\31 st");
      expect(cssEscape("a:b.c")).toBe("a\\:b\\.c");
      expect(cssEscape("é")).toBe("é");
    } finally {
      (globalThis as { CSS?: unknown }).CSS = original;
    }
    (globalThis as { CSS?: unknown }).CSS = { escape: (text: string) => `<${text}>` };
    try {
      expect(cssEscape("x")).toBe("<x>");
    } finally {
      (globalThis as { CSS?: unknown }).CSS = original;
    }
  });

  it("keeps the path and query, bounded", () => {
    expect(pagePath("/docs/", "?a=1")).toBe("/docs/?a=1");
    expect(pagePath(`/${"x".repeat(600)}`, "")).toHaveLength(ANNOTATE_LIMITS.pathChars);
  });

  it("makes an id the parent accepts", () => {
    const id = newAnnotationId(new Uint8Array([0, 15, 255]));
    expect(id).toBe("a000fff");
    expect(isAnnotationId(id)).toBe(true);
  });
});

describe("cssPath", () => {
  it("stops at a unique id and counts siblings", () => {
    const link = el("a", { classes: ["link", "active", "third"] });
    const nav = el("nav", {
      classes: ["nav"],
      children: [el("a"), link],
    });
    const main = el("main", { id: "main", children: [nav] });
    el("body", { children: [main] });
    expect(cssPath(link, () => true)).toBe("#main > nav.nav > a.link.active:nth-child(2)");
    expect(cssPath(link, () => false)).toBe("main > nav.nav > a.link.active:nth-child(2)");
  });

  it("is bounded in depth and length", () => {
    let leaf = el("span", { classes: ["c".repeat(40), "d".repeat(40)] });
    const first = leaf;
    for (let index = 0; index < 20; index += 1) {
      leaf = el("div", { classes: ["e".repeat(40), "f".repeat(40)], children: [leaf, el("i")] });
    }
    const path = cssPath(first, () => false);
    expect(path.split(" > ").length).toBeLessThanOrEqual(ANNOTATE_LIMITS.depth);
    expect(path.length).toBeLessThanOrEqual(ANNOTATE_LIMITS.selectorChars);
    // A class too long to be useful is left out.
    expect(cssPath(el("b", { classes: ["x".repeat(41)] }), () => false)).toBe("b");
  });
});

describe("sourceHint", () => {
  it("reads Astro's attributes", () => {
    const node = el("a", {
      attrs: { "data-astro-source-file": "src/Nav.astro", "data-astro-source-loc": "14:3" },
    });
    expect(sourceHint(node)).toBe("src/Nav.astro:14:3");
    expect(sourceHint(el("a", { attrs: { "data-astro-source-file": "src/A.astro" } }))).toBe(
      "src/A.astro",
    );
  });

  it("reads the inspector plugins' file:line:column attributes", () => {
    expect(sourceHint(el("a", { attrs: { "data-v-inspector": "src/App.vue:10:5" } }))).toBe(
      "src/App.vue:10:5",
    );
    expect(sourceHint(el("a", { attrs: { "data-insp-path": "src/App.tsx:3:7:a" } }))).toBe(
      "src/App.tsx:3:7",
    );
    expect(sourceHint(el("a", { attrs: { "data-source": "src/App.tsx" } }))).toBe("src/App.tsx");
    expect(
      sourceHint(
        el("a", {
          attrs: {
            "data-inspector-relative-path": "src/B.tsx",
            "data-inspector-line": "8",
            "data-inspector-column": "2",
          },
        }),
      ),
    ).toBe("src/B.tsx:8:2");
  });

  it("reads Svelte's and React's development fields, here or on an ancestor", () => {
    expect(
      sourceHint(
        el("a", {
          fields: { __svelte_meta: { loc: { file: "src/C.svelte", line: 4, column: 0 } } },
        }),
      ),
    ).toBe("src/C.svelte:4:1");
    const fiber = { _debugOwner: { _debugSource: { fileName: "src/D.jsx", lineNumber: 9 } } };
    const child = el("span");
    el("div", { fields: { other: 1, __reactFiber$abc: fiber }, children: [child] });
    expect(sourceHint(child)).toBe("src/D.jsx:9");
    expect(sourceHint(el("a", { fields: { __reactFiber$x: { return: null } } }))).toBeNull();
  });

  it("is no hint when nothing says, or when reading throws", () => {
    expect(sourceHint(el("a"))).toBeNull();
    expect(sourceHint(el("a", { attrs: { "data-astro-source-file": "" } }))).toBeNull();
    const hostile = el("a");
    Object.defineProperty(hostile, "__svelte_meta", {
      get() {
        throw new Error("no");
      },
      enumerable: true,
    });
    expect(sourceHint(hostile)).toBeNull();
    expect(
      sourceHint(el("a", { attrs: { "data-source": "x".repeat(400) } }))?.length,
    ).toBeLessThanOrEqual(ANNOTATE_LIMITS.sourceChars);
  });
});
