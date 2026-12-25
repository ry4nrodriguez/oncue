// Verifies a Clerk session token against the public JWT key, with no secret
// key and no network call. `@clerk/backend` exports only a `verifyToken` that
// throws on a bad or expired token, so each `catch` below turns that into
// `unverified`; nothing in `worker/auth/` throws.
//
// A browser presents the token as the session cookie, with the request's own
// origin as the only authorized party (record 01). A native client presents it
// as `Authorization: Bearer`, and only from a request no browser page could
// have sent (`isNativeClientRequest`). An Authorization header never falls back
// to the cookie (record 05).

import { verifyToken } from "@clerk/backend";
import { isNativeClientRequest, SESSION_COOKIE_NAME } from "./client-shape";

export type ClerkVerification =
  | { readonly kind: "verified"; readonly subject: string }
  | { readonly kind: "unverified" };

const UNVERIFIED: ClerkVerification = { kind: "unverified" };

/**
 * Plain `__session` first, then any `__session_<suffix>`: Clerk's client may
 * write only the suffixed form. The name proves nothing; the first candidate
 * that verifies wins.
 */
function sessionCookieCandidates(cookieHeader: string | null): readonly string[] {
  if (cookieHeader === null) {
    return [];
  }
  const cookies = cookieHeader.split(";").map((entry) => entry.trim());
  const plain: string[] = [];
  const suffixed: string[] = [];
  for (const entry of cookies) {
    if (entry.startsWith(`${SESSION_COOKIE_NAME}=`)) {
      plain.push(decodeURIComponent(entry.slice(SESSION_COOKIE_NAME.length + 1)));
    } else if (entry.startsWith(`${SESSION_COOKIE_NAME}_`)) {
      const equals = entry.indexOf("=");
      if (equals > 0) {
        suffixed.push(decodeURIComponent(entry.slice(equals + 1)));
      }
    }
  }
  return [...plain, ...suffixed];
}

/** RFC 6750's `b64token` after exactly `Bearer ` and nothing else. */
const BEARER_HEADER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/;

/**
 * A native token is expected to carry no authorized party, so an absent `azp`
 * passes; one that is present must still name this origin. `verifyToken` is
 * given no `authorizedParties` because it would refuse the absent claim.
 */
async function verifyBearer(
  request: Request,
  authorization: string,
  jwtKey: string,
): Promise<ClerkVerification> {
  if (!isNativeClientRequest(request)) {
    return UNVERIFIED;
  }
  const token = BEARER_HEADER.exec(authorization)?.[1];
  if (token === undefined) {
    return UNVERIFIED;
  }
  let claims: Awaited<ReturnType<typeof verifyToken>>;
  try {
    claims = await verifyToken(token, { jwtKey });
  } catch {
    return UNVERIFIED;
  }
  const authorizedParty: unknown = claims.azp;
  if (authorizedParty !== undefined && authorizedParty !== new URL(request.url).origin) {
    return UNVERIFIED;
  }
  return { kind: "verified", subject: claims.sub };
}

export async function verifyClerkSession(
  request: Request,
  jwtKey: string,
): Promise<ClerkVerification> {
  const authorization = request.headers.get("authorization");
  if (authorization !== null) {
    return verifyBearer(request, authorization, jwtKey);
  }
  const origin = new URL(request.url).origin;
  for (const token of sessionCookieCandidates(request.headers.get("cookie"))) {
    try {
      const claims = await verifyToken(token, { jwtKey, authorizedParties: [origin] });
      return { kind: "verified", subject: claims.sub };
    } catch {
      // A stale or foreign cookie beside the live one is ordinary.
    }
  }
  return { kind: "unverified" };
}
