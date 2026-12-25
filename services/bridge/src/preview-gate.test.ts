import { createHash } from "node:crypto";
import { PREVIEW_RELAY_PORT } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  bouncePage,
  downstreamResponseHeaders,
  fetchMetadataAllows,
  fetchSiteVerdict,
  RELAY_COOKIE,
  rawHeaderLines,
  refusalPage,
  relayCookiesOf,
  rewriteLocation,
  setCookieHeader,
  upstreamPortAllowed,
  upstreamRequestHeaders,
  webSocketOriginAllowed,
  withoutRelayCookie,
} from "./preview-gate";

describe("the relay's cookie in a Cookie header", () => {
  it("finds every value of it and nothing else", () => {
    expect(relayCookiesOf(undefined)).toEqual([]);
    expect(relayCookiesOf("a=1; b=2")).toEqual([]);
    expect(relayCookiesOf(`a=1; ${RELAY_COOKIE}=x; ${RELAY_COOKIE}=y;bad`)).toEqual(["x", "y"]);
    expect(relayCookiesOf(`=${RELAY_COOKIE}; x${RELAY_COOKIE}=z`)).toEqual([]);
  });

  it("is removed before the app sees the header, and the rest kept", () => {
    expect(withoutRelayCookie(undefined)).toBeUndefined();
    expect(withoutRelayCookie(`${RELAY_COOKIE}=x`)).toBeUndefined();
    expect(withoutRelayCookie(`a=1; ${RELAY_COOKIE}=x;  ; b=2`)).toBe("a=1; b=2");
  });
});

describe("the Fetch Metadata gate", () => {
  it("serves same-origin in both modes", () => {
    expect(fetchSiteVerdict("frame", "same-origin")).toBe("allow");
    expect(fetchSiteVerdict("tab", "same-origin")).toBe("allow");
  });

  it("serves an address-bar visit (none) in a tab only", () => {
    expect(fetchSiteVerdict("tab", "none")).toBe("allow");
    expect(fetchSiteVerdict("frame", "none")).toBe("none_in_frame");
  });

  it("refuses same-site, cross-site, unknown, and absent", () => {
    for (const mode of ["frame", "tab"] as const) {
      expect(fetchSiteVerdict(mode, "same-site")).toBe("same_site");
      expect(fetchSiteVerdict(mode, "cross-site")).toBe("cross_site");
      expect(fetchSiteVerdict(mode, "SAME-ORIGIN")).toBe("unknown");
      expect(fetchSiteVerdict(mode, ["same-origin", "same-origin"])).toBe("unknown");
      expect(fetchSiteVerdict(mode, undefined)).toBe("absent");
    }
  });
});

describe("Fetch Metadata for a request and a handshake", () => {
  it("lets a handshake with no Sec-Fetch-Site through to its Origin check, and nothing else", () => {
    expect(fetchMetadataAllows("frame", undefined, true)).toBe(true);
    expect(fetchMetadataAllows("frame", undefined, false)).toBe(false);
    expect(fetchMetadataAllows("frame", "same-origin", false)).toBe(true);
    expect(fetchMetadataAllows("frame", "same-site", true)).toBe(false);
    expect(fetchMetadataAllows("tab", "cross-site", true)).toBe(false);
    expect(fetchMetadataAllows("frame", "none", true)).toBe(false);
  });
});

describe("the WebSocket Origin rule", () => {
  it("needs Origin to be the preview's own origin, in the relay's scheme", () => {
    expect(webSocketOriginAllowed("https://p.modal.host", "p.modal.host", "https")).toBe(true);
    expect(webSocketOriginAllowed("http://127.0.0.1:9", "127.0.0.1:9", "http")).toBe(true);
    expect(webSocketOriginAllowed("http://p.modal.host", "p.modal.host", "https")).toBe(false);
    expect(webSocketOriginAllowed("https://q.modal.host", "p.modal.host", "https")).toBe(false);
    expect(webSocketOriginAllowed(undefined, "p.modal.host", "https")).toBe(false);
    expect(webSocketOriginAllowed("https://p.modal.host", undefined, "https")).toBe(false);
  });
});

describe("the app's port", () => {
  it("refuses OnCue's ports and the bridge's own listeners", () => {
    const own = new Set([40123, 40124]);
    expect(upstreamPortAllowed(5173, own)).toBe(true);
    for (const port of [PREVIEW_RELAY_PORT, 4096, 5432, 6379, 40123, 80, 70000, 5173.5]) {
      expect(upstreamPortAllowed(port, own)).toBe(false);
    }
  });
});

