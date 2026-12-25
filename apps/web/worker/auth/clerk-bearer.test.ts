// The bearer path of `verifyClerkSession`: a native client's Clerk session
// token in `Authorization`, taken only from a request no browser page could
// have sent (record 05). The cookie path's own tests are in `clerk.test.ts`.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type ClerkDouble, createClerkDouble, sessionClaims } from "../test/clerk-double";
import { actorUserId, actorWorkspaceId } from "./actor";
import { createAllowlistCache } from "./allowlist";
import { authorizeActor } from "./authorize";
import { verifyClerkSession } from "./clerk";
import { deriveUserId, deriveWorkspaceId } from "./register";

const url = "https://oncue.example/api/sessions";
const origin = "https://oncue.example";
const VERIFIED_A = { kind: "verified", subject: "user_a" } as const;
const UNVERIFIED = { kind: "unverified" } as const;

function bearerRequest(token: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers: { authorization: `Bearer ${token}`, ...headers } });
}

/** `sessionClaims` with some claims replaced, or removed when given `undefined`. */
function claimsWith(overrides: Record<string, unknown>): Record<string, unknown> {
  const claims: Record<string, unknown> = { ...sessionClaims("user_a", origin, 3600) };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete claims[name];
    } else {
      claims[name] = value;
    }
  }
  return claims;
}

async function verify(double: ClerkDouble, request: Request) {
  return verifyClerkSession(request, double.jwtKey);
}

describe("verifyClerkSession: a bearer from a native client", () => {
  it("verifies a native-shaped request whose token names this origin", async () => {
    const double = await createClerkDouble();

    expect(await verify(double, bearerRequest(await double.tokenFor("user_a", url)))).toEqual(
      VERIFIED_A,
    );
  });

  it("verifies a token with no authorized party, as a native token is expected to be", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({ azp: undefined }));

    expect(await verify(double, bearerRequest(token))).toEqual(VERIFIED_A);
  });

  it("verifies the same subject on a WebSocket upgrade", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(await verify(double, bearerRequest(token, { upgrade: "websocket" }))).toEqual(
      VERIFIED_A,
    );
  });

  it("ignores a cookie that is not a session cookie", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(await verify(double, bearerRequest(token, { cookie: "__client_uat=1" }))).toEqual(
      VERIFIED_A,
    );
  });
});

describe("verifyClerkSession: the authorized-party claim on a bearer", () => {
  it("refuses a token that names another origin", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", "https://evil.example/");

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses a token that names the same host on another scheme or port", async () => {
    const double = await createClerkDouble();
    for (const azp of ["http://oncue.example", "https://oncue.example:8443"]) {
      const token = await double.signClaims(claimsWith({ azp }));
      expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
    }
  });

  it("refuses an authorized party that is present but empty or not a string", async () => {
    const double = await createClerkDouble();
    for (const azp of ["", null, 0, false, [origin]]) {
      const token = await double.signClaims(claimsWith({ azp }));
      expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
    }
  });
});

describe("verifyClerkSession: a bearer on a WebSocket upgrade carrying an Origin", () => {
  const upgrade = { upgrade: "websocket" };

  it("verifies an upgrade carrying exactly the request's own Origin", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(await verify(double, bearerRequest(token, { ...upgrade, origin }))).toEqual(VERIFIED_A);
  });

  for (const other of [
    "https://evil.example",
    "null",
    "",
    "http://oncue.example",
    "https://oncue.example:8443",
  ]) {
    it(`refuses an upgrade carrying the Origin ${JSON.stringify(other)}`, async () => {
      const double = await createClerkDouble();
      const token = await double.tokenFor("user_a", url);

      expect(await verify(double, bearerRequest(token, { ...upgrade, origin: other }))).toEqual(
        UNVERIFIED,
      );
    });
  }

  it("refuses an upgrade with its own Origin and Sec-Fetch-Site", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);
    const headers = { ...upgrade, origin, "sec-fetch-site": "same-origin" };

    expect(await verify(double, bearerRequest(token, headers))).toEqual(UNVERIFIED);
  });

  it("refuses an upgrade with its own Origin beside a valid session cookie", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);
    const headers = { ...upgrade, origin, cookie: `__session=${token}` };

    expect(await verify(double, bearerRequest(token, headers))).toEqual(UNVERIFIED);
  });
});

