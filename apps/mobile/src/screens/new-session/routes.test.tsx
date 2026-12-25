/**
 * The new-session routes as the app mounts them, over a scripted control
 * plane: each route answers from a table the test sets, and every request is
 * recorded with its method, path, and body.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  createFailureCopy,
  parseCreateSessionResponse,
  SESSION_CONNECTION_COPY,
} from "@oncue/client";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import * as ImagePicker from "expo-image-picker";
import { router as navigation } from "expo-router";
import { renderRouter } from "expo-router/testing-library";
import { StyleSheet, Text } from "react-native";
import NewSessionLayout from "../../../app/new/_layout";
import AddRoute from "../../../app/new/add";
import AgentRoute from "../../../app/new/agent";
import NewSessionIndex from "../../../app/new/index";
import RepoRoute from "../../../app/new/repo";
import type { ApiAnswer, HttpMethod, RawAnswer } from "../../api/request";
import type { Auth } from "../../auth/auth";
import { createEventCache } from "../../cache/cache";
import { memoryDatabase } from "../../cache/memory-database.test-helper";
import { fakeRecognizer } from "../../dictation/fake-recognizer.test-helper";
import { askToDictate, takeDictationRequest } from "../../dictation/home-request";
import type { Recognizer } from "../../dictation/recognizer";
import { Routes } from "../../navigation/Routes";
import { type Services, ServicesProvider } from "../../services";
import { fakeKeyboard } from "../../ui/keyboard.test-helper";

import { NewSessionScreen } from "./NewSessionScreen";

type Call = { readonly method: HttpMethod; readonly path: string; readonly body: unknown };

type Answer = ApiAnswer | ((call: Call) => ApiAnswer);

const SPEC = {
  contextWindow: 200_000,
  price: { inputPerMTok: 3, outputPerMTok: 15 },
  status: "current",
};

const READY_SETUP = {
  kind: "ready",
  repositories: [
    { repositoryConnectionId: "rc_api", fullName: "acme/api" },
    { repositoryConnectionId: "rc_web", fullName: "acme/web" },
  ],
  modelConnections: [
    {
      modelConnectionId: "mc_o",
      label: "OpenAI",
      provider: "openai",
      modelId: "gpt-6-sol",
      models: [
        {
          ...SPEC,
          modelId: "gpt-6-sol",
          name: "GPT-6 Sol",
          effort: ["low", "medium", "high"],
          defaultEffort: "medium",
          recommended: true,
        },
      ],
    },
    {
      modelConnectionId: "mc_a",
      label: "Anthropic",
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      models: [
        {
          ...SPEC,
          modelId: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          effort: ["low", "medium", "high"],
          defaultEffort: "high",
          recommended: true,
        },
        {
          ...SPEC,
          modelId: "claude-sonnet-5-5",
          name: "Claude Sonnet 5.5",
          effort: null,
          defaultEffort: null,
          recommended: false,
        },
      ],
    },
  ],
  runtimes: [
    {
      id: "opencode",
      name: "OpenCode",
      providers: ["anthropic", "openai"],
      images: true,
      holdsToolCalls: true,
    },
    {
      id: "claude",
      name: "Claude Code",
      providers: ["anthropic"],
      images: true,
      holdsToolCalls: true,
    },
    { id: "codex", name: "Codex", providers: ["openai"], images: true, holdsToolCalls: false },
  ],
};

const BRANCHES = {
  defaultBranch: "main",
  truncated: false,
  branches: [
    { name: "main", protected: false, default: true },
    { name: "release/2.4", protected: true, default: false },
    { name: "fix-login", protected: false, default: false },
  ],
};

function answered(status: number, body: unknown): ApiAnswer {
  return { kind: "answered", status, body };
}

const SIGNED_IN: Auth = {
  available: true,
  state: () => "signed_in",
  subscribe: () => () => undefined,
  restore: async () => undefined,
  signIn: async () => true,
  token: async () => "tok_test",
  refresh: async () => true,
  signOut: async () => undefined,
};

/** The default answers: a ready workspace, the branches, nothing declared, approvals asked. */
function defaultAnswers(): Map<string, Answer> {
  return new Map<string, Answer>([
    ["GET /api/me", answered(200, { setup: READY_SETUP })],
    ["GET /api/approval-settings", answered(200, { defaultMode: "ask", rules: [] })],
    [
      "PUT /api/approval-settings/default",
      (call) => answered(200, { defaultMode: (call.body as { mode: string }).mode, rules: [] }),
    ],
    ["GET /api/repositories/rc_api/branches", answered(200, BRANCHES)],
    ["GET /api/repositories/rc_web/branches", answered(200, BRANCHES)],
    [
      "GET /api/repositories/rc_api/secret-requests",
      answered(200, { state: "none", baseSha: "abc" }),
    ],
    [
      "GET /api/repositories/rc_web/secret-requests",
      answered(200, { state: "none", baseSha: "abc" }),
    ],
    [
      "GET /api/repositories/rc_api/secret-requests?branch=fix-login",
      answered(200, { state: "none", baseSha: "abc" }),
    ],
    ["POST /api/sessions", answered(201, { sessionId: "sess_new" })],
  ]);
}

