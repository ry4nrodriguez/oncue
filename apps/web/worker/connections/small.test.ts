import { describe, expect, it } from "vitest";
import { deriveKeyring, openCredential, sealCredential } from "../broker/envelope";
import { flowContext, grantContext } from "./envelope-context";
import { pkceChallenge, randomToken, sha256Hex } from "./random";
import { PHONE_RETURN, resolveReturnAddress, withOutcome } from "./return-address";

describe("random values", () => {
  it("makes 43-character base64url tokens that differ", () => {
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(a);
  });

  it("computes RFC 7636's S256 example and a hex hash", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("envelope contexts", () => {
  it("a value sealed as one kind or row does not open as another", async () => {
    const keyring = await deriveKeyring(`1:${"A".repeat(43)}`, "credential");
    if (keyring.kind !== "ok") {
      throw new Error("keyring");
    }
    const sealed = await sealCredential(
      keyring.keyring,
      grantContext("tc_1", "wsp_1", "refresh_token"),
      "token",
    );
    const attempts = [
      grantContext("tc_1", "wsp_1", "access_token"),
      grantContext("tc_2", "wsp_1", "refresh_token"),
      grantContext("tc_1", "wsp_2", "refresh_token"),
      flowContext("tc_1", "wsp_1", "flow_code"),
    ];
    for (const context of attempts) {
      expect((await openCredential(keyring.keyring, context, sealed)).kind).toBe("tampered");
    }
    const right = await openCredential(
      keyring.keyring,
      grantContext("tc_1", "wsp_1", "refresh_token"),
      sealed,
    );
    expect(right).toEqual({ kind: "ok", plaintext: "token" });
    expect(flowContext("f", "w", "flow_verifier").provider).toBe("tool_flow_verifier");
  });
});

describe("return addresses", () => {
  const base = { origin: "https://oncue.example", envName: "hosted" };

  it("sends the web to its own Settings page and the phone to its scheme", () => {
    expect(
      resolveReturnAddress({ ...base, returnTo: "web", returnAddress: "https://evil" }),
    ).toEqual({
      ok: true,
      address: "https://oncue.example/settings/connections",
      client: "web",
    });
    for (const returnAddress of [undefined, null, PHONE_RETURN]) {
      expect(resolveReturnAddress({ ...base, returnTo: "phone", returnAddress })).toEqual({
        ok: true,
        address: PHONE_RETURN,
        client: "phone",
      });
    }
  });

  it("accepts Expo Go's address only on a local stack, a private host, and the one path", () => {
    const local = { ...base, envName: "local", returnTo: "phone" };
    for (const address of [
      "exp://192.168.1.20:8081/--/connections/finished",
      "exp://10.0.0.2:8081/--/connections/finished",
      "exp://172.20.0.2:8081/--/connections/finished",
      "exp://127.0.0.1:8081/--/connections/finished",
      "exp://localhost:8081/--/connections/finished",
    ]) {
      expect(resolveReturnAddress({ ...local, returnAddress: address }).ok).toBe(true);
    }
    for (const address of [
      "exp://8.8.8.8:8081/--/connections/finished",
      "exp://172.32.0.1:8081/--/connections/finished",
      "exp://192.168.1.20:8081/--/elsewhere",
      "exp://192.168.1.20:8081/--/connections/finished?x=1",
      "exp://192.168.1.20:8081/--/connections/finished#x",
      "exp://u@192.168.1.20:8081/--/connections/finished",
      "exp://evil.example:8081/--/connections/finished",
      "exp://1.2.3:8081/--/connections/finished",
      "https://192.168.1.20/--/connections/finished",
      "not a url",
      42,
    ]) {
      expect(resolveReturnAddress({ ...local, returnAddress: address }).ok).toBe(false);
    }
    expect(
      resolveReturnAddress({
        ...base,
        returnTo: "phone",
        returnAddress: "exp://192.168.1.20:8081/--/connections/finished",
      }).ok,
    ).toBe(false);
    expect(
      resolveReturnAddress({ ...base, returnTo: "desktop", returnAddress: undefined }).ok,
    ).toBe(false);
  });

  it("puts the outcome in a fragment for the web and a query for an app", () => {
    expect(withOutcome("https://o.example/settings/connections", { result: "ended" })).toBe(
      "https://o.example/settings/connections#result=ended",
    );
    expect(withOutcome(PHONE_RETURN, { flow: "f", finish: "x" })).toBe(
      `${PHONE_RETURN}?flow=f&finish=x`,
    );
  });
});