describe("verifyClerkSession: a bearer from a browser-shaped request", () => {
  it("refuses a valid bearer sent with the request's own Origin on a request that is not an upgrade", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(await verify(double, bearerRequest(token, { origin }))).toEqual(UNVERIFIED);
  });

  it("refuses a valid bearer sent with a foreign Origin", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(await verify(double, bearerRequest(token, { origin: "https://evil.example" }))).toEqual(
      UNVERIFIED,
    );
  });

  for (const site of ["same-origin", "none", "same-site", "cross-site", "unknown"]) {
    it(`refuses a valid bearer sent with Sec-Fetch-Site: ${site}`, async () => {
      const double = await createClerkDouble();
      const token = await double.tokenFor("user_a", url);

      expect(await verify(double, bearerRequest(token, { "sec-fetch-site": site }))).toEqual(
        UNVERIFIED,
      );
    });
  }
});

describe("verifyClerkSession: a bearer beside a session cookie", () => {
  // Both are valid for the same subject, so a fallback to either would verify.
  it("refuses a valid bearer beside a valid plain __session cookie", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(await verify(double, bearerRequest(token, { cookie: `__session=${token}` }))).toEqual(
      UNVERIFIED,
    );
  });

  it("refuses a valid bearer beside a valid suffixed __session_<suffix> cookie", async () => {
    const double = await createClerkDouble();
    const token = await double.tokenFor("user_a", url);

    expect(
      await verify(double, bearerRequest(token, { cookie: `a=1; __session_maQXYLqq=${token}` })),
    ).toEqual(UNVERIFIED);
  });

  it("never falls back to a valid cookie when the Authorization header is malformed", async () => {
    const double = await createClerkDouble();
    const cookie = (await double.requestAs("user_a", url)).headers.get("cookie") ?? "";

    expect(
      await verify(double, new Request(url, { headers: { authorization: "Basic x", cookie } })),
    ).toEqual(UNVERIFIED);
  });
});

describe("verifyClerkSession: a malformed Authorization header", () => {
  const malformed: ReadonlyArray<{
    readonly name: string;
    readonly header: (t: string) => string;
  }> = [
    { name: "an empty header", header: () => "" },
    { name: "the scheme with no token", header: () => "Bearer" },
    { name: "the scheme and a space with no token", header: () => "Bearer " },
    { name: "a lower-case scheme", header: (t) => `bearer ${t}` },
    { name: "an upper-case scheme", header: (t) => `BEARER ${t}` },
    { name: "the Basic scheme", header: (t) => `Basic ${t}` },
    { name: "an unknown scheme", header: (t) => `Token ${t}` },
    { name: "a token with no scheme", header: (t) => t },
    { name: "two spaces after the scheme", header: (t) => `Bearer  ${t}` },
    { name: "a tab after the scheme", header: (t) => `Bearer\t${t}` },
    { name: "an extra part after the token", header: (t) => `Bearer ${t} extra` },
    { name: "two bearers, as two headers combine", header: (t) => `Bearer ${t}, Bearer ${t}` },
    { name: "a quoted token", header: (t) => `Bearer "${t}"` },
  ];

  for (const { name, header } of malformed) {
    it(`refuses ${name}`, async () => {
      const double = await createClerkDouble();
      const token = await double.tokenFor("user_a", url);

      expect(
        await verify(double, new Request(url, { headers: { authorization: header(token) } })),
      ).toEqual(UNVERIFIED);
    });
  }
});