async function mountNewSession(options?: {
  readonly answers?: Map<string, Answer>;
  readonly initialUrl?: string;
  /** Answers to uploads, in turn; each records its call. */
  readonly uploads?: RawAnswer[];
  readonly recognizer?: Recognizer;
}) {
  const answers = options?.answers ?? defaultAnswers();
  const calls: Call[] = [];
  const raw: { path: string; headers: Record<string, string>; body: unknown }[] = [];
  const uploads = [...(options?.uploads ?? [])];
  const services: Services = {
    config: { origin: "http://localhost:6373", signIn: "stand-in" },
    auth: SIGNED_IN,
    api: {
      request: async (path, init) => {
        const call: Call = { method: init?.method ?? "GET", path, body: init?.body };
        calls.push(call);
        const answer = answers.get(`${call.method} ${path}`);
        if (answer === undefined) {
          return { kind: "unreachable" };
        }
        return typeof answer === "function" ? answer(call) : answer;
      },
      requestRaw: async (path, init) => {
        raw.push({ path, headers: { ...(init?.headers ?? {}) }, body: init?.body });
        return uploads.shift() ?? { kind: "unreachable" };
      },
    },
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
      index: () => <Text>Home</Text>,
      "sessions/index": () => <Text>Sessions list</Text>,
      "sessions/[id]": () => <Text>Session screen</Text>,
      "sign-in": () => <Text>Sign in</Text>,
      settings: () => <Text>Settings</Text>,
      "new/_layout": NewSessionLayout,
      "new/index":
        options?.recognizer === undefined
          ? NewSessionIndex
          : () => <NewSessionScreen recognizer={options.recognizer ?? null} />,
      "new/repo": RepoRoute,
      "new/agent": AgentRoute,
      "new/add": AddRoute,
    },
    { initialUrl: options?.initialUrl ?? "/new" },
  );
  /** The bodies `POST /api/sessions` carried, in order. */
  const starts = () =>
    calls
      .filter((call) => call.method === "POST" && call.path === "/api/sessions")
      .map((call) => call.body as Record<string, unknown> & { commandId: string });
  return { router, calls, raw, starts, answers };
}

jest.mock("expo-image-picker", () => ({
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
  requestCameraPermissionsAsync: jest.fn(async () => ({ granted: true })),
  launchCameraAsync: jest.fn(async () => {
    throw new Error("no camera");
  }),
  launchImageLibraryAsync: jest.fn(async () => ({ canceled: true, assets: null })),
}));

const UPLOADED = {
  artifactId: "att_1",
  kind: "file",
  contentType: "image/jpeg",
  byteSize: 1200,
  label: "IMG_1.jpg",
};

beforeEach(() => {
  jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue({
    canceled: false,
    assets: [
      {
        uri: "file:///photos/IMG_1.HEIC",
        fileName: "IMG_1.HEIC",
        mimeType: "image/jpeg",
        fileSize: 1200,
        width: 10,
        height: 10,
      },
    ],
  } as ImagePicker.ImagePickerResult);
});

function disabled(element: { props: { accessibilityState?: { disabled?: boolean } } }): boolean {
  return element.props.accessibilityState?.disabled === true;
}

async function typeTask(text: string) {
  await fireEvent.changeText(await screen.findByLabelText("Describe the task"), text);
}

