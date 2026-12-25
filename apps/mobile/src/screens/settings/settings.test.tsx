/**
 * Settings and its pages: what each shows, each save and refusal in words,
 * and that a key, token secret, or secret value goes out in one request body
 * and is never drawn again once sent.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { QUIET_ASKS_SENTENCE } from "@oncue/client";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactElement } from "react";
import { type Call, fakeApi, servicesWith, withServices } from "../screen-harness.test-helper";
import { HarnessesScreen } from "./HarnessesScreen";
import { ModalScreen } from "./ModalScreen";
import { NotificationsScreen } from "./NotificationsScreen";
import { PermissionsScreen } from "./PermissionsScreen";
import { ProvidersScreen } from "./ProvidersScreen";
import { RepositoriesScreen } from "./RepositoriesScreen";
import { RepositoryScreen } from "./RepositoryScreen";
import { SettingsScreen } from "./SettingsScreen";
import { SpendingScreen, spendFromFields } from "./SpendingScreen";

const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };

jest.mock("expo-router", () => {
  const { useEffect } = jest.requireActual<typeof import("react")>("react");
  return {
    useRouter: () => mockRouter,
    useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  };
});

const MODEL_KEY = "model-key-SENTINEL-0001";
const MODAL_SECRET = "as-SENTINEL-modal-secret-0002";
const DEV_SECRET = "SENTINEL-dev-secret-value-0003";

const CONNECTION = {
  connectionId: "mc_1",
  provider: "anthropic",
  status: "active",
  providerAccountHint: null,
  lastValidatedAt: null,
  createdAt: "2026-08-01T00:00:00.000Z",
};

const LISTED = (connections: unknown[]) => ({
  status: 200,
  body: { connections, catalog: { anthropic: [], openai: [] }, pricesAsOf: "2026-11-01" },
});

const REPO = {
  repositoryConnectionId: "rc_1",
  fullName: "acme/app",
  defaultBranch: "main",
  status: "verified",
  createdAt: "2026-08-01T00:00:00.000Z",
  egress: { preset: "all_public_https", extraHosts: [], updatedAt: null },
};

const NOTIFICATIONS = {
  push: { configured: true, publicKey: null, devices: [] },
  preferences: {
    push: { needsYou: true, finished: false },
    webhook: { needsYou: true, finished: true },
  },
  webhook: null,
};

function writes(calls: readonly Call[]) {
  return calls.filter((call) => call.method !== "GET");
}

type Drawn = { readonly props?: Record<string, unknown>; readonly children?: unknown } | string;

/** Every string drawn or held in a prop (a field's value included), to look for one that must not be there. */
function drawn(): string {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string") {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== "object" || node === null) {
      return;
    }
    const element = node as Exclude<Drawn, string>;
    for (const value of Object.values(element.props ?? {})) {
      if (typeof value === "string") {
        out.push(value);
      }
    }
    walk(element.children ?? null);
  };
  walk(screen.toJSON());
  return out.join("\n");
}

async function show(
  replies: Parameters<typeof fakeApi>[0],
  node: ReactElement,
  overrides: Parameters<typeof servicesWith>[1] = {},
) {
  const { api, calls } = fakeApi(replies);
  const services = await servicesWith(api, overrides);
  await render(withServices(services, node));
  return { calls, services };
}

beforeEach(() => {
  mockRouter.push.mockClear();
});

