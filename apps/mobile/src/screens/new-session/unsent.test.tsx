import { describe, expect, it } from "@jest/globals";
import { act, render } from "@testing-library/react-native";
import { createEventCache } from "../../cache/cache";
import { memoryDatabase } from "../../cache/memory-database.test-helper";
import { type Services, ServicesProvider } from "../../services";
import { NewSessionProvider, useNewSessionState } from "./NewSessionContext";
import { forgetUnsent } from "./unsent";

async function opened() {
  let unconfirmed = false;
  const services: Services = {
    config: { origin: "http://localhost:6273", signIn: "stand-in" },
    auth: {
      available: true,
      state: () => (unconfirmed ? "signed_out" : "signed_in"),
      unconfirmed: () => unconfirmed,
      subscribe: () => () => undefined,
      restore: async () => undefined,
      signIn: async () => true,
      token: async () => null,
      refresh: async () => false,
      signOut: async () => undefined,
    },
    api: {
      request: async () => ({ kind: "unreachable" }),
      requestRaw: async () => ({ kind: "unreachable" }),
    },
    cache: await createEventCache(memoryDatabase()),
    network: { isOffline: () => false, subscribe: () => () => undefined },
  };
  let state: ReturnType<typeof useNewSessionState> | null = null;
  function Reader() {
    state = useNewSessionState();
    return null;
  }
  const open = () =>
    render(
      <ServicesProvider value={services}>
        <NewSessionProvider>
          <Reader />
        </NewSessionProvider>
      </ServicesProvider>,
    );
  return {
    open,
    text: () => state?.text,
    type: (text: string) => act(async () => state?.setText(text)),
    setUnconfirmed: (value: boolean) => {
      unconfirmed = value;
    },
  };
}

describe("words typed before sign-in was confirmed", () => {
  it("are there again when the screen had to go only because sign-in could not be confirmed", async () => {
    const app = await opened();
    const first = await app.open();
    await app.type("Fix the flaky test");
    app.setUnconfirmed(true);
    await first.unmount();
    app.setUnconfirmed(false);
    const second = await app.open();
    expect(app.text()).toBe("Fix the flaky test");

    // Left by the person this time, so the next opening starts empty as before.
    await second.unmount();
    await app.open();
    expect(app.text()).toBe("");
  });

  it("are gone once the account is signed out", async () => {
    const app = await opened();
    const first = await app.open();
    await app.type("Fix the flaky test");
    app.setUnconfirmed(true);
    await first.unmount();
    forgetUnsent();
    await app.open();
    expect(app.text()).toBe("");
  });
});
