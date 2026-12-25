import { PREVIEW_LIMITS, type ToBridgePreview } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { createPreviewAccess, sha256Hex } from "./preview-access";

function ticketFor(plain: string, overrides: Partial<ToBridgePreview> = {}): ToBridgePreview {
  return {
    action: "ticket",
    generation: 4,
    ticketHash: sha256Hex(plain),
    mode: "frame",
    path: "/about",
    ttlMs: PREVIEW_LIMITS.ticketTtlMs,
    frameAncestor: "https://oncue.example",
    ...overrides,
  };
}

function world() {
  let now = 1_000;
  let minted = 0;
  const access = createPreviewAccess({
    generation: 4,
    nowMs: () => now,
    newToken: () => {
      minted += 1;
      return `cookie_${minted}`;
    },
  });
  return {
    access,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("preview tickets", () => {
  it("holds a ticket for its own generation and refuses one for another", () => {
    const { access } = world();
    expect(access.hold(ticketFor("t1"))).toBe("held");
    expect(access.hold(ticketFor("t2", { generation: 5 }))).toBe("wrong_generation");
    expect(access.redeem("t2")).toBeNull();
    expect(access.sizes()).toEqual({ tickets: 1, cookies: 0 });
  });

  it("redeems once: a second redemption is refused", () => {
    const { access } = world();
    access.hold(ticketFor("t1"));
    const first = access.redeem("t1");
    expect(first).toEqual({
      cookie: "cookie_1",
      grant: {
        mode: "frame",
        path: "/about",
        frameAncestor: "https://oncue.example",
        expiresAtMs: 1_000 + PREVIEW_LIMITS.ticketTtlMs,
      },
    });
    expect(access.redeem("t1")).toBeNull();
    expect(access.sizes()).toEqual({ tickets: 0, cookies: 1 });
  });

  it("refuses an expired ticket and uses it up", () => {
    const { access, advance } = world();
    access.hold(ticketFor("t1", { ttlMs: 1000 }));
    advance(1000);
    expect(access.redeem("t1")).toBeNull();
    expect(access.sizes().tickets).toBe(0);
  });

  it("refuses an unknown ticket", () => {
    const { access } = world();
    expect(access.redeem("never-minted")).toBeNull();
  });

  it("keeps only the newest tickets past the bound", () => {
    const { access } = world();
    for (let i = 0; i <= PREVIEW_LIMITS.ticketsHeld; i += 1) {
      access.hold(ticketFor(`t${i}`));
    }
    expect(access.sizes().tickets).toBe(PREVIEW_LIMITS.ticketsHeld);
    expect(access.redeem("t0")).toBeNull();
    expect(access.redeem(`t${PREVIEW_LIMITS.ticketsHeld}`)).not.toBeNull();
  });

  it("re-holding the same hash replaces it rather than counting twice", () => {
    const { access } = world();
    access.hold(ticketFor("t1"));
    access.hold(ticketFor("t1", { mode: "tab" }));
    expect(access.sizes().tickets).toBe(1);
    expect(access.redeem("t1")?.grant.mode).toBe("tab");
  });
});

describe("preview cookies", () => {
  it("checks a live cookie and only as the value it was minted with", () => {
    const { access } = world();
    access.hold(ticketFor("t1", { mode: "tab" }));
    const redeemed = access.redeem("t1");
    expect(access.check(redeemed?.cookie ?? "")).toEqual({
      mode: "tab",
      frameAncestor: "https://oncue.example",
      expiresAtMs: 1_000 + PREVIEW_LIMITS.cookieLifeMs,
    });
    expect(access.check("cookie_2")).toBeNull();
    // The ticket itself is not a cookie.
    expect(access.check("t1")).toBeNull();
  });

  it("forgets a cookie once it expires", () => {
    const { access, advance } = world();
    access.hold(ticketFor("t1"));
    const cookie = access.redeem("t1")?.cookie ?? "";
    advance(PREVIEW_LIMITS.cookieLifeMs);
    expect(access.check(cookie)).toBeNull();
    expect(access.sizes().cookies).toBe(0);
  });

  it("keeps only the newest cookies past the bound", () => {
    const { access } = world();
    const cookies: string[] = [];
    for (let i = 0; i <= PREVIEW_LIMITS.cookiesHeld; i += 1) {
      access.hold(ticketFor(`t${i}`));
      cookies.push(access.redeem(`t${i}`)?.cookie ?? "");
    }
    expect(access.sizes().cookies).toBe(PREVIEW_LIMITS.cookiesHeld);
    expect(access.check(cookies[0] ?? "")).toBeNull();
    expect(access.check(cookies.at(-1) ?? "")).not.toBeNull();
  });

  it("mints random 32-byte cookies by default", () => {
    const access = createPreviewAccess({ generation: 1, nowMs: () => 0 });
    access.hold(ticketFor("t1", { generation: 1 }));
    const cookie = access.redeem("t1")?.cookie ?? "";
    expect(cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
