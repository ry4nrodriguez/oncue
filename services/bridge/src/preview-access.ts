/**
 * Who may see the live preview (record 09, "Previews"): the tickets the
 * session object minted and the cookies they bought, in this process's memory
 * alone. The object sends only a ticket's SHA-256; the browser brings the
 * ticket itself once, and gets a cookie whose value is kept only as a hash
 * too. Both stores are bounded, and both end with the process, which is the
 * sandbox generation: a new generation starts with neither.
 */

import { createHash, randomBytes } from "node:crypto";
import { PREVIEW_LIMITS, type PreviewMode, type ToBridgePreview } from "@oncue/protocol";

export interface TicketGrant {
  readonly mode: PreviewMode;
  readonly path: string;
  readonly frameAncestor: string;
  readonly expiresAtMs: number;
}

export interface CookieGrant {
  readonly mode: PreviewMode;
  readonly frameAncestor: string;
  readonly expiresAtMs: number;
}

export interface PreviewAccessDeps {
  /** The generation this sandbox runs; a ticket for any other is refused. */
  readonly generation: number;
  readonly nowMs: () => number;
  /** A fresh cookie value; 32 random bytes as base64url unless a test says otherwise. */
  readonly newToken?: () => string;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Adds to a bounded map, dropping the oldest entries past `limit`. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value as string;
    map.delete(oldest);
  }
}

export interface PreviewAccess {
  /** The object's ticket frame: held, or refused for another generation. */
  hold(message: ToBridgePreview): "held" | "wrong_generation";
  /**
   * The browser's ticket. Used up whether or not it was valid; a valid one
   * buys a cookie, whose value is returned once and kept only as a hash.
   */
  redeem(ticket: string): { readonly cookie: string; readonly grant: TicketGrant } | null;
  /** A cookie's grant while it lives, else null. */
  check(cookie: string): CookieGrant | null;
  /** For tests and one diagnostic line; never a ticket, cookie, or hash. */
  sizes(): { readonly tickets: number; readonly cookies: number };
}

export function createPreviewAccess(deps: PreviewAccessDeps): PreviewAccess {
  const tickets = new Map<string, TicketGrant>();
  const cookies = new Map<string, CookieGrant>();
  const newToken = deps.newToken ?? randomToken;
  return {
    hold(message) {
      if (message.generation !== deps.generation) {
        return "wrong_generation";
      }
      boundedSet(
        tickets,
        message.ticketHash,
        {
          mode: message.mode,
          path: message.path,
          frameAncestor: message.frameAncestor,
          expiresAtMs: deps.nowMs() + message.ttlMs,
        },
        PREVIEW_LIMITS.ticketsHeld,
      );
      return "held";
    },
    redeem(ticket) {
      const hash = sha256Hex(ticket);
      const grant = tickets.get(hash);
      tickets.delete(hash);
      if (grant === undefined || deps.nowMs() >= grant.expiresAtMs) {
        return null;
      }
      const cookie = newToken();
      boundedSet(
        cookies,
        sha256Hex(cookie),
        {
          mode: grant.mode,
          frameAncestor: grant.frameAncestor,
          expiresAtMs: deps.nowMs() + PREVIEW_LIMITS.cookieLifeMs,
        },
        PREVIEW_LIMITS.cookiesHeld,
      );
      return { cookie, grant };
    },
    check(cookie) {
      const hash = sha256Hex(cookie);
      const grant = cookies.get(hash);
      if (grant === undefined) {
        return null;
      }
      if (deps.nowMs() >= grant.expiresAtMs) {
        cookies.delete(hash);
        return null;
      }
      return grant;
    },
    sizes: () => ({ tickets: tickets.size, cookies: cookies.size }),
  };
}