describe("verifyClerkSession: a bearer token that does not verify", () => {
  it("refuses an expired token", async () => {
    const double = await createClerkDouble();

    expect(await verify(double, bearerRequest(await double.expiredFor("user_a", url)))).toEqual(
      UNVERIFIED,
    );
  });

  it("refuses a token that is not valid yet", async () => {
    const double = await createClerkDouble();
    const later = Math.floor(Date.now() / 1000) + 600;
    const token = await double.signClaims(claimsWith({ nbf: later, iat: later - 5 }));

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses a token issued in the future", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({ iat: Math.floor(Date.now() / 1000) + 600 }));

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses a token with no expiry", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({ exp: undefined }));

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses a token with no subject", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({ sub: undefined }));

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses a token signed with a foreign key", async () => {
    const double = await createClerkDouble();

    expect(await verify(double, bearerRequest(await double.forgedFor("user_a", url)))).toEqual(
      UNVERIFIED,
    );
  });

  it("refuses a token whose claims were changed after signing", async () => {
    const double = await createClerkDouble();
    const [header, , signature] = (await double.tokenFor("user_a", url)).split(".");
    const otherPayload = (await double.tokenFor("user_b", url)).split(".")[1];
    const tampered = `${header}.${otherPayload}.${signature}`;

    expect(await verify(double, bearerRequest(tampered))).toEqual(UNVERIFIED);
  });

  it("refuses a token whose header names a symmetric algorithm", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({}), { alg: "HS256", typ: "JWT" });

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses an unsigned token (alg none)", async () => {
    const double = await createClerkDouble();
    const [, payload] = (await double.tokenFor("user_a", url)).split(".");
    const header = btoa(JSON.stringify({ alg: "none", typ: "JWT" })).replace(/=+$/, "");

    expect(await verify(double, bearerRequest(`${header}.${payload}.`))).toEqual(UNVERIFIED);
  });

  it("refuses a token whose header names another RSA hash than it was signed with", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({}), { alg: "RS512", typ: "JWT" });

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  it("refuses a token typed as something other than a session JWT", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({}), { alg: "RS256", typ: "at+jwt" });

    expect(await verify(double, bearerRequest(token))).toEqual(UNVERIFIED);
  });

  for (const garbage of ["x", "not.a.jwt", "a.b.c.d", "..."]) {
    it(`refuses the non-token ${JSON.stringify(garbage)}`, async () => {
      const double = await createClerkDouble();

      expect(await verify(double, bearerRequest(garbage))).toEqual(UNVERIFIED);
    });
  }
});

describe("verifyClerkSession: the cookie path is unchanged by the bearer path", () => {
  it("still verifies a browser's cookie sent with its own Origin and Sec-Fetch-Site", async () => {
    const double = await createClerkDouble();
    const cookie = (await double.requestAs("user_a", url)).headers.get("cookie") ?? "";
    const request = new Request(url, {
      headers: { cookie, origin, "sec-fetch-site": "same-origin" },
    });

    expect(await verify(double, request)).toEqual(VERIFIED_A);
  });

  // The absent-claim allowance is the bearer path's alone.
  it("still refuses a cookie whose token carries no authorized party", async () => {
    const double = await createClerkDouble();
    const token = await double.signClaims(claimsWith({ azp: undefined }));

    expect(
      await verify(double, new Request(url, { headers: { cookie: `__session=${token}` } })),
    ).toEqual(UNVERIFIED);
  });
});

describe("authorizeActor with a bearer", () => {
  function envWith(overrides: { CLERK_JWT_KEY: string; ONCUE_USER_ALLOWLIST: string }): Env {
    return { ...env, ...overrides } as unknown as Env;
  }

  it("refuses a verified subject that is not on the allowlist", async () => {
    const double = await createClerkDouble();
    const request = bearerRequest(await double.tokenFor("bearer_not_allowed", url));

    expect(
      await authorizeActor(
        envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "someone_else" }),
        request,
        createAllowlistCache(),
      ),
    ).toEqual({ kind: "denied", reason: "not_allowlisted", clerkSubject: "bearer_not_allowed" });
  });

  it("refuses an unverified bearer as unauthenticated, before the allowlist", async () => {
    const double = await createClerkDouble();
    const request = bearerRequest(await double.tokenFor("bearer_allowed", url), { origin });

    expect(
      await authorizeActor(
        envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "bearer_allowed" }),
        request,
        createAllowlistCache(),
      ),
    ).toEqual({ kind: "denied", reason: "unauthenticated" });
  });

  it("resolves an allowlisted subject to the same user and workspace a cookie would", async () => {
    const subject = "bearer_same_workspace";
    const double = await createClerkDouble();
    const testEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });

    const byBearer = await authorizeActor(
      testEnv,
      bearerRequest(await double.tokenFor(subject, url)),
      createAllowlistCache(),
    );
    const byCookie = await authorizeActor(
      testEnv,
      await double.requestAs(subject, url),
      createAllowlistCache(),
    );

    if (byBearer.kind !== "authorized" || byCookie.kind !== "authorized") {
      throw new Error("expected both to authorize");
    }
    expect(actorUserId(byBearer.actor)).toBe(await deriveUserId(subject));
    expect(actorWorkspaceId(byBearer.actor)).toBe(await deriveWorkspaceId(subject));
    expect(byBearer.actor).toEqual(byCookie.actor);
  });
});