describe("Settings", () => {
  it("shows what is in force on each row and opens each page", async () => {
    await show(
      {
        "GET /api/repositories": { status: 200, body: { repositories: [REPO] } },
        "GET /api/model-connections": LISTED([CONNECTION]),
        "GET /api/me": {
          status: 200,
          body: {
            setup: {
              kind: "ready",
              repositories: [],
              modelConnections: [],
              runtimes: [
                {
                  id: "opencode",
                  name: "OpenCode",
                  providers: ["anthropic", "openai"],
                  images: false,
                  holdsToolCalls: true,
                },
                {
                  id: "claude",
                  name: "Claude Code",
                  providers: ["anthropic"],
                  images: false,
                  holdsToolCalls: true,
                },
              ],
            },
          },
        },
        "GET /api/approval-settings": { status: 200, body: { defaultMode: "ask", rules: [] } },
        "GET /api/limits": { status: 200, body: { spend: { warnCents: 100, pauseCents: 200 } } },
        "GET /api/modal-connection": { status: 200, body: { connection: null } },
        "GET /api/notifications": { status: 200, body: NOTIFICATIONS },
        "GET /api/health": { status: 200, body: { ok: true, release: "a1b2c3d4e5" } },
      },
      <SettingsScreen signOut={async () => undefined} />,
    );
    expect(await screen.findByLabelText("Model providers, 1 key")).toBeTruthy();
    expect(screen.getByLabelText("Repositories, 1")).toBeTruthy();
    expect(screen.getByLabelText("Harnesses, 2 ready")).toBeTruthy();
    expect(screen.getByLabelText("Agent permissions, Ask")).toBeTruthy();
    expect(screen.getByLabelText("Spending limit, Pauses at $2.00")).toBeTruthy();
    expect(screen.getByLabelText("Modal, Not connected")).toBeTruthy();
    expect(screen.getByLabelText("Notifications, Needs you")).toBeTruthy();
    expect(screen.getByText("a1b2c3d")).toBeTruthy();
    expect(screen.getByText("localhost:6273")).toBeTruthy();
    for (const label of [
      "Repositories, 1",
      "Model providers, 1 key",
      "Modal, Not connected",
      "Usage",
    ]) {
      await fireEvent.press(screen.getByLabelText(label));
    }
    expect(mockRouter.push.mock.calls.map((call) => call[0])).toEqual([
      "/settings/repositories",
      "/settings/providers",
      "/settings/modal",
      "/settings/usage",
    ]);
  });

  it("signs out through the given sign-out", async () => {
    const signOut = jest.fn(async () => undefined);
    await show({}, <SettingsScreen signOut={signOut} />);
    await fireEvent.press(screen.getByLabelText("Sign out"));
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});

describe("Model providers", () => {
  it("adds a key from a secure field that is emptied as it is sent, and never shows it again", async () => {
    let listed = 0;
    const { calls } = await show(
      {
        "GET /api/model-connections": () => {
          listed += 1;
          return listed === 1 ? LISTED([]) : LISTED([CONNECTION]);
        },
        "POST /api/model-connections": { status: 201, body: { connection: CONNECTION } },
      },
      <ProvidersScreen />,
    );
    await fireEvent.press((await screen.findAllByLabelText("Add key"))[0] as never);
    const field = screen.getByTestId("key-field-anthropic");
    expect(field.props.secureTextEntry).toBe(true);
    expect(field.props.autoCorrect).toBe(false);
    await fireEvent.changeText(field, `${MODEL_KEY}\n`);
    await fireEvent.press(screen.getByLabelText("Save key"));
    await screen.findByText("Key added.");
    expect(writes(calls)).toEqual([
      {
        method: "POST",
        path: "/api/model-connections",
        body: { provider: "anthropic", credential: MODEL_KEY },
      },
    ]);
    expect(calls.some((call) => call.path.includes("SENTINEL"))).toBe(false);
    expect(drawn()).not.toContain("SENTINEL");
    expect(await screen.findByText(/^Working/)).toBeTruthy();
  });

  it("says why a key was refused, and keeps nothing of it", async () => {
    await show(
      {
        "GET /api/model-connections": LISTED([]),
        "POST /api/model-connections": {
          status: 422,
          body: { error: "validation_failed", category: "authentication_failed" },
        },
      },
      <ProvidersScreen />,
    );
    await fireEvent.press((await screen.findAllByLabelText("Add key"))[0] as never);
    await fireEvent.changeText(screen.getByTestId("key-field-anthropic"), MODEL_KEY);
    await fireEvent.press(screen.getByLabelText("Save key"));
    expect(await screen.findByText(/^The key wasn't accepted/)).toBeTruthy();
    expect(screen.getByTestId("key-field-anthropic").props.value).toBe("");
    expect(drawn()).not.toContain("SENTINEL");
  });

  it("checks, replaces, and removes a key, removing only after a yes", async () => {
    const rejected = { ...CONNECTION, status: "invalid", activeSessions: 1 };
    const confirm = jest.fn(async () => true);
    const { calls } = await show(
      {
        "GET /api/model-connections": LISTED([CONNECTION]),
        "POST /api/model-connections/mc_1/recheck": {
          status: 200,
          body: { check: "rejected", connection: rejected },
        },
        "PUT /api/model-connections/mc_1": { status: 200, body: { connection: CONNECTION } },
        "POST /api/model-connections/mc_1/revoke": {
          status: 200,
          body: { connection: { ...CONNECTION, status: "revoked" } },
        },
      },
      <ProvidersScreen confirm={confirm} />,
    );
    await fireEvent.press(await screen.findByLabelText("Check"));
    expect(await screen.findByText("The provider rejected this key.")).toBeTruthy();

    await fireEvent.press(screen.getByLabelText("Replace"));
    await fireEvent.changeText(screen.getByTestId("key-field-anthropic"), MODEL_KEY);
    await fireEvent.press(screen.getByLabelText("Save key"));
    await screen.findByText("Key replaced.");

    await fireEvent.press(screen.getByLabelText("Remove"));
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(writes(calls).map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/model-connections/mc_1/recheck",
      "PUT /api/model-connections/mc_1",
      "POST /api/model-connections/mc_1/revoke",
    ]);
    expect(writes(calls)[1]?.body).toEqual({ credential: MODEL_KEY });
    expect(drawn()).not.toContain("SENTINEL");
  });

  it("says a rejected key pauses its sessions", async () => {
    await show(
      {
        "GET /api/model-connections": LISTED([
          { ...CONNECTION, status: "invalid", activeSessions: 1 },
        ]),
      },
      <ProvidersScreen />,
    );
    expect(await screen.findByText("Key rejected")).toBeTruthy();
    expect(screen.getByText("1 session is paused until this key works.")).toBeTruthy();
  });

  it("offers a card for each provider the Worker lists, Google, xAI and Meta among them", async () => {
    const { calls } = await show(
      {
        "GET /api/model-connections": {
          status: 200,
          body: {
            connections: [{ ...CONNECTION, connectionId: "mc_x", provider: "xai" }],
            catalog: { anthropic: [], openai: [], google: [], xai: [], meta: [] },
            pricesAsOf: "2026-12-03",
          },
        },
        "POST /api/model-connections": {
          status: 201,
          body: { connection: { ...CONNECTION, connectionId: "mc_g", provider: "google" } },
        },
      },
      <ProvidersScreen />,
    );
    for (const provider of ["anthropic", "openai", "google", "xai", "meta"]) {
      expect(await screen.findByTestId(`provider-${provider}`)).toBeTruthy();
    }
    expect(screen.getByText("Google")).toBeTruthy();
    expect(screen.getByText("xAI")).toBeTruthy();
    expect(screen.getByText("Meta")).toBeTruthy();
    // Add key on the Google card, the first card with no key after Anthropic and OpenAI.
    await fireEvent.press((await screen.findAllByLabelText("Add key"))[2] as never);
    await fireEvent.changeText(screen.getByTestId("key-field-google"), MODEL_KEY);
    await fireEvent.press(screen.getByLabelText("Save key"));
    await screen.findByText("Key added.");
    expect(writes(calls)).toEqual([
      {
        method: "POST",
        path: "/api/model-connections",
        body: { provider: "google", credential: MODEL_KEY },
      },
    ]);
  });

  it("offers only Anthropic and OpenAI against a Worker that lists no others", async () => {
    await show({ "GET /api/model-connections": LISTED([]) }, <ProvidersScreen />);
    expect(await screen.findByTestId("provider-openai")).toBeTruthy();
    expect(screen.queryByTestId("provider-google")).toBeNull();
    expect(screen.queryByTestId("provider-meta")).toBeNull();
  });

  it("does not remove a key on a no", async () => {
    const { calls } = await show(
      { "GET /api/model-connections": LISTED([CONNECTION]) },
      <ProvidersScreen confirm={async () => false} />,
    );
    await fireEvent.press(await screen.findByLabelText("Remove"));
    await act(async () => undefined);
    expect(writes(calls)).toEqual([]);
  });
});

describe("Repositories", () => {
  it("lists each repository with its network preset and opens it", async () => {
    await show(
      { "GET /api/repositories": { status: 200, body: { repositories: [REPO] } } },
      <RepositoriesScreen />,
    );
    expect(await screen.findByText("Public HTTPS")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("repository-acme/app"));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: "/settings/repositories/[repo]",
      params: { repo: "rc_1" },
    });
  });

  it("sets the network preset with listed hosts, and refuses a host that is not one", async () => {
    const { calls } = await show(
      {
        "GET /api/repositories": { status: 200, body: { repositories: [REPO] } },
        "GET /api/repositories/rc_1/secrets": { status: 200, body: { secrets: [] } },
        "PUT /api/repositories/rc_1/egress": {
          status: 200,
          body: {
            repository: {
              ...REPO,
              egress: {
                preset: "package_managers",
                extraHosts: ["api.example.com"],
                updatedAt: "t",
              },
            },
          },
        },
      },
      <RepositoryScreen repositoryConnectionId="rc_1" />,
    );
    await fireEvent.press(await screen.findByTestId("preset-package_managers"));
    await fireEvent.changeText(screen.getByTestId("extra-hosts"), "https://api.example.com/x");
    await fireEvent.press(screen.getByLabelText("Save network"));
    expect(await screen.findByText(/is not a host name: leave out the scheme/)).toBeTruthy();
    expect(writes(calls)).toEqual([]);
    await fireEvent.changeText(screen.getByTestId("extra-hosts"), "api.example.com");
    await fireEvent.press(screen.getByLabelText("Save network"));
    await screen.findByText("Saved.");
    expect(writes(calls)).toEqual([
      {
        method: "PUT",
        path: "/api/repositories/rc_1/egress",
        body: { preset: "package_managers", extraHosts: ["api.example.com"] },
      },
    ]);
  });

  it("keeps the listed hosts when the preset changes away and back", async () => {
    // The Worker keeps what it was sent, so the list read after a save shows it.
    let stored = {
      ...REPO,
      egress: { preset: "package_managers", extraHosts: ["api.example.com"], updatedAt: "t" },
    };
    const { calls } = await show(
      {
        "GET /api/repositories": () => ({ status: 200, body: { repositories: [stored] } }),
        "GET /api/repositories/rc_1/secrets": { status: 200, body: { secrets: [] } },
        "PUT /api/repositories/rc_1/egress": (body) => {
          const sent = body as { preset: string; extraHosts: string[] };
          stored = { ...stored, egress: { ...sent, updatedAt: "u" } };
          return { status: 200, body: { repository: stored } };
        },
      },
      <RepositoryScreen repositoryConnectionId="rc_1" />,
    );
    await fireEvent.press(await screen.findByTestId("preset-none"));
    // Still shown under another preset, but only editable under the one that uses it.
    expect(screen.getByTestId("extra-hosts").props.value).toBe("api.example.com");
    expect(screen.getByTestId("extra-hosts").props.editable).toBe(false);
    await fireEvent.press(screen.getByLabelText("Save network"));
    await screen.findByText("Saved.");
    await waitFor(() => expect(screen.queryByLabelText("Save network")).toBeNull());
    await fireEvent.press(screen.getByTestId("preset-package_managers"));
    expect(screen.getByTestId("extra-hosts").props.value).toBe("api.example.com");
    await fireEvent.press(screen.getByLabelText("Save network"));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls).map((call) => call.body)).toEqual([
      { preset: "none", extraHosts: ["api.example.com"] },
      { preset: "package_managers", extraHosts: ["api.example.com"] },
    ]);
  });

  it("saves a development secret write-only, says a refusal in words, and removes one after a yes", async () => {
    let saved = false;
    const confirm = jest.fn(async () => true);
    const { calls } = await show(
      {
        "GET /api/repositories": { status: 200, body: { repositories: [REPO] } },
        "GET /api/repositories/rc_1/secrets": () => ({
          status: 200,
          body: {
            secrets: saved
              ? [{ secretId: "s1", name: "STRIPE_KEY", status: "active", updatedAt: "t" }]
              : [],
          },
        }),
        "PUT /api/repositories/rc_1/secrets/BAD": {
          status: 400,
          body: { error: "invalid", reason: "name_reserved" },
        },
        "PUT /api/repositories/rc_1/secrets/STRIPE_KEY": () => {
          saved = true;
          return {
            status: 200,
            body: {
              secret: { secretId: "s1", name: "STRIPE_KEY", status: "active", updatedAt: "t" },
            },
          };
        },
        "DELETE /api/repositories/rc_1/secrets/STRIPE_KEY": { status: 200, body: {} },
      },
      <RepositoryScreen repositoryConnectionId="rc_1" confirm={confirm} />,
    );
    const value = await screen.findByTestId("secret-value");
    expect(value.props.secureTextEntry).toBe(true);

    await fireEvent.changeText(screen.getByTestId("secret-name"), "bad");
    await fireEvent.changeText(value, DEV_SECRET);
    await fireEvent.press(screen.getByLabelText("Save secret"));
    expect(await screen.findByText(/That name is reserved/)).toBeTruthy();
    expect(screen.getByTestId("secret-value").props.value).toBe("");

    await fireEvent.changeText(screen.getByTestId("secret-name"), "stripe_key");
    await fireEvent.changeText(screen.getByTestId("secret-value"), DEV_SECRET);
    await fireEvent.press(screen.getByLabelText("Save secret"));
    expect(await screen.findByText("STRIPE_KEY saved.")).toBeTruthy();
    expect(screen.getByTestId("secret-value").props.value).toBe("");
    expect(drawn()).not.toContain("SENTINEL");

    await fireEvent.press(await screen.findByLabelText("Remove STRIPE_KEY"));
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(writes(calls).map((call) => [call.method, call.path, call.body])).toEqual([
      ["PUT", "/api/repositories/rc_1/secrets/BAD", { value: DEV_SECRET }],
      ["PUT", "/api/repositories/rc_1/secrets/STRIPE_KEY", { value: DEV_SECRET }],
      ["DELETE", "/api/repositories/rc_1/secrets/STRIPE_KEY", undefined],
    ]);
    expect(calls.some((call) => call.path.includes("SENTINEL"))).toBe(false);
  });
});