async function tapStart() {
  await act(async () => {
    await fireEvent.press(screen.getByLabelText("Start session"));
  });
}

async function chooseRepository(name: string) {
  await fireEvent.press(screen.getByTestId("row-repository"));
  await fireEvent.press(await screen.findByTestId(`repository-${name}`));
}

async function closeSheet() {
  await act(async () => {
    await fireEvent.press(screen.getByLabelText("Close"));
  });
}

describe("the new-session screen", () => {
  it("opens on the workspace's defaults: no repository, the first ready harness, the oldest key's model", async () => {
    await mountNewSession();
    expect(await screen.findByText("What would you like to build?")).toBeTruthy();
    expect(await screen.findByText("Choose a repository")).toBeTruthy();
    expect(screen.queryByTestId("row-branch")).toBeNull();
    expect(await screen.findByText("OpenCode")).toBeTruthy();
    expect(screen.getByText("Opus 5.5 · High")).toBeTruthy();
    expect(screen.getByTestId("brand-opencode")).toBeTruthy();
    // The approvals chip, for a harness whose gate asks.
    expect(await screen.findByLabelText("Ask each time")).toBeTruthy();
    expect(screen.getByLabelText("Start session, nothing typed")).toBeTruthy();
  });

  it("sits the composer just above the keyboard, as the session screen does", async () => {
    const keyboard = fakeKeyboard();
    try {
      await mountNewSession();
      await screen.findByText("OpenCode");
      const gap = () =>
        StyleSheet.flatten(screen.getByTestId("new-composer").props.style).paddingBottom;
      // Clear of the home indicator while the keyboard is down.
      expect(gap()).toBeGreaterThanOrEqual(18);
      await keyboard.show(336);
      // The keyboard's height already covers the home indicator.
      expect(gap()).toBe(10);
      await keyboard.hide();
      expect(gap()).toBeGreaterThanOrEqual(18);
    } finally {
      keyboard.restore();
    }
  });

  it("opens on a repository a link names, with a new branch from its default", async () => {
    await mountNewSession({ initialUrl: "/new?repository=acme%2Fweb" });
    expect(await screen.findByText("acme/web")).toBeTruthy();
    expect(screen.getByText("New branch")).toBeTruthy();
    expect(screen.getByText("from default")).toBeTruthy();
  });

  it("asks for a repository before anything is sent", async () => {
    const app = await mountNewSession();
    await screen.findByText("OpenCode");
    await typeTask("Add a retry helper");
    await tapStart();
    expect(screen.getByTestId("new-session-notice")).toBeTruthy();
    expect(screen.getByText("Choose a repository to start a session.")).toBeTruthy();
    expect(app.starts()).toHaveLength(0);
  });

  it("starts on the chosen repository, branch, and agent, and replaces itself with the session", async () => {
    const app = await mountNewSession();
    await screen.findByText("OpenCode");
    await chooseRepository("acme/api");
    await fireEvent.press(screen.getByRole("tab", { name: "Existing branch" }));
    // Refused rows cannot be picked; a plain branch can.
    expect(disabled(await screen.findByLabelText("main Default branch"))).toBe(true);
    expect(disabled(screen.getByLabelText("release/2.4 Protected"))).toBe(true);
    await fireEvent.press(screen.getByTestId("branch-fix-login"));
    await closeSheet();
    expect(await screen.findByText("On fix-login")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("row-agent"));
    // Codex runs only OpenAI models, so the model moves with it.
    await fireEvent.press(await screen.findByTestId("harness-codex"));
    expect(screen.getByTestId("model-gpt-6-sol")).toBeTruthy();
    expect(screen.queryByTestId("model-claude-opus-5-5")).toBeNull();
    await fireEvent.press(screen.getByRole("tab", { name: "Low" }));
    await closeSheet();
    expect(await screen.findByText("GPT-6 Sol · Low")).toBeTruthy();
    // Codex runs with approvals off, so there is no chip to choose.
    expect(screen.queryByLabelText("Ask each time")).toBeNull();

    await typeTask("Fix the login redirect");
    await tapStart();
    await waitFor(() => expect(app.router.getPathname()).toBe("/sessions/sess_new"));
    expect(app.starts()).toHaveLength(1);
    expect(app.starts()[0]).toMatchObject({
      instruction: { text: "Fix the login redirect", attachments: [] },
      repositoryConnectionId: "rc_api",
      branch: "fix-login",
      branchMode: "existing_branch",
      runtime: "codex",
      modelConnectionId: "mc_o",
      modelId: "gpt-6-sol",
      effort: "low",
    });
    expect(app.starts()[0]).not.toHaveProperty("approvalMode");
    // The declaration was read at the branch the session starts from.
    expect(app.calls.map((call) => call.path)).toContain(
      "/api/repositories/rc_api/secret-requests?branch=fix-login",
    );
  });

  it.each([
    [409, { error: "branch_refused", reason: "in_use", sessionId: "sess_other" }],
    [409, { error: "model_key_rejected", provider: "anthropic" }],
    [503, { error: "admission_stopped", reason: "admission_stopped" }],
    [400, { error: "model_not_allowed" }],
  ])("keeps the words and says the Worker's refusal (%i %j)", async (status, body) => {
    const answers = defaultAnswers();
    answers.set("POST /api/sessions", answered(status, body));
    const app = await mountNewSession({ answers, initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByText("acme/api");
    await typeTask("Fix it");
    await tapStart();
    const result = parseCreateSessionResponse(status, body);
    if (result.kind === "created") {
      throw new Error("expected a refusal");
    }
    expect(await screen.findByText(createFailureCopy(result))).toBeTruthy();
    expect(screen.getByLabelText("Describe the task").props.value).toBe("Fix it");
    expect(app.router.getPathname()).toBe("/new");
    if (body.error === "branch_refused") {
      await fireEvent.press(screen.getByLabelText("Open that session"));
      expect(app.router.getPathname()).toBe("/sessions/sess_other");
    }
    if (body.error === "model_key_rejected") {
      // The list the model came from is read again.
      await waitFor(() =>
        expect(app.calls.filter((call) => call.path === "/api/me")).toHaveLength(2),
      );
      expect(screen.getByLabelText("Open model keys")).toBeTruthy();
    }
  });

  it("says a start that got no answer was not sent, and a tap sends the same start again", async () => {
    const answers = defaultAnswers();
    let posts = 0;
    answers.set("POST /api/sessions", () =>
      ++posts === 1 ? { kind: "unreachable" } : answered(201, { sessionId: "sess_new" }),
    );
    const app = await mountNewSession({ answers, initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByText("acme/api");
    await typeTask("Fix it");
    await tapStart();
    expect(await screen.findByText(/^Not sent\./)).toBeTruthy();
    expect(app.router.getPathname()).toBe("/new");
    await tapStart();
    await waitFor(() => expect(app.router.getPathname()).toBe("/sessions/sess_new"));
    const [first, second] = app.starts();
    expect(first?.commandId).toBeDefined();
    expect(second?.commandId).toBe(first?.commandId);
  });

  it("asks about a repository's declared secrets first, and starts only from the answer", async () => {
    const answers = defaultAnswers();
    answers.set(
      "GET /api/repositories/rc_api/secret-requests",
      answered(200, {
        state: "declared",
        baseSha: "sha_1",
        required: [
          { name: "DATABASE_URL", saved: true, isNew: false },
          { name: "API_TOKEN", saved: false, isNew: true },
        ],
        optional: [{ name: "SENTRY_DSN", saved: true, isNew: false }],
        setup: [],
      }),
    );
    const app = await mountNewSession({ answers, initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByText("acme/api");
    await typeTask("Fix it");
    await tapStart();
    expect(await screen.findByText("acme/api asks for development secrets")).toBeTruthy();
    expect(app.starts()).toHaveLength(0);
    expect(screen.getByText("API_TOKEN (new)")).toBeTruthy();

    await fireEvent.press(screen.getByLabelText("Cancel"));
    expect(screen.queryByTestId("disclosure-card")).toBeNull();
    expect(app.starts()).toHaveLength(0);

    await tapStart();
    await fireEvent(await screen.findByLabelText("Supply SENTRY_DSN"), "valueChange", true);
    await act(async () => {
      await fireEvent.press(screen.getByLabelText("Start anyway"));
    });
    await waitFor(() => expect(app.router.getPathname()).toBe("/sessions/sess_new"));
    expect(app.starts()[0]?.secrets).toEqual({
      baseSha: "sha_1",
      optional: ["SENTRY_DSN"],
      startWithoutMissing: true,
    });
  });

  it("asks again when the branch moved after the card was read", async () => {
    const answers = defaultAnswers();
    let reads = 0;
    answers.set("GET /api/repositories/rc_api/secret-requests", () =>
      answered(200, {
        state: "declared",
        baseSha: `sha_${++reads}`,
        required: [{ name: "DATABASE_URL", saved: true, isNew: false }],
        optional: [],
        setup: [],
      }),
    );
    answers.set("POST /api/sessions", answered(409, { error: "base_moved" }));
    const app = await mountNewSession({ answers, initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByText("acme/api");
    await typeTask("Fix it");
    await tapStart();
    const card = await screen.findByTestId("disclosure-card");
    await act(async () => {
      await fireEvent.press(within(card).getByLabelText("Start session"));
    });
    // The card is back, read at the new tip, under the same start.
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByTestId("disclosure-card")).toBeTruthy();
    expect(app.starts()).toHaveLength(1);
  });

  it("attaches photos as they are picked, carries them in the start, and takes back one removed", async () => {
    const app = await mountNewSession({
      initialUrl: "/new?repository=acme%2Fapi",
      uploads: [
        {
          kind: "answered",
          status: 201,
          response: { status: 201, json: async () => ({ attachment: UPLOADED }) },
        },
        {
          kind: "answered",
          status: 201,
          response: {
            status: 201,
            json: async () => ({ attachment: { ...UPLOADED, artifactId: "att_2" } }),
          },
        },
      ],
    });
    await screen.findByText("acme/api");
    await fireEvent.press(screen.getByLabelText("Add"));
    await act(async () => {
      await fireEvent.press(await screen.findByLabelText("Photos"));
    });
    expect(await screen.findByLabelText("IMG_1.jpg, attached")).toBeTruthy();
    expect(app.raw[0]).toMatchObject({
      path: "/api/attachments",
      body: { uri: "file:///photos/IMG_1.HEIC" },
    });
    expect(Object.values(app.raw[0]?.headers ?? {})).toContain("IMG_1.jpg");

    // A second photo, then removed: its upload is discarded.
    await fireEvent.press(screen.getByLabelText("Add"));
    await act(async () => {
      await fireEvent.press(await screen.findByLabelText("Photos"));
    });
    await waitFor(() => expect(screen.getAllByLabelText("IMG_1.jpg, attached")).toHaveLength(2));
    await act(async () => {
      await fireEvent.press(screen.getAllByLabelText("Remove IMG_1.jpg")[1] as never);
    });
    await waitFor(() =>
      expect(app.calls).toContainEqual({
        method: "DELETE",
        path: "/api/attachments/att_2",
        body: undefined,
      }),
    );

    await typeTask("What is wrong in this screenshot?");
    await tapStart();
    await waitFor(() => expect(app.router.getPathname()).toBe("/sessions/sess_new"));
    const instruction = app.starts()[0]?.instruction as
      | { attachments: { artifactId: string }[] }
      | undefined;
    expect(instruction?.attachments.map((entry) => entry.artifactId)).toEqual(["att_1"]);
  });

  it("holds the start while an attachment failed, until it is removed", async () => {
    const app = await mountNewSession({
      initialUrl: "/new?repository=acme%2Fapi",
      uploads: [
        {
          kind: "answered",
          status: 413,
          response: { status: 413, json: async () => ({ error: "too_large" }) },
        },
      ],
    });
    await screen.findByText("acme/api");
    await fireEvent.press(screen.getByLabelText("Add"));
    await act(async () => {
      await fireEvent.press(await screen.findByLabelText("Photos"));
    });
    expect(await screen.findByTestId("attachment-failed")).toBeTruthy();
    await typeTask("Look at this");
    expect(screen.getByLabelText("Start session, not now")).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("Remove IMG_1.jpg"));
    expect(screen.getByLabelText("Start session")).toBeTruthy();
    expect(app.starts()).toHaveLength(0);
  });

  it("says when there is no camera to take a photo with", async () => {
    await mountNewSession();
    await screen.findByText("OpenCode");
    await fireEvent.press(screen.getByLabelText("Add"));
    await act(async () => {
      await fireEvent.press(await screen.findByLabelText("Camera"));
    });
    expect(await screen.findByText("There is no camera to take a photo with.")).toBeTruthy();
  });

  it("carries this session's approvals in the start, and saves always-allow for the workspace", async () => {
    const app = await mountNewSession({ initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByText("acme/api");
    await fireEvent.press(await screen.findByLabelText("Ask each time"));
    // Pushes say where every session starts, and cannot be changed before it runs.
    expect(disabled(await screen.findByLabelText("Pushes, Ask first"))).toBe(true);
    await fireEvent.press(screen.getByLabelText("Approvals, Ask each time"));
    await act(async () => {
      await fireEvent.press(screen.getByLabelText("Allow for this session"));
    });
    expect(await screen.findByLabelText("This session")).toBeTruthy();
    await typeTask("Fix it");
    await tapStart();
    await waitFor(() => expect(app.starts()).toHaveLength(1));
    expect(app.starts()[0]?.approvalMode).toBe("session");
    expect(app.calls).toContainEqual({
      method: "PUT",
      path: "/api/approval-settings/default",
      body: { mode: "ask" },
    });
  });

  it("saves always-allow as the workspace's default", async () => {
    const app = await mountNewSession();
    await fireEvent.press(await screen.findByLabelText("Ask each time"));
    await fireEvent.press(await screen.findByLabelText("Approvals, Ask each time"));
    await act(async () => {
      await fireEvent.press(screen.getByLabelText("Always allow"));
    });
    expect(await screen.findByLabelText("Always allow")).toBeTruthy();
    expect(app.calls).toContainEqual({
      method: "PUT",
      path: "/api/approval-settings/default",
      body: { mode: "always" },
    });
  });
});

describe("dictating a new session", () => {
  async function dictating(options: { readonly initialUrl?: string } = {}) {
    const recognizer = fakeRecognizer();
    const app = await mountNewSession({ ...options, recognizer });
    await screen.findByText("OpenCode");
    await fireEvent.press(screen.getByRole("button", { name: "Dictate" }));
    await act(async () => recognizer.events().onStart());
    return { app, recognizer };
  }
  const say = (recognizer: ReturnType<typeof fakeRecognizer>, words: string) =>
    act(async () => recognizer.events().onWords({ words, final: false }));

  it("starts a session with the words on screen, and a late result changes nothing", async () => {
    const { app, recognizer } = await dictating({ initialUrl: "/new?repository=acme%2Fapi" });
    await say(recognizer, "Fix the login redirect");
    expect(screen.getByLabelText("Describe the task").props.value).toBe("Fix the login redirect");
    await tapStart();
    expect(recognizer.calls).toContain("abort");
    await say(recognizer, "Fix the login redirect twice");
    await waitFor(() => expect(app.router.getPathname()).toBe("/sessions/sess_new"));
    expect(app.starts()).toHaveLength(1);
    expect(app.starts()[0]).toMatchObject({ instruction: { text: "Fix the login redirect" } });
  });

  it("clears the last start's notice once words are heard", async () => {
    const recognizer = fakeRecognizer();
    await mountNewSession({ recognizer });
    await screen.findByText("OpenCode");
    await typeTask("Fix it");
    await tapStart();
    expect(screen.getByTestId("new-session-notice")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Dictate" }));
    await say(recognizer, "now");
    expect(screen.queryByTestId("new-session-notice")).toBeNull();
  });

  it.each(["/new/repo", "/settings"])(
    "ends with the words kept when %s covers it",
    async (over) => {
      const { recognizer } = await dictating();
      await say(recognizer, "Fix it");
      expect(recognizer.calls).not.toContain("abort");
      await act(async () => navigation.push(over));
      expect(recognizer.calls).toContain("abort");
      await act(async () => recognizer.events().onEnd());
      await act(async () => navigation.back());
      expect(screen.getByLabelText("Describe the task").props.value).toBe("Fix it");
      expect(recognizer.started()).toBe(1);
    },
  );

  it("listens once on Home's request, and not again after a sheet closes", async () => {
    const recognizer = fakeRecognizer();
    askToDictate();
    await mountNewSession({ recognizer });
    await waitFor(() => expect(recognizer.started()).toBe(1));
    expect(takeDictationRequest()).toBe(false);
    await act(async () => navigation.push("/new/repo"));
    await act(async () => recognizer.events().onEnd());
    await act(async () => navigation.back());
    expect(screen.getByRole("button", { name: "Dictate" })).toBeTruthy();
    expect(recognizer.started()).toBe(1);
  });

  it("never listens because of a link", async () => {
    const recognizer = fakeRecognizer();
    await mountNewSession({ recognizer, initialUrl: "/new?dictate=1" });
    await screen.findByText("OpenCode");
    expect(recognizer.calls).toEqual([]);
  });

  it("shows why it could not listen, under the composer", async () => {
    const recognizer = fakeRecognizer();
    recognizer.held = "denied";
    await mountNewSession({ recognizer });
    await screen.findByText("OpenCode");
    await fireEvent.press(screen.getByRole("button", { name: "Dictate" }));
    expect(await screen.findByRole("button", { name: "Open Settings" })).toBeTruthy();
  });
});

describe("the new session's connections", () => {
  const NOTION = { id: "notion", name: "Notion", blurb: "", removeAccessHint: "", tools: [] };
  const row = (connectionId: string, outsideWorkspaceName: string) => ({
    connectionId,
    provider: "notion",
    status: "active",
    available: true,
    outsideWorkspaceName,
    connectedAt: null,
    reconnectBy: null,
  });
  const read = (ids: string[]) =>
    answered(200, {
      connections: ids.map((connectionId) => ({ connectionId, access: "read" })),
    });

  function withConnections(defaults: string[] = []): Map<string, Answer> {
    const answers = defaultAnswers();
    answers.set(
      "GET /api/connections",
      answered(200, {
        providers: [NOTION],
        connections: [row("tc_1", "Acme"), row("tc_2", "Beta")],
      }),
    );
    answers.set("GET /api/repositories/rc_api/connection-defaults", read(defaults));
    answers.set("GET /api/repositories/rc_web/connection-defaults", read([]));
    answers.set("PUT /api/repositories/rc_api/connection-defaults", (call) =>
      answered(200, call.body),
    );
    return answers;
  }

  async function closeAdd() {
    await act(async () => {
      // The sheet is modal to a screen reader, so the scrim behind it is found by its id.
      await fireEvent.press(screen.getByTestId("add-scrim", { includeHiddenElements: true }));
    });
  }

  async function openConnections(tail: string) {
    await fireEvent.press(screen.getByLabelText("Add"));
    await fireEvent.press(await screen.findByRole("menuitem", { name: `Connections, ${tail}` }));
  }

  it("starts from the repository's default, shows it by the composer, and carries it", async () => {
    const app = await mountNewSession({
      answers: withConnections(["tc_1"]),
      initialUrl: "/new?repository=acme%2Fapi",
    });
    // One connection on is named by the composer.
    expect(await screen.findByLabelText("Notion · Acme")).toBeTruthy();
    await typeTask("Summarise the spec page");
    await tapStart();
    await waitFor(() => expect(app.starts()).toHaveLength(1));
    expect(app.starts()[0]?.connections).toEqual([{ connectionId: "tc_1", access: "read" }]);
  });

  it("carries what the switches turn on, and nothing once a repository with no default is chosen", async () => {
    const app = await mountNewSession({ answers: withConnections(["tc_1"]) });
    await screen.findByText("OpenCode");
    await chooseRepository("acme/api");
    await closeSheet();
    await openConnections("1 on");
    await fireEvent(await screen.findByLabelText("Notion · Beta"), "valueChange", true);
    expect(screen.getByLabelText("Notion · Beta").props.value).toBe(true);
    await closeAdd();
    expect(await screen.findByLabelText("2 connections")).toBeTruthy();
    await typeTask("Compare the two pages");
    await tapStart();
    await waitFor(() => expect(app.starts()).toHaveLength(1));
    expect(app.starts()[0]?.connections).toEqual([
      { connectionId: "tc_1", access: "read" },
      { connectionId: "tc_2", access: "read" },
    ]);
  });

  it("starts with every connection off on a repository with no default, and sends no field", async () => {
    const app = await mountNewSession({
      answers: withConnections(),
      initialUrl: "/new?repository=acme%2Fweb",
    });
    await screen.findByText("acme/web");
    await openConnections("Off");
    expect((await screen.findByLabelText("Notion · Acme")).props.value).toBe(false);
    // Nothing on and nothing saved: the repository's default has nothing to keep.
    const keep = screen.getByLabelText(SESSION_CONNECTION_COPY.repositoryDefault);
    expect(keep.props.disabled).toBe(true);
    await closeAdd();
    await typeTask("Fix it");
    await tapStart();
    await waitFor(() => expect(app.starts()).toHaveLength(1));
    expect(app.starts()[0]).not.toHaveProperty("connections");
  });

  it("offers no repository default without a repository", async () => {
    await mountNewSession({ answers: withConnections() });
    await screen.findByText("OpenCode");
    await openConnections("Off");
    expect(await screen.findByLabelText("Notion · Acme")).toBeTruthy();
    expect(screen.queryByLabelText(SESSION_CONNECTION_COPY.repositoryDefault)).toBeNull();
  });

  it("keeps the choice for new sessions in the repository, and clears it", async () => {
    const app = await mountNewSession({
      answers: withConnections(),
      initialUrl: "/new?repository=acme%2Fapi",
    });
    await screen.findByText("acme/api");
    await openConnections("Off");
    await fireEvent(await screen.findByLabelText("Notion · Acme"), "valueChange", true);
    const keep = () => screen.getByLabelText(SESSION_CONNECTION_COPY.repositoryDefault);
    expect(keep().props.value).toBe(false);
    await act(async () => {
      await fireEvent(keep(), "valueChange", true);
    });
    await waitFor(() => expect(keep().props.value).toBe(true));
    expect(app.calls).toContainEqual({
      method: "PUT",
      path: "/api/repositories/rc_api/connection-defaults",
      body: { connections: [{ connectionId: "tc_1", access: "read" }] },
    });
    await act(async () => {
      await fireEvent(keep(), "valueChange", false);
    });
    await waitFor(() => expect(keep().props.value).toBe(false));
    expect(app.calls.at(-1)).toEqual({
      method: "PUT",
      path: "/api/repositories/rc_api/connection-defaults",
      body: { connections: [] },
    });
    // The session's own choice is not the repository's default.
    expect(screen.getByLabelText("Notion · Acme").props.value).toBe(true);
  });

  it("says why the repository's default was not kept", async () => {
    const answers = withConnections();
    answers.set(
      "PUT /api/repositories/rc_api/connection-defaults",
      answered(400, { error: "invalid_request", reason: "connections" }),
    );
    const app = await mountNewSession({ answers, initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByText("acme/api");
    await openConnections("Off");
    await fireEvent(await screen.findByLabelText("Notion · Acme"), "valueChange", true);
    await act(async () => {
      await fireEvent(
        screen.getByLabelText(SESSION_CONNECTION_COPY.repositoryDefault),
        "valueChange",
        true,
      );
    });
    expect(await screen.findByText(SESSION_CONNECTION_COPY.refused)).toBeTruthy();
    expect(screen.getByLabelText(SESSION_CONNECTION_COPY.repositoryDefault).props.value).toBe(
      false,
    );
    await waitFor(() =>
      expect(app.calls.filter((call) => call.path === "/api/connections")).toHaveLength(2),
    );
  });

  it("keeps the words and says so when the Worker refuses the start's connections", async () => {
    const answers = withConnections(["tc_1"]);
    answers.set(
      "POST /api/sessions",
      answered(400, { error: "invalid_request", reason: "connections" }),
    );
    const app = await mountNewSession({ answers, initialUrl: "/new?repository=acme%2Fapi" });
    await screen.findByLabelText("Notion · Acme");
    await typeTask("Summarise the spec page");
    await tapStart();
    expect(await screen.findByText(SESSION_CONNECTION_COPY.refused)).toBeTruthy();
    expect(app.router.getPathname()).toBe("/new");
    expect(screen.getByLabelText("Describe the task").props.value).toBe("Summarise the spec page");
    await waitFor(() =>
      expect(app.calls.filter((call) => call.path === "/api/connections")).toHaveLength(2),
    );
  });
});
