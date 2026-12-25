import { describe, expect, it } from "vitest";
import { hasSessionCookie, isNativeClientRequest } from "./client-shape";

const url = "https://oncue.example/api/sessions";

describe("isNativeClientRequest", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly headers: Record<string, string>;
    readonly native: boolean;
  }> = [
    { name: "no headers at all", headers: {}, native: true },
    { name: "only a bearer", headers: { authorization: "Bearer t" }, native: true },
    {
      name: "a WebSocket upgrade with only a bearer",
      headers: { upgrade: "websocket", authorization: "Bearer t" },
      native: true,
    },
    {
      name: "an unrelated cookie",
      headers: { cookie: "__client_uat=1; theme=dark" },
      native: true,
    },
    {
      name: "a cookie whose name only starts with __session",
      headers: { cookie: "__sessionx=1" },
      native: true,
    },
    {
      name: "Origin, the request's own",
      headers: { origin: "https://oncue.example" },
      native: false,
    },
    { name: "Origin, a foreign one", headers: { origin: "https://evil.example" }, native: false },
    { name: "Origin, null", headers: { origin: "null" }, native: false },
    { name: "Origin, empty", headers: { origin: "" }, native: false },
    {
      name: "Sec-Fetch-Site same-origin",
      headers: { "sec-fetch-site": "same-origin" },
      native: false,
    },
    { name: "Sec-Fetch-Site none", headers: { "sec-fetch-site": "none" }, native: false },
    { name: "Sec-Fetch-Site same-site", headers: { "sec-fetch-site": "same-site" }, native: false },
    {
      name: "Sec-Fetch-Site cross-site",
      headers: { "sec-fetch-site": "cross-site" },
      native: false,
    },
    {
      name: "Sec-Fetch-Site, an unknown value",
      headers: { "sec-fetch-site": "other" },
      native: false,
    },
    { name: "a plain __session cookie", headers: { cookie: "__session=t" }, native: false },
    {
      name: "a suffixed __session_<suffix> cookie",
      headers: { cookie: "a=1; __session_abc=t" },
      native: false,
    },
    { name: "an empty __session cookie", headers: { cookie: "__session=" }, native: false },
    {
      name: "a bare __session_ name with no value",
      headers: { cookie: "__session_bare" },
      native: false,
    },
  ];

  for (const { name, headers, native } of cases) {
    it(`${native ? "accepts" : "refuses"}: ${name}`, () => {
      expect(isNativeClientRequest(new Request(url, { headers }))).toBe(native);
    });
  }
});

// React Native always puts the socket URL's own origin on its handshake, so an
// upgrade may carry exactly that one; nothing else about the rule loosens.
describe("isNativeClientRequest on a WebSocket upgrade", () => {
  const socketUrl = "https://oncue.example/ws/sessions/s/client";
  const own = "https://oncue.example";
  const upgrade = { upgrade: "websocket", authorization: "Bearer t" };
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly headers: Record<string, string>;
    readonly native: boolean;
  }> = [
    { name: "no Origin", headers: { ...upgrade }, native: true },
    { name: "the request's own Origin", headers: { ...upgrade, origin: own }, native: true },
    {
      name: "the own Origin, with the Upgrade token in another case",
      headers: { ...upgrade, upgrade: "WebSocket", origin: own },
      native: true,
    },
    {
      name: "a foreign Origin",
      headers: { ...upgrade, origin: "https://evil.example" },
      native: false,
    },
    { name: "Origin null", headers: { ...upgrade, origin: "null" }, native: false },
    { name: "an empty Origin", headers: { ...upgrade, origin: "" }, native: false },
    {
      name: "the own host on another scheme",
      headers: { ...upgrade, origin: "http://oncue.example" },
      native: false,
    },
    {
      name: "the own host on another port",
      headers: { ...upgrade, origin: "https://oncue.example:8443" },
      native: false,
    },
    {
      name: "the own origin with a trailing slash",
      headers: { ...upgrade, origin: "https://oncue.example/" },
      native: false,
    },
    {
      name: "the own Origin with Sec-Fetch-Site",
      headers: { ...upgrade, origin: own, "sec-fetch-site": "same-origin" },
      native: false,
    },
    {
      name: "the own Origin with a plain session cookie",
      headers: { ...upgrade, origin: own, cookie: "__session=t" },
      native: false,
    },
    {
      name: "the own Origin with a suffixed session cookie",
      headers: { ...upgrade, origin: own, cookie: "__session_abc=t" },
      native: false,
    },
    {
      name: "the own Origin on another Upgrade token, which is no WebSocket upgrade",
      headers: { authorization: "Bearer t", upgrade: "h2c", origin: own },
      native: false,
    },
  ];

  for (const { name, headers, native } of cases) {
    it(`${native ? "accepts" : "refuses"}: ${name}`, () => {
      expect(isNativeClientRequest(new Request(socketUrl, { headers }))).toBe(native);
    });
  }

  it("still refuses the request's own Origin on a request that is not an upgrade", () => {
    expect(
      isNativeClientRequest(
        new Request(socketUrl, { headers: { authorization: "Bearer t", origin: own } }),
      ),
    ).toBe(false);
  });
});

describe("hasSessionCookie", () => {
  it("is false with no cookie header", () => {
    expect(hasSessionCookie(null)).toBe(false);
  });

  it("finds the session cookie anywhere in the header, by name alone", () => {
    expect(hasSessionCookie("a=1;  __session=x ; b=2")).toBe(true);
    expect(hasSessionCookie("a=1; __session_k1=x")).toBe(true);
    expect(hasSessionCookie("a=__session; b=__session_x")).toBe(false);
  });
});
