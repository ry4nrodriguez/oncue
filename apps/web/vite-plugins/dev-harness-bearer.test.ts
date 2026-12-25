// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signLaneToken } from "../e2e/lane-auth.ts";
import { verifyClerkSession } from "../worker/auth/clerk.ts";
import { bearerTokenAnswer, DEV_BEARER_TOKEN_PATH, devServerOncueEnv } from "./dev-harness";

const minted = (as?: string) => ({ subject: as ?? "user_dev", token: "a.b.c" });

describe("devServerOncueEnv", () => {
  it("is the tracked config's local when nothing overrides it", () => {
    expect(devServerOncueEnv(undefined, undefined)).toBe("local");
    expect(devServerOncueEnv(undefined, "")).toBe("local");
  });

  it("is what .dev.vars says when it names one", () => {
    expect(devServerOncueEnv("local", undefined)).toBe("local");
    expect(devServerOncueEnv("hosted", undefined)).toBe("hosted");
  });

  it("is unknown under a named Cloudflare environment, whatever .dev.vars says", () => {
    expect(devServerOncueEnv(undefined, "hosted")).toBeNull();
    expect(devServerOncueEnv("local", "hosted")).toBeNull();
  });
});

describe("bearerTokenAnswer", () => {
  it("claims only its own path, without reading the environment for any other", () => {
    const unread = () => {
      throw new Error("read the environment for another path");
    };
    expect(bearerTokenAnswer("/dev/sign-in", unread, minted)).toBeNull();
    expect(bearerTokenAnswer("/dev/bearer-tokens", unread, minted)).toBeNull();
    expect(bearerTokenAnswer("/api/sessions", unread, minted)).toBeNull();
  });

  it("answers the token and its subject as JSON when the Worker's environment is local", () => {
    for (const url of [DEV_BEARER_TOKEN_PATH, `${DEV_BEARER_TOKEN_PATH}/`]) {
      expect(bearerTokenAnswer(url, () => "local", minted)).toEqual({
        status: 200,
        body: JSON.stringify({ token: "a.b.c", subject: "user_dev" }),
      });
    }
  });

  it("passes ?as= on as the subject", () => {
    const answer = bearerTokenAnswer(
      `${DEV_BEARER_TOKEN_PATH}?as=user_other`,
      () => "local",
      minted,
    );
    expect(JSON.parse(answer?.body ?? "{}")).toEqual({ token: "a.b.c", subject: "user_other" });
  });

  it("does not exist unless the environment is local, and mints nothing then", () => {
    const refused = () => {
      throw new Error("minted outside local");
    };
    for (const env of ["hosted", "", "LOCAL", null]) {
      expect(bearerTokenAnswer(DEV_BEARER_TOKEN_PATH, () => env, refused)).toEqual({
        status: 404,
        body: JSON.stringify({ error: "not_found" }),
      });
    }
  });

  it("answers 503 without the key when there is no signing key to mint with", () => {
    const missing = () => {
      throw new Error("no lane signing key in apps/web/.dev.vars");
    };
    expect(bearerTokenAnswer(DEV_BEARER_TOKEN_PATH, () => "local", missing)).toEqual({
      status: 503,
      body: JSON.stringify({ error: "no_signing_key" }),
    });
  });
});

// The stand-in token and the Worker's verifier, end to end: the lane's signer
// against `verifyClerkSession` with the matching public key, as on a local stack.
describe("the stand-in bearer token on the Worker's bearer path", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = JSON.stringify(privateKey.export({ format: "jwk" }));
  const jwtKey = publicKey.export({ format: "pem", type: "spki" }).toString();
  const url = "http://localhost:5173/api/sessions";

  it("verifies from a native-shaped request, with no authorized party in it", async () => {
    const token = signLaneToken(jwk, "user_dev", undefined, 300);
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    expect(payload).not.toHaveProperty("azp");

    const request = new Request(url, { headers: { authorization: `Bearer ${token}` } });
    expect(await verifyClerkSession(request, jwtKey)).toEqual({
      kind: "verified",
      subject: "user_dev",
    });
  });

  it("verifies on whatever origin the client reached the stack on", async () => {
    const token = signLaneToken(jwk, "user_dev", undefined, 300);
    const request = new Request("http://192.168.1.20:5173/api/sessions", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect((await verifyClerkSession(request, jwtKey)).kind).toBe("verified");
  });

  it("is refused from a browser-shaped request", async () => {
    const token = signLaneToken(jwk, "user_dev", undefined, 300);
    const request = new Request(url, {
      headers: { authorization: `Bearer ${token}`, origin: "http://localhost:5173" },
    });
    expect(await verifyClerkSession(request, jwtKey)).toEqual({ kind: "unverified" });
  });

  it("is refused as a cookie, where the authorized party is required", async () => {
    const token = signLaneToken(jwk, "user_dev", undefined, 300);
    const request = new Request(url, { headers: { cookie: `__session=${token}` } });
    expect(await verifyClerkSession(request, jwtKey)).toEqual({ kind: "unverified" });
  });

  it("leaves the sign-in cookie's token, which names the origin, verifying as before", async () => {
    const token = signLaneToken(jwk, "user_dev", "http://localhost:5173", 300);
    const request = new Request(url, { headers: { cookie: `__session=${token}` } });
    expect(await verifyClerkSession(request, jwtKey)).toEqual({
      kind: "verified",
      subject: "user_dev",
    });
  });
});
