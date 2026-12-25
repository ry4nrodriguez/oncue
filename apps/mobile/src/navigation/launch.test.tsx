/**
 * What a launch shows before sign-in is confirmed, through the real layout,
 * routes, sign-in objects, and cache file. Only the platform is replaced:
 * SQLite by Node's, the secure store by a map, and Clerk's SDK by its hooks.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { SessionListRow } from "@oncue/client";
import { act, renderRouter } from "expo-router/testing-library";
import type { ReactNode } from "react";
import { Text } from "react-native";
import RootLayout from "../../app/_layout";
import Home, { resetLaunchForTests } from "../../app/index";
import { CLERK_LOAD_BOUND_MS } from "../auth/clerk";
import type { ClerkObject } from "../auth/clerk-port";
import { STAND_IN_TOKEN_KEY } from "../auth/stand-in";
import { createEventCache, type Database } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { useServices } from "../services";

const mockPhone = {
  signIn: "clerk" as "clerk" | "stand-in",
  open: async (): Promise<Database> => {
    throw new Error("no file");
  },
  secure: new Map<string, string>(),
  readSecure: async (key: string): Promise<string | null> => mockPhone.secure.get(key) ?? null,
};

const mockClerk = {
  loaded: false,
  moduleFails: false,
  /** How long Clerk's module takes to load. */
  moduleMs: 0,
  signedIn: true,
  changed: new Set<() => void>(),
  rendered: new Set<() => void>(),
};

jest.mock("../config", () => ({
  readAppConfig: () => ({
    origin: "http://localhost:6273",
    signIn: mockPhone.signIn,
    clerkPublishableKey: "pk_test_x",
  }),
}));
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: () => mockPhone.open() }));
jest.mock("expo-secure-store", () => ({
  getItemAsync: (key: string) => mockPhone.readSecure(key),
  setItemAsync: async (key: string, value: string) => {
    mockPhone.secure.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    mockPhone.secure.delete(key);
  },
}));
jest.mock("expo-network", () => ({
  getNetworkStateAsync: async () => ({ isConnected: true }),
  addNetworkStateListener: () => ({ remove: () => undefined }),
}));
jest.mock("../auth/load-clerk", () => ({
  loadClerkSignIn: async () => {
    if (mockClerk.moduleFails) {
      throw new Error("no Clerk");
    }
    if (mockClerk.moduleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, mockClerk.moduleMs));
    }
    return jest.requireActual("../auth/ClerkSignIn");
  },
}));
jest.mock("@clerk/expo/token-cache", () => ({ tokenCache: undefined }));
jest.mock("@clerk/expo", () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import("react")>("react");
  const clerk: ClerkObject = {
    get isSignedIn() {
      return mockClerk.signedIn;
    },
    session: { getToken: async () => "tok_1" },
    user: null,
    signOut: async () => {
      mockClerk.signedIn = false;
    },
    addListener: (listener) => {
      mockClerk.changed.add(listener);
      return () => mockClerk.changed.delete(listener);
    },
  };
  return {
    ClerkProvider: (props: { children: ReactNode }) => props.children,
    useAuth: () => ({
      isLoaded: useSyncExternalStore(
        (listener) => {
          mockClerk.rendered.add(listener);
          return () => mockClerk.rendered.delete(listener);
        },
        () => mockClerk.loaded,
      ),
    }),
    useClerk: () => clerk,
    useSSO: () => ({ startSSOFlow: async () => ({}) }),
  };
});

const mockMounts = { mounted: 0, unmounted: 0 };
// A stand-in for the list: it draws the saved rows, as the real one does before its first answer.
jest.mock("../screens/SessionsScreen", () => {
  const { useEffect, useState } = jest.requireActual<typeof import("react")>("react");
  const { Text: MockText } = jest.requireActual<typeof import("react-native")>("react-native");
  const { useServices: useMockServices } =
    jest.requireActual<typeof import("../services")>("../services");
  return {
    SessionsScreen: () => {
      const { cache } = useMockServices();
      const [rows, setRows] = useState<readonly SessionListRow[]>([]);
      useEffect(() => {
        mockMounts.mounted += 1;
        void cache.readSessions().then((saved) => setRows(saved ?? []));
        return () => {
          mockMounts.unmounted += 1;
        };
      }, [cache]);
      return <MockText>{`Home ${rows.map((row) => row.title).join()}`}</MockText>;
    },
  };
});

const ROW: SessionListRow = {
  sessionId: "sess_1",
  title: "Saved plan",
  state: "active",
  lastActivityAt: null,
  createdAt: "2026-11-30T10:00:00.000Z",
  repositoryFullName: null,
  taskBranch: null,
  waitingForUser: false,
  currentRunId: null,
  currentRunState: null,
};

let directory = "";
const opened: Array<ReturnType<typeof memoryDatabase>> = [];
function openFile() {
  const db = memoryDatabase(join(directory, "cache.db"));
  opened.push(db);
  return db;
}
const stored = () => createEventCache(openFile());

let services: ReturnType<typeof useServices> | null = null;
let app: Awaited<ReturnType<typeof renderRouter>>;
function NewSession() {
  services = useServices();
  return <Text>New session screen</Text>;
}

async function settle() {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(50);
  });
}

