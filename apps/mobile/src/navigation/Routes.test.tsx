/**
 * Nothing but the person, or a sign-out, moves them off a session screen:
 * a token refreshed after a refusal, an unreachable answer, and a list read
 * that drops sessions all leave the route where it is.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { router as navigation } from "expo-router";
import { act, renderRouter } from "expo-router/testing-library";
import { Text } from "react-native";
import Home, { resetLaunchForTests } from "../../app/index";
import { createApi, type HttpFetch } from "../api/request";
import { listSessions } from "../api/routes";
import type { TokenStore } from "../auth/auth";
import { createStandInAuth } from "../auth/stand-in";
import { createEventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { type Services, ServicesProvider } from "../services";
import { Routes } from "./Routes";

// The list itself reads the API, which would take this test's scripted answers.
jest.mock("../screens/SessionsScreen", () => {
  const { Text: MockText } = jest.requireActual<typeof import("react-native")>("react-native");
  return { SessionsScreen: () => <MockText>Home</MockText> };
});

function memoryStore(value: string | null): TokenStore {
  let kept = value;
  return {
    getItemAsync: async () => kept,
    setItemAsync: async (_key, next) => {
      kept = next;
    },
    deleteItemAsync: async () => {
      kept = null;
    },
  };
}

async function signedInApp(
  mint: () => "ok" | "fail",
  http: HttpFetch,
  initialUrl = "/sessions/sess_1",
) {
  let minted = 0;
  const auth = createStandInAuth({
    origin: "http://localhost:6273",
    store: memoryStore("tok_0"),
    fetch: async () => {
      minted += 1;
      return mint() === "ok"
        ? { ok: true, json: async () => ({ token: `tok_${minted}` }) }
        : { ok: false, json: async () => null };
    },
  });
  await auth.restore();
  const services: Services = {
    config: { origin: "http://localhost:6273", signIn: "stand-in" },
    auth,
    api: createApi({ origin: "http://localhost:6273", fetch: http, auth }),
    cache: await createEventCache(memoryDatabase()),
    network: { isOffline: () => false, subscribe: () => () => undefined },
  };
  const router = await renderRouter(
    {
      _layout: () => (
        <ServicesProvider value={services}>
          <Routes services={services} />
        </ServicesProvider>
      ),
      // The real home route, which sends a signed-out person to sign-in.
      index: Home,
      "sessions/index": () => <Text>Sessions list</Text>,
      "sessions/[id]": () => <Text>Session screen</Text>,
      new: () => <Text>New session screen</Text>,
      "sign-in": () => <Text>Sign in</Text>,
    },
    { initialUrl },
  );
  return { router, services };
}

describe("leaving a session screen", () => {
  it("does not happen on a token refresh, an unreachable answer, or a list that drops sessions", async () => {
    // A refused token, then OnCue unreachable, then a list without this session.
    const answers: Array<number | "down"> = [401, 200, "down", 200];
    const http: HttpFetch = async () => {
      const next = answers.shift() ?? 200;
      if (next === "down") {
        throw new Error("network down");
      }
      return { status: next, json: async () => ({ sessions: [] }) };
    };
    const { router, services } = await signedInApp(() => "ok", http);
    expect(router.getPathname()).toBe("/sessions/sess_1");

    await act(async () => {
      await listSessions(services.api);
    });
    expect(services.auth.state()).toBe("signed_in");
    expect(router.getPathname()).toBe("/sessions/sess_1");

    await act(async () => {
      expect(await listSessions(services.api)).toEqual({ kind: "unreachable" });
      expect(await listSessions(services.api)).toEqual({ kind: "listed", sessions: [] });
      await services.auth.refresh();
    });
    expect(router.getPathname()).toBe("/sessions/sess_1");
    expect(router.getByText("Session screen")).toBeTruthy();
  });

  it("happens when the account is signed out, to the sign-in screen", async () => {
    const { router, services } = await signedInApp(
      () => "fail",
      async () => ({ status: 200, json: async () => null }),
    );
    await act(async () => {
      await services.auth.refresh();
    });
    expect(router.getPathname()).toBe("/sign-in");
  });
});

describe("opening the app", () => {
  it("lands on the new-session screen once per launch, with the list behind it", async () => {
    resetLaunchForTests();
    const { router } = await signedInApp(
      () => "ok",
      async () => ({ status: 200, json: async () => ({ sessions: [] }) }),
      "/",
    );
    expect(router.getPathname()).toBe("/new");
    expect(router.getByText("New session screen")).toBeTruthy();
    await act(async () => navigation.back());
    expect(router.getPathname()).toBe("/");
    expect(router.getByText("Home")).toBeTruthy();
  });
});