describe("request headers to the app", () => {
  it("drops the relay cookie, hop-by-hop and forwarding headers, and sets Host and forwarding", () => {
    const out = upstreamRequestHeaders(
      {
        host: "p.modal.host",
        cookie: `app=1; ${RELAY_COOKIE}=secret`,
        connection: "keep-alive, x-private",
        "x-private": "hop",
        "keep-alive": "timeout=5",
        "proxy-authorization": "Basic x",
        te: "trailers",
        forwarded: "for=evil",
        "x-forwarded-for": "1.2.3.4",
        "x-forwarded-host": "evil.example",
        "sec-fetch-site": "same-origin",
        accept: "text/html",
      },
      { port: 5173, previewHost: "p.modal.host", scheme: "https", upgrade: false },
    );
    expect(out).toEqual({
      cookie: "app=1",
      "sec-fetch-site": "same-origin",
      accept: "text/html",
      host: "localhost:5173",
      "x-forwarded-host": "p.modal.host",
      "x-forwarded-proto": "https",
    });
    expect(JSON.stringify(out)).not.toContain("secret");
  });

  it("leaves out Cookie when only the relay's was sent, and keeps the upgrade on a handshake", () => {
    const out = upstreamRequestHeaders(
      {
        host: "p.modal.host",
        cookie: `${RELAY_COOKIE}=secret`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "k",
      },
      { port: 5173, previewHost: "p.modal.host", scheme: "https", upgrade: true },
    );
    expect(out.cookie).toBeUndefined();
    expect(out).toMatchObject({
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": "k",
    });
    const defaulted = upstreamRequestHeaders(
      { host: "h" },
      { port: 1, previewHost: "h", scheme: "http", upgrade: true },
    );
    expect(defaulted.upgrade).toBe("websocket");
  });

  it("gives the app a handshake's Origin as its own loopback origin, and leaves any other request's alone", () => {
    const browser = { host: "p.modal.host", origin: "https://p.modal.host" };
    const base = { port: 3000, previewHost: "p.modal.host", scheme: "https" as const };
    // A dev server compares this with the origins it trusts, which are its own.
    const handshake = upstreamRequestHeaders(browser, { ...base, upgrade: true });
    expect(handshake.origin).toBe("http://localhost:3000");
    expect(handshake.host).toBe("localhost:3000");
    // A form post or a fetch keeps the browser's Origin, which the forwarded host matches.
    const post = upstreamRequestHeaders(browser, { ...base, upgrade: false });
    expect(post.origin).toBe("https://p.modal.host");
    expect(post["x-forwarded-host"]).toBe("p.modal.host");
    // A handshake that carried none is given none.
    const bare = upstreamRequestHeaders({ host: "p.modal.host" }, { ...base, upgrade: true });
    expect("origin" in bare).toBe(false);
  });

  it("asks for an unencoded body only for a page the picker may be added to", () => {
    const base = { port: 1, previewHost: "h", scheme: "http" as const, upgrade: false };
    const headers = { host: "h", "accept-encoding": "gzip, br" };
    expect(upstreamRequestHeaders(headers, base)["accept-encoding"]).toBe("gzip, br");
    expect(
      upstreamRequestHeaders(headers, { ...base, identityEncoding: false })["accept-encoding"],
    ).toBe("gzip, br");
    expect(
      upstreamRequestHeaders(headers, { ...base, identityEncoding: true })["accept-encoding"],
    ).toBe("identity");
  });
});

