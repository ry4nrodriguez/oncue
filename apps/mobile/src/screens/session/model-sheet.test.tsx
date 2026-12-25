/**
 * The model sheet: it lists the workspace's models, a choice rides the next
 * message (nothing is sent on choosing), choosing the run's own model clears
 * a choice, a working run keeps its model, and a rejected key is listed with
 * Replace.
 */
import { beforeEach, describe, expect, it } from "@jest/globals";
import type { RunView } from "@oncue/protocol";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Text } from "react-native";
import type { PhoneApi } from "../../api/request";
import type { Services } from "../../services";
import { ServicesProvider } from "../../services";
import { fixture, viewOf } from "./harness.test-helper";
import { ModelSheet } from "./ModelSheet";
import { publishShownRun, resetSessionLink, useNextModel } from "./session-link";

const SPEC = {
  contextWindow: 200000,
  effort: null,
  defaultEffort: null,
  price: { inputPerMTok: 3, outputPerMTok: 15 },
  status: "current",
  recommended: true,
};

const ME = {
  setup: {
    kind: "ready",
    repositories: [{ repositoryConnectionId: "repo_1", fullName: "acme/app" }],
    modelConnections: [
      {
        modelConnectionId: "conn_1",
        label: "anthropic",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        models: [{ ...SPEC, modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
      },
      {
        modelConnectionId: "conn_2",
        label: "openai",
        provider: "openai",
        modelId: "gpt-6-sol",
        models: [{ ...SPEC, modelId: "gpt-6-sol", name: "GPT-6 Sol", contextWindow: 400000 }],
      },
    ],
    inactiveModelConnections: [
      { modelConnectionId: "conn_3", provider: "openai", status: "invalid", activeSessions: 1 },
    ],
  },
};

function services(): Services {
  const api: PhoneApi = {
    request: async (path) =>
      path === "/api/me" ? { kind: "answered", status: 200, body: ME } : { kind: "unreachable" },
    requestRaw: async () => ({ kind: "unreachable" }),
  };
  return {
    config: { origin: "http://localhost:6273", signIn: "stand-in" },
    auth: {} as never,
    api,
    cache: {} as never,
    network: { isOffline: () => false, subscribe: () => () => undefined },
  };
}

function Choice() {
  const next = useNextModel("sess_1", "run_1");
  return next === null ? null : <Text>{`chosen ${next.record.modelId} ${next.charged}`}</Text>;
}

async function show() {
  await render(
    <ServicesProvider value={services()}>
      <ModelSheet sessionId="sess_1" />
      <Choice />
    </ServicesProvider>,
  );
}

const ENDED = viewOf(fixture("permission-flow")).run as RunView;
const WORKING = viewOf(fixture("good-stream", 13)).run as RunView;

beforeEach(() => resetSessionLink());

describe("the model sheet", () => {
  it("lists the models, and a choice waits for the next message", async () => {
    publishShownRun("sess_1", { run: ENDED, usedTokens: 1000 });
    await show();
    await waitFor(() => expect(screen.getByText("GPT-6 Sol")).toBeTruthy());
    expect(
      screen.getByRole("button", { name: /Sonnet 4\.5/ }).props.accessibilityState.selected,
    ).toBe(true);
    await fireEvent.press(screen.getByRole("button", { name: /GPT-6 Sol/ }));
    expect(screen.getByText("chosen gpt-6-sol OpenAI key")).toBeTruthy();
  });

  it("lists a rejected key with Replace, never as a choice", async () => {
    publishShownRun("sess_1", { run: ENDED, usedTokens: null });
    await show();
    await waitFor(() => expect(screen.getByText("Key rejected")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Replace the OpenAI key" })).toBeTruthy();
  });

  it("keeps a working run's model", async () => {
    publishShownRun("sess_1", { run: WORKING, usedTokens: null });
    await show();
    expect(screen.getByTestId("model-sheet-locked")).toBeTruthy();
    expect(screen.queryByText("GPT-6 Sol")).toBeNull();
  });
});
