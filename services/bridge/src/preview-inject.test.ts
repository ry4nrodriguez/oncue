import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import {
  ANNOTATE_PATH,
  ANNOTATE_TAG,
  annotateScriptFor,
  annotateScriptHeaders,
  INJECT_LIMITS,
  injectableEncoding,
  injectedHeaders,
  isPanelNavigation,
  PARENT_ORIGIN_TOKEN,
  withAnnotateTag,
} from "./preview-inject";

describe("isPanelNavigation", () => {
  it("is a GET in the panel whose destination is a document or a frame", () => {
    expect(isPanelNavigation("GET", { "sec-fetch-dest": "iframe" }, "frame")).toBe(true);
    expect(isPanelNavigation("GET", { "sec-fetch-dest": "document" }, "frame")).toBe(true);
  });

  it("is nothing else", () => {
    expect(isPanelNavigation("GET", { "sec-fetch-dest": "iframe" }, "tab")).toBe(false);
    expect(isPanelNavigation("POST", { "sec-fetch-dest": "iframe" }, "frame")).toBe(false);
    expect(isPanelNavigation(undefined, { "sec-fetch-dest": "iframe" }, "frame")).toBe(false);
    for (const dest of ["empty", "script", "image", "style", ""]) {
      expect(isPanelNavigation("GET", { "sec-fetch-dest": dest }, "frame")).toBe(false);
    }
    expect(isPanelNavigation("GET", {}, "frame")).toBe(false);
    // Node joins a repeated header it does not know into one string, but a
    // test or another server may hand an array; it is not trusted.
    const repeated = { "sec-fetch-dest": ["iframe", "iframe"] } as unknown as IncomingHttpHeaders;
    expect(isPanelNavigation("GET", repeated, "frame")).toBe(false);
  });
});

describe("injectableEncoding", () => {
  const html = { "content-type": "text/html; charset=utf-8" };

  it("reads an HTML page with no encoding or one Node can undo", () => {
    expect(injectableEncoding(200, html)).toBe("identity");
    expect(injectableEncoding(404, { "content-type": "TEXT/HTML" })).toBe("identity");
    expect(injectableEncoding(200, { ...html, "content-encoding": "identity" })).toBe("identity");
    expect(injectableEncoding(200, { ...html, "content-encoding": " " })).toBe("identity");
    expect(injectableEncoding(200, { ...html, "content-encoding": "gzip" })).toBe("gzip");
    expect(injectableEncoding(200, { ...html, "content-encoding": "x-gzip" })).toBe("gzip");
    expect(injectableEncoding(200, { ...html, "content-encoding": "deflate" })).toBe("deflate");
    expect(injectableEncoding(200, { ...html, "content-encoding": "BR" })).toBe("br");
    expect(injectableEncoding(200, { ...html, "content-length": "1000" })).toBe("identity");
  });

  it("passes everything else through", () => {
    expect(injectableEncoding(200, {})).toBeNull();
    expect(injectableEncoding(200, { "content-type": "application/json" })).toBeNull();
    expect(injectableEncoding(200, { "content-type": "application/xhtml+xml" })).toBeNull();
    expect(injectableEncoding(200, { "content-type": "text/html; charset=UTF-16LE" })).toBeNull();
    expect(injectableEncoding(200, { "content-type": 'text/html; charset="utf-32"' })).toBeNull();
    for (const status of [101, 199, 204, 205, 206, 304]) {
      expect(injectableEncoding(status, html)).toBeNull();
    }
    expect(injectableEncoding(200, { ...html, "content-encoding": "zstd" })).toBeNull();
    expect(injectableEncoding(200, { ...html, "content-encoding": "gzip, br" })).toBeNull();
    expect(
      injectableEncoding(200, {
        ...html,
        "content-length": String(INJECT_LIMITS.maxBytes + 1),
      }),
    ).toBeNull();
    expect(injectableEncoding(200, { ...html, "content-length": "many" })).toBeNull();
  });
});

describe("withAnnotateTag", () => {
  it("appends the tag once, after the document", () => {
    const out = withAnnotateTag(Buffer.from("<html><body>hi</body></html>"));
    expect(out?.toString("utf8")).toBe(`<html><body>hi</body></html>\n${ANNOTATE_TAG}\n`);
    expect(ANNOTATE_TAG).toContain(ANNOTATE_PATH);
    expect(withAnnotateTag(Buffer.from("x"))?.toString()).toBe(`x\n${ANNOTATE_TAG}\n`);
  });

  it("leaves a UTF-16 page alone", () => {
    expect(withAnnotateTag(Buffer.from([0xff, 0xfe, 0x3c, 0x00]))).toBeNull();
    expect(withAnnotateTag(Buffer.from([0xfe, 0xff, 0x00, 0x3c]))).toBeNull();
    expect(withAnnotateTag(Buffer.from([0xff, 0x3c]))?.length).toBeGreaterThan(2);
    expect(withAnnotateTag(Buffer.from([0xfe, 0x3c]))?.length).toBeGreaterThan(2);
  });
});

describe("injectedHeaders", () => {
  it("drops the encoding and digests, sets the length, and weakens a strong validator", () => {
    const out = injectedHeaders(
      {
        "content-type": "text/html",
        "content-encoding": "gzip",
        "content-length": "10",
        "content-md5": "x",
        digest: "x",
        "repr-digest": "x",
        "content-digest": "x",
        etag: '"abc"',
        "content-security-policy": "frame-ancestors http://localhost:6873",
      },
      42,
    );
    expect(out).toEqual({
      "content-type": "text/html",
      "content-length": "42",
      etag: 'W/"abc"',
      "content-security-policy": "frame-ancestors http://localhost:6873",
    });
    expect(injectedHeaders({ etag: 'W/"x"' }, 1).etag).toBe('W/"x"');
    expect(injectedHeaders({}, 1).etag).toBeUndefined();
  });
});

describe("annotateScriptFor", () => {
  const bundle = `(()=>{const o="${PARENT_ORIGIN_TOKEN}";})();`;

  it("writes the framing origin in", () => {
    expect(annotateScriptFor(bundle, "https://oncue.example")).toBe(
      '(()=>{const o="https://oncue.example";})();',
    );
    expect(annotateScriptFor(bundle, "http://localhost:5173")).toContain("http://localhost:5173");
  });

  it("refuses anything that is not a plain origin, and a bundle that does not name it once", () => {
    for (const origin of ['https://a.example";alert(1)//', "javascript:x", "https://a/b", ""]) {
      expect(annotateScriptFor(bundle, origin)).toBeNull();
    }
    expect(annotateScriptFor("no token", "https://oncue.example")).toBeNull();
    expect(annotateScriptFor(`${bundle}${bundle}`, "https://oncue.example")).toBeNull();
  });

  it("is served as script that is never sniffed, cached, or read cross-origin", () => {
    expect(annotateScriptHeaders("é")).toEqual({
      "content-type": "text/javascript; charset=utf-8",
      "content-length": "2",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
    });
  });
});