async function launch() {
  resetLaunchForTests();
  mockClerk.loaded = false;
  mockMounts.mounted = 0;
  mockMounts.unmounted = 0;
  services = null;
  app = await renderRouter(
    {
      _layout: () => <RootLayout />,
      index: Home,
      new: NewSession,
      "sign-in": () => <Text>Sign in</Text>,
    },
    { initialUrl: "/" },
  );
  await settle();
}

async function clerkLoads() {
  await act(async () => {
    mockClerk.loaded = true;
    for (const render of mockClerk.rendered) {
      render();
    }
  });
  await settle();
}

const shown = (text: RegExp) => app.queryByText(text, { includeHiddenElements: true }) !== null;

beforeEach(async () => {
  jest.useFakeTimers();
  directory = mkdtempSync(join(tmpdir(), "oncue-launch-"));
  mockPhone.signIn = "clerk";
  mockPhone.open = async () => openFile();
  mockPhone.secure.clear();
  mockPhone.readSecure = async (key) => mockPhone.secure.get(key) ?? null;
  mockClerk.signedIn = true;
  mockClerk.moduleFails = false;
  mockClerk.moduleMs = 0;
  mockClerk.changed.clear();
  mockClerk.rendered.clear();
  const cache = await stored();
  await cache.writeSessions([ROW]);
  await cache.markSignedIn();
});

afterEach(async () => {
  await app.unmount();
  for (const db of opened.splice(0)) {
    db.raw.close();
  }
  rmSync(directory, { recursive: true, force: true });
  jest.useRealTimers();
});

describe("a launch of a phone last signed in", () => {
  it("shows the saved list before Clerk has loaded, and mounts it once", async () => {
    mockClerk.moduleMs = 80;
    await launch();
    expect(mockMounts.mounted).toBe(0);
    await settle();
    expect(services?.auth.state()).toBe("loading");
    expect(shown(/Saved plan/)).toBe(true);
    expect(shown(/Sign in/)).toBe(false);
    expect(app.getPathname()).toBe("/new");
    await clerkLoads();
    expect(services?.auth.state()).toBe("signed_in");
    expect(shown(/Saved plan/)).toBe(true);
    expect(mockMounts).toEqual({ mounted: 1, unmounted: 0 });
    expect(app.getPathname()).toBe("/new");
  });

  it("leaves nothing on screen or saved when Clerk reports no session, then or at the next launch", async () => {
    mockClerk.signedIn = false;
    await launch();
    await clerkLoads();
    expect(app.getPathname()).toBe("/sign-in");
    expect(shown(/Saved plan|New session/)).toBe(false);
    expect(await (await stored()).readSessions()).toBeNull();

    await app.unmount();
    await launch();
    expect(shown(/Starting OnCue/)).toBe(true);
    expect(shown(/Home/)).toBe(false);
    await clerkLoads();
    expect(app.getPathname()).toBe("/sign-in");
  });

  it("goes to sign-in when Clerk never loads, and keeps the data for the next launch", async () => {
    await launch();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(CLERK_LOAD_BOUND_MS);
    });
    await settle();
    expect(app.getPathname()).toBe("/sign-in");
    expect(shown(/Saved plan|New session/)).toBe(false);
    const cache = await stored();
    expect(await cache.wasSignedIn()).toBe(true);
    expect(await cache.readSessions()).toHaveLength(1);
    // Clerk answering after all, with no session, is the confirmation.
    mockClerk.signedIn = false;
    await clerkLoads();
    expect(await cache.wasSignedIn()).toBe(false);
    expect(await cache.readSessions()).toBeNull();
  });

  it("shows nothing at the next launch after signing out, even before Clerk had loaded", async () => {
    await launch();
    await act(async () => {
      await services?.auth.signOut();
    });
    await settle();
    expect(app.getPathname()).toBe("/sign-in");
    expect(shown(/Saved plan|New session/)).toBe(false);
    await app.unmount();
    await launch();
    expect(shown(/Starting OnCue/)).toBe(true);
    expect(shown(/Home/)).toBe(false);
  });

  it("does not start, or show the list, when Clerk's module cannot be loaded", async () => {
    mockClerk.moduleFails = true;
    await launch();
    expect(shown(/OnCue can't start/)).toBe(true);
    expect(shown(/Home/)).toBe(false);
  });

  it("does the same with the stand-in, whose sign-out clears the list as well", async () => {
    mockPhone.signIn = "stand-in";
    let answer: (token: string | null) => void = () => undefined;
    mockPhone.readSecure = (key) => {
      expect(key).toBe(STAND_IN_TOKEN_KEY);
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    await launch();
    expect(services?.auth.state()).toBe("loading");
    expect(shown(/Saved plan/)).toBe(true);
    await act(async () => answer(null));
    await settle();
    expect(app.getPathname()).toBe("/sign-in");
    expect(shown(/Saved plan|New session/)).toBe(false);
    expect(await (await stored()).wasSignedIn()).toBe(false);
  });
});

describe("a launch of a phone with no record of being signed in", () => {
  it("waits for Clerk before showing anything", async () => {
    await (await stored()).clear();
    await launch();
    expect(shown(/Starting OnCue/)).toBe(true);
    expect(shown(/Home/)).toBe(false);
    await clerkLoads();
    expect(shown(/Home/)).toBe(true);
    expect(await (await stored()).wasSignedIn()).toBe(true);
  });
});