describe("response headers to the browser", () => {
  const frame = {
    mode: "frame" as const,
    frameAncestor: "https://oncue.example",
    previewOrigin: "https://p.modal.host",
    upstreamPort: 5173,
    upgrade: false,
  };

  it("strips hop-by-hop and the relay's cookie, and adds frame-ancestors in the panel", () => {
    const out = downstreamResponseHeaders(
      {
        "content-type": "text/html",
        connection: "keep-alive",
        "transfer-encoding": "chunked",
        "set-cookie": [`${RELAY_COOKIE}=forged; Path=/`, "app=1", ` __host-ONCUE_preview=x`],
      },
      frame,
    );
    expect(out).toEqual({
      "content-type": "text/html",
      "set-cookie": ["app=1"],
      "content-security-policy": "frame-ancestors https://oncue.example",
    });
  });

  it("drops Set-Cookie entirely when it only set the relay's, and keeps the app's own policy", () => {
    const out = downstreamResponseHeaders(
      {
        "set-cookie": [`${RELAY_COOKIE}`],
        "content-security-policy": "default-src 'self'",
      },
      frame,
    );
    expect(out["set-cookie"]).toBeUndefined();
    expect(out["content-security-policy"]).toEqual([
      "default-src 'self'",
      "frame-ancestors https://oncue.example",
    ]);
  });

  it("adds no policy in a tab, and keeps the upgrade on a 101", () => {
    const out = downstreamResponseHeaders(
      { upgrade: "websocket", connection: "Upgrade", "sec-websocket-accept": "a" },
      { ...frame, mode: "tab", upgrade: true },
    );
    expect(out).toEqual({
      "sec-websocket-accept": "a",
      connection: "Upgrade",
      upgrade: "websocket",
    });
    expect(downstreamResponseHeaders({}, { ...frame, mode: "tab", upgrade: true }).upgrade).toBe(
      "websocket",
    );
  });

  it("moves a loopback redirect onto the preview's origin", () => {
    expect(
      downstreamResponseHeaders({ location: "http://localhost:5173/next?a=1" }, frame).location,
    ).toBe("https://p.modal.host/next?a=1");
    expect(rewriteLocation("http://127.0.0.1:5173", "https://p", 5173)).toBe("https://p/");
    expect(rewriteLocation("https://localhost:5173#x", "https://p", 5173)).toBe("https://p#x");
    expect(rewriteLocation("https://127.0.0.1:5173?q", "https://p", 5173)).toBe("https://p?q");
    // Another port, a longer port, another host, and a relative path pass unchanged.
    expect(rewriteLocation("http://localhost:3000/x", "https://p", 5173)).toBe(
      "http://localhost:3000/x",
    );
    expect(rewriteLocation("http://localhost:51730/x", "https://p", 5173)).toBe(
      "http://localhost:51730/x",
    );
    expect(rewriteLocation("https://example.com/", "https://p", 5173)).toBe("https://example.com/");
    expect(rewriteLocation("/relative", "https://p", 5173)).toBe("/relative");
  });
});

describe("the relay's own answers", () => {
  it("sets a partitioned SameSite=None cookie in the panel and a Strict one in a tab", () => {
    expect(setCookieHeader("v", "frame")).toBe(
      `${RELAY_COOKIE}=v; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=43200`,
    );
    expect(setCookieHeader("v", "tab")).toBe(
      `${RELAY_COOKIE}=v; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200`,
    );
  });

  it("bounces to the stored path with a script its policy names by hash", () => {
    const page = bouncePage("/a</script><b>", "frame", "https://oncue.example");
    expect(page.body).not.toContain("</script><b>");
    const script = page.body.slice(
      page.body.indexOf("<script>") + 8,
      page.body.lastIndexOf("</script>"),
    );
    const hash = createHash("sha256").update(script).digest("base64");
    expect(page.headers["content-security-policy"]).toBe(
      `default-src 'none'; script-src 'sha256-${hash}'; frame-ancestors https://oncue.example`,
    );
    expect(page.headers).toMatchObject({
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    expect(
      bouncePage("/", "tab", "https://oncue.example").headers["content-security-policy"],
    ).toMatch(/frame-ancestors 'none'$/);
  });

  it("answers each refusal with fixed bytes", () => {
    expect(refusalPage("unauthenticated").status).toBe(401);
    expect(refusalPage("forbidden").status).toBe(403);
    expect(refusalPage("not_found").status).toBe(404);
    expect(refusalPage("app_not_declared").status).toBe(502);
    expect(refusalPage("app_port_refused").status).toBe(502);
    const down = refusalPage("app_not_running");
    expect(down.status).toBe(502);
    expect(down.headers["retry-after"]).toBe("2");
    expect(refusalPage("forbidden").headers["retry-after"]).toBeUndefined();
  });

  it("writes raw header lines, repeating multi-valued ones and skipping absent ones", () => {
    expect(rawHeaderLines({ a: "1", b: ["2", "3"], c: undefined, d: 4 })).toBe(
      "a: 1\r\nb: 2\r\nb: 3\r\nd: 4\r\n",
    );
  });
});
