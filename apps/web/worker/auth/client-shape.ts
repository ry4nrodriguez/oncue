// What a request must look like before `verifyClerkSession` reads a bearer
// token from it (record 05). A bearer is never sent by a browser on its own, so
// cross-site request forgery does not reach it; this keeps browser-shaped
// requests off the path all the same, so the cookie stays a browser's only
// credential and the same-origin guard means what it meant.
//
// The HTTP API and the client WebSocket upgrade share this one predicate, so a
// change to what a native client may send is made here and nowhere else.

import { isWebSocketUpgrade } from "./same-origin";

export const SESSION_COOKIE_NAME = "__session";

/** `__session` or Clerk's suffixed `__session_<suffix>`, whatever the value. */
export function hasSessionCookie(cookieHeader: string | null): boolean {
  if (cookieHeader === null) {
    return false;
  }
  return cookieHeader.split(";").some((entry) => {
    const trimmed = entry.trim();
    const equals = trimmed.indexOf("=");
    const name = equals === -1 ? trimmed : trimmed.slice(0, equals);
    return name === SESSION_COOKIE_NAME || name.startsWith(`${SESSION_COOKIE_NAME}_`);
  });
}

/**
 * No `Sec-Fetch-Site`, no session cookie, and no `Origin`, except that a
 * WebSocket upgrade may carry exactly the request's own origin: React Native
 * always puts the socket URL's origin on its handshake, and a browser page
 * cannot put an Authorization header on a handshake at all.
 */
export function isNativeClientRequest(request: Request): boolean {
  if (request.headers.has("sec-fetch-site") || hasSessionCookie(request.headers.get("cookie"))) {
    return false;
  }
  const origin = request.headers.get("origin");
  if (origin === null) {
    return true;
  }
  return isWebSocketUpgrade(request) && origin === new URL(request.url).origin;
}
