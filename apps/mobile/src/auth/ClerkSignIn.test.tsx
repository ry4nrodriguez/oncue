import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render } from "@testing-library/react-native";
import type { ReactNode } from "react";
import { Text } from "react-native";
import { ClerkSignIn, clerkTokenCache } from "./ClerkSignIn";
import { createClerkAuth } from "./clerk";
import type { ClerkObject, HandOffResult } from "./clerk-port";

// Clerk's SDK is replaced by what its hooks hand a component, so the test
// drives the bridge alone: Clerk itself is exercised by the owner's sign-in.
const mockClerk: {
  isLoaded: boolean;
  clerk: ClerkObject;
  startSSOFlow: (params: unknown) => Promise<HandOffResult>;
  providerProps: Record<string, unknown> | null;
} = {
  isLoaded: false,
  clerk: {
    isSignedIn: true,
    session: { getToken: async () => "tok_1" },
    user: null,
    signOut: async () => undefined,
    addListener: () => () => undefined,
  },
  startSSOFlow: async () => ({ createdSessionId: null, authSessionResult: null }),
  providerProps: null,
};

jest.mock("@clerk/expo", () => ({
  ClerkProvider: (props: { children: ReactNode } & Record<string, unknown>) => {
    mockClerk.providerProps = props;
    return props.children;
  },
  useAuth: () => ({ isLoaded: mockClerk.isLoaded }),
  useClerk: () => mockClerk.clerk,
  useSSO: () => ({ startSSOFlow: mockClerk.startSSOFlow }),
}));

jest.mock("@clerk/expo/token-cache", () => ({ tokenCache: undefined }));

beforeEach(() => {
  mockClerk.isLoaded = false;
  mockClerk.providerProps = null;
});

describe("the bridge from Clerk's provider to the app's sign-in", () => {
  it("gives Clerk's provider the key and cache, and attaches Clerk once it has loaded", async () => {
    const auth = createClerkAuth({ forgetDevice: async () => undefined });
    const cache = clerkTokenCache();
    const tree = () => (
      <ClerkSignIn publishableKey="pk_test_x" auth={auth} cache={cache}>
        <Text>inside</Text>
      </ClerkSignIn>
    );
    const view = await render(tree());
    expect(view.getByText("inside")).toBeTruthy();
    expect(mockClerk.providerProps?.publishableKey).toBe("pk_test_x");
    expect(mockClerk.providerProps?.tokenCache).toBe(cache);
    expect(auth.state()).toBe("loading");

    mockClerk.isLoaded = true;
    await view.rerender(tree());
    expect(auth.state()).toBe("signed_in");
    expect(await auth.token()).toBe("tok_1");
  });

  it("hands off through the newest sign-in Clerk's hooks gave", async () => {
    const auth = createClerkAuth({ forgetDevice: async () => undefined });
    const first = jest.fn(
      async (_params: unknown): Promise<HandOffResult> => ({
        createdSessionId: null,
        authSessionResult: null,
      }),
    );
    const newest = jest.fn(
      async (_params: unknown): Promise<HandOffResult> => ({
        createdSessionId: null,
        authSessionResult: { type: "cancel" },
      }),
    );
    mockClerk.isLoaded = true;
    mockClerk.startSSOFlow = first;
    const tree = () => (
      <ClerkSignIn publishableKey="pk_test_x" auth={auth} cache={clerkTokenCache()}>
        {null}
      </ClerkSignIn>
    );
    const view = await render(tree());
    mockClerk.startSSOFlow = newest;
    await view.rerender(tree());
    expect(await auth.signIn("google")).toBe(false);
    expect(first).not.toHaveBeenCalled();
    expect(newest).toHaveBeenCalledWith({ strategy: "oauth_google" });
  });

  it("takes Clerk back when the provider goes away", async () => {
    const auth = createClerkAuth({ forgetDevice: async () => undefined });
    mockClerk.isLoaded = true;
    const view = await render(
      <ClerkSignIn publishableKey="pk_test_x" auth={auth} cache={clerkTokenCache()}>
        {null}
      </ClerkSignIn>,
    );
    expect(auth.state()).toBe("signed_in");
    await view.unmount();
    expect(auth.state()).toBe("signed_out");
  });
});
