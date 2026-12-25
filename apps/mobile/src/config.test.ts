import { describe, expect, it } from "@jest/globals";
import { parseAppConfig } from "./config";

describe("the build's configuration at run time", () => {
  it("reads the stand-in local build and a deployment build", () => {
    expect(
      parseAppConfig({ oncue: { origin: "http://localhost:6273", signIn: "stand-in" } }),
    ).toEqual({
      origin: "http://localhost:6273",
      signIn: "stand-in",
    });
    expect(
      parseAppConfig({
        oncue: {
          origin: "https://oncue.example.com",
          signIn: "clerk",
          clerkPublishableKey: "pk_test_x",
        },
      }),
    ).toEqual({
      origin: "https://oncue.example.com",
      signIn: "clerk",
      clerkPublishableKey: "pk_test_x",
    });
  });

  it("refuses a build with no or a malformed configuration", () => {
    expect(parseAppConfig(undefined)).toBeNull();
    expect(parseAppConfig({})).toBeNull();
    expect(
      parseAppConfig({ oncue: { origin: "http://localhost:6273", signIn: "magic" } }),
    ).toBeNull();
  });

  it("refuses a Clerk build with no publishable key rather than falling back to the stand-in", () => {
    expect(
      parseAppConfig({ oncue: { origin: "https://oncue.example.com", signIn: "clerk" } }),
    ).toBeNull();
    expect(
      parseAppConfig({
        oncue: { origin: "http://localhost:6273", signIn: "clerk", clerkPublishableKey: "" },
      }),
    ).toBeNull();
    // A key beside the stand-in is ignored by sign-in; the build reads as it did.
    expect(
      parseAppConfig({
        oncue: { origin: "http://localhost:6273", signIn: "stand-in", clerkPublishableKey: "pk_x" },
      }),
    ).toEqual({ origin: "http://localhost:6273", signIn: "stand-in", clerkPublishableKey: "pk_x" });
  });
});
