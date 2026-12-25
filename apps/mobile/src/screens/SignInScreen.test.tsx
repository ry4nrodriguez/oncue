import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { processColor } from "react-native";
import type { Auth, SignInProvider } from "../auth/auth";
import { createEventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { type Services, ServicesProvider } from "../services";
import { ThemeProvider } from "../theme/theme";
import { DARK } from "../theme/tokens";
import { hostOf, SignInScreen } from "./SignInScreen";

function auth(
  available: boolean,
  signIn: (provider?: SignInProvider) => Promise<boolean>,
  providers?: readonly SignInProvider[],
): Auth {
  return {
    available,
    ...(providers === undefined ? {} : { providers }),
    state: () => "signed_out",
    subscribe: () => () => undefined,
    restore: async () => undefined,
    signIn,
    token: async () => null,
    refresh: async () => false,
    signOut: async () => undefined,
  };
}

async function show(value: Auth, origin = "http://localhost:6473", scheme?: "dark") {
  const services: Services = {
    config: { origin, signIn: value.providers === undefined ? "stand-in" : "clerk" },
    auth: value,
    api: {
      request: async () => ({ kind: "unreachable" }),
      requestRaw: async () => ({ kind: "unreachable" }),
    },
    cache: await createEventCache(memoryDatabase()),
    network: { isOffline: () => false, subscribe: () => () => undefined },
  };
  await render(
    <ThemeProvider scheme={scheme ?? null}>
      <ServicesProvider value={services}>
        <SignInScreen />
      </ServicesProvider>
    </ThemeProvider>,
  );
}

describe("the sign-in screen", () => {
  it("shows the mark, the line, and where it signs in, and signs in on Continue", async () => {
    const signIn = jest.fn(async () => true);
    await show(auth(true, signIn));
    expect(screen.getByLabelText("OnCue")).toBeTruthy();
    expect(screen.getByText("Agents on your cue.")).toBeTruthy();
    expect(screen.getByText("localhost:6473")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Continue" }));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(signIn).toHaveBeenCalledWith();
  });

  it("says so when the local stack does not answer", async () => {
    await show(auth(true, async () => false));
    await fireEvent.press(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText(/local stack didn't answer/)).toBeTruthy();
  });

  it("offers no sign-in where the build has none", async () => {
    await show(auth(false, async () => true));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/no way to sign in/)).toBeTruthy();
    expect(hostOf("https://oncue.example.com")).toBe("oncue.example.com");
  });

  it("offers one button per account with Clerk, GitHub first with its mark, and signs in with the one pressed", async () => {
    const signIn = jest.fn(async (_provider?: SignInProvider) => true);
    await show(auth(true, signIn, ["github", "google"]), "https://oncue.example.com");
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    const github = screen.getByRole("button", { name: "Continue with GitHub" });
    expect(screen.getByTestId("brand-github")).toBeTruthy();
    expect(screen.getByText("oncue.example.com")).toBeTruthy();
    await fireEvent.press(github);
    expect(signIn).toHaveBeenLastCalledWith("github");
    await fireEvent.press(screen.getByRole("button", { name: "Continue with Google" }));
    expect(signIn).toHaveBeenLastCalledWith("google");
  });

  it("holds the other button while one sign-in runs, and says when it did not finish", async () => {
    let finish: (ok: boolean) => void = () => undefined;
    const signIn = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    await show(auth(true, signIn, ["github", "google"]));
    await fireEvent.press(screen.getByRole("button", { name: "Continue with GitHub" }));
    expect(screen.getByRole("button", { name: "Signing in…" })).toBeTruthy();
    const google = screen.getByRole("button", { name: "Continue with Google" });
    expect(google.props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(google);
    expect(signIn).toHaveBeenCalledTimes(1);
    finish(false);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText("Sign-in didn't finish. Try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue with GitHub" })).toBeTruthy();
  });

  it("draws the GitHub mark in the button's ink in dark mode", async () => {
    await show(
      auth(true, async () => true, ["github"]),
      "https://oncue.example.com",
      "dark",
    );
    // react-native-svg hands the native side a processed colour.
    expect(pathFill(screen.getByTestId("brand-github"))).toEqual({
      type: 0,
      payload: processColor(DARK.buttonText),
    });
  });
});

type Node = { readonly props?: Record<string, unknown>; readonly children?: readonly unknown[] };

/** The fill of the first drawn path under `node`. */
function pathFill(node: unknown): unknown {
  if (typeof node !== "object" || node === null) {
    return undefined;
  }
  const { props, children } = node as Node;
  if (props?.d !== undefined) {
    return props.fill;
  }
  for (const child of children ?? []) {
    const fill = pathFill(child);
    if (fill !== undefined) {
      return fill;
    }
  }
  return undefined;
}