describe("Agent permissions", () => {
  it("changes the default and forgets an Always allow", async () => {
    const { calls } = await show(
      {
        "GET /api/approval-settings": {
          status: 200,
          body: { defaultMode: "ask", rules: [{ category: "outside_project", createdAt: "t" }] },
        },
        "PUT /api/approval-settings/default": {
          status: 200,
          body: { defaultMode: "always", rules: [{ category: "outside_project", createdAt: "t" }] },
        },
        "DELETE /api/approval-settings/rules/outside_project": {
          status: 200,
          body: { defaultMode: "always", rules: [] },
        },
      },
      <PermissionsScreen />,
    );
    expect(await screen.findByText(QUIET_ASKS_SENTENCE)).toBeTruthy();
    await fireEvent.press(await screen.findByTestId("approval-default-always"));
    await waitFor(() =>
      expect(screen.getByTestId("approval-default-always").props.accessibilityState).toMatchObject({
        checked: true,
      }),
    );
    await fireEvent.press(screen.getByLabelText("Forget"));
    await waitFor(() => expect(screen.queryByText("Files outside the project")).toBeNull());
    expect(writes(calls)).toEqual([
      { method: "PUT", path: "/api/approval-settings/default", body: { mode: "always" } },
      { method: "DELETE", path: "/api/approval-settings/rules/outside_project", body: undefined },
    ]);
  });

  it("forgets every saved rule at once, says rules outlive the default, and says what each harness asks", async () => {
    const rules = [
      { category: "outside_project", createdAt: "t" },
      { category: "start_subagent", createdAt: "t" },
    ];
    const { calls } = await show(
      {
        "GET /api/approval-settings": { status: 200, body: { defaultMode: "ask", rules } },
        "DELETE /api/approval-settings/rules": {
          status: 200,
          body: { defaultMode: "ask", rules: [] },
        },
      },
      <PermissionsScreen />,
    );
    expect(await screen.findByText(/until you forget them here/)).toBeTruthy();
    expect(screen.getByText(/Codex doesn't ask about its actions/)).toBeTruthy();
    expect(screen.getByText(/Claude Code asks only before starting a subagent/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId("approval-rules-forget-all"));
    await waitFor(() => expect(screen.queryByText("Starting a subagent")).toBeNull());
    expect(writes(calls)).toEqual([
      { method: "DELETE", path: "/api/approval-settings/rules", body: undefined },
    ]);
  });

  it("says when a change was not saved", async () => {
    await show(
      {
        "GET /api/approval-settings": { status: 200, body: { defaultMode: "ask", rules: [] } },
        "PUT /api/approval-settings/default": { status: 500, body: {} },
      },
      <PermissionsScreen />,
    );
    await fireEvent.press(await screen.findByTestId("approval-default-always"));
    expect(await screen.findByText(/couldn't be reached|couldn't save/)).toBeTruthy();
  });
});

describe("Spending limit", () => {
  it("shows the amounts in force and saves new ones in cents", async () => {
    const { calls } = await show(
      {
        "GET /api/limits": { status: 200, body: { spend: { warnCents: 100, pauseCents: 200 } } },
        "PUT /api/limits/spend": {
          status: 200,
          body: { spend: { warnCents: 250, pauseCents: 500 } },
        },
      },
      <SpendingScreen />,
    );
    const warn = await screen.findByTestId("spending-warn");
    expect(warn.props.value).toBe("1");
    expect(screen.getByTestId("spending-pause").props.value).toBe("2");
    expect(screen.getByText(/Modal's compute is billed to your Modal account/)).toBeTruthy();
    await fireEvent.changeText(warn, "2.50");
    await fireEvent.changeText(screen.getByTestId("spending-pause"), "5");
    await fireEvent.press(screen.getByTestId("spending-save"));
    expect(await screen.findByText("Saved.")).toBeTruthy();
    expect(writes(calls)).toEqual([
      { method: "PUT", path: "/api/limits/spend", body: { warnCents: 250, pauseCents: 500 } },
    ]);
  });

  it("refuses what it cannot send, before sending, and says when a save fails", async () => {
    expect(spendFromFields("two", "2")).toEqual({
      problem: "Enter each amount in dollars, up to $1000.",
    });
    expect(spendFromFields("0", "0")).toEqual({
      problem: "Enter each amount in dollars, up to $1000.",
    });
    expect(spendFromFields("3", "2")).toEqual({
      problem: "The warning has to come at or before the pause.",
    });
    const { calls } = await show(
      {
        "GET /api/limits": { status: 200, body: { spend: { warnCents: 100, pauseCents: 200 } } },
        "PUT /api/limits/spend": { status: 500, body: {} },
      },
      <SpendingScreen />,
    );
    await fireEvent.changeText(await screen.findByTestId("spending-warn"), "3");
    await fireEvent.press(screen.getByTestId("spending-save"));
    expect(screen.getByText("The warning has to come at or before the pause.")).toBeTruthy();
    expect(writes(calls)).toEqual([]);
    await fireEvent.changeText(screen.getByTestId("spending-warn"), "1");
    await fireEvent.press(screen.getByTestId("spending-save"));
    expect(await screen.findByText(/couldn't be reached|couldn't save/)).toBeTruthy();
  });

  it("says when the amounts cannot be read", async () => {
    await show({ "GET /api/limits": { status: 500, body: {} } }, <SpendingScreen />);
    expect(await screen.findByText(/couldn't read this setting/)).toBeTruthy();
  });
});

describe("Modal", () => {
  it("sends the token pair once, empties both fields, says why Modal refused it, and never shows the secret", async () => {
    const { calls } = await show(
      {
        "GET /api/modal-connection": { status: 200, body: { connection: null } },
        "POST /api/modal-connection": {
          status: 422,
          body: { error: "test_failed", reason: "invalid_credentials" },
        },
      },
      <ModalScreen />,
    );
    const secret = await screen.findByTestId("modal-token-secret");
    expect(secret.props.secureTextEntry).toBe(true);
    await fireEvent.changeText(screen.getByTestId("modal-token-id"), "ak-123");
    await fireEvent.changeText(secret, MODAL_SECRET);
    // The check below would see a value still in a field.
    expect(drawn()).toContain("SENTINEL");
    await fireEvent.press(screen.getByLabelText("Connect"));
    expect(await screen.findByText(/Modal didn't recognize that token pair/)).toBeTruthy();
    expect(screen.getByTestId("modal-token-secret").props.value).toBe("");
    expect(screen.getByTestId("modal-token-id").props.value).toBe("");
    expect(writes(calls)).toEqual([
      {
        method: "POST",
        path: "/api/modal-connection",
        body: { tokenId: "ak-123", tokenSecret: MODAL_SECRET, environmentName: null },
      },
    ]);
    expect(drawn()).not.toContain("SENTINEL");
  });

  it("shows the connected account and disconnects after a yes", async () => {
    const confirm = jest.fn(async () => true);
    const { calls } = await show(
      {
        "GET /api/modal-connection": {
          status: 200,
          body: {
            connection: {
              connectionId: "mo_1",
              workspaceName: "acme-oncue",
              environmentName: "main",
              status: "active",
              lastValidatedAt: "t",
              createdAt: "t",
            },
          },
        },
        "DELETE /api/modal-connection": { status: 200, body: {} },
      },
      <ModalScreen confirm={confirm} />,
    );
    expect(await screen.findByText("acme-oncue")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("Disconnect Modal"));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(writes(calls)[0]).toMatchObject({ method: "DELETE", path: "/api/modal-connection" });
  });
});

describe("Notifications", () => {
  it("saves a switch as the whole preferences, and keeps the webhook's in the browser when none is set", async () => {
    const { calls } = await show(
      {
        "GET /api/notifications": { status: 200, body: NOTIFICATIONS },
        "PUT /api/notifications/preferences": (body) => ({
          status: 200,
          body: { ...NOTIFICATIONS, preferences: body },
        }),
      },
      <NotificationsScreen />,
    );
    const finished = await screen.findByLabelText("Browsers: when a run finishes");
    expect(finished.props.value).toBe(false);
    expect(screen.getByText("Set in the browser")).toBeTruthy();
    await fireEvent(finished, "valueChange", true);
    await waitFor(() =>
      expect(screen.getByLabelText("Browsers: when a run finishes").props.value).toBe(true),
    );
    expect(writes(calls)).toEqual([
      {
        method: "PUT",
        path: "/api/notifications/preferences",
        body: {
          push: { needsYou: true, finished: true },
          webhook: { needsYou: true, finished: true },
        },
      },
    ]);
  });
});

describe("Harnesses", () => {
  it("says which harness is ready, which needs a key, and which the deployment does not offer", async () => {
    await show(
      {
        "GET /api/me": {
          status: 200,
          body: {
            setup: {
              kind: "ready",
              repositories: [],
              modelConnections: [],
              runtimes: [
                {
                  id: "opencode",
                  name: "OpenCode",
                  providers: ["anthropic", "openai"],
                  images: false,
                  holdsToolCalls: true,
                },
                {
                  id: "codex",
                  name: "Codex",
                  providers: ["openai"],
                  images: false,
                  holdsToolCalls: false,
                },
              ],
            },
          },
        },
        "GET /api/model-connections": LISTED([CONNECTION]),
      },
      <HarnessesScreen />,
    );
    expect(await screen.findByTestId("harness-state-opencode")).toBeTruthy();
    expect(screen.getByTestId("harness-state-opencode").props.children).toBe("Ready");
    expect(screen.getByTestId("harness-state-codex").props.children).toBe("Needs a key");
    expect(screen.getByTestId("harness-state-claude").props.children).toBe("Not available");
    await fireEvent.press(screen.getByTestId("harness-codex"));
    expect(mockRouter.push).toHaveBeenCalledWith("/settings/providers");
  });

  it("lists Antigravity, which the image installs, once a Worker names it", async () => {
    await show(
      {
        "GET /api/me": {
          status: 200,
          body: {
            setup: {
              kind: "ready",
              repositories: [],
              modelConnections: [],
              runtimes: [
                {
                  id: "antigravity",
                  name: "Antigravity",
                  providers: ["google"],
                  images: true,
                  holdsToolCalls: true,
                },
              ],
            },
          },
        },
        "GET /api/model-connections": LISTED([CONNECTION]),
      },
      <HarnessesScreen />,
    );
    expect(await screen.findByTestId("harness-state-opencode")).toBeTruthy();
    expect(screen.getByTestId("harness-state-antigravity").props.children).toBe("Needs a key");
  });
});
