import { describe, expect, it } from "@jest/globals";
import type { ModelConnectionSummary, SetupState } from "@oncue/client";
import { act, renderHook } from "@testing-library/react-native";
import type { Api, ApiAnswer } from "../api/request";
import { createIds } from "./ids";
import {
  connectedProvidersOf,
  defaultModel,
  harnessOptions,
  modelOptions,
  startChoices,
  startProblem,
  useNewSession,
} from "./new-session";
import { requestOutcome, useRequest } from "./use-request";

const SPEC = {
  modelId: "claude-sonnet-4-5-20250929",
  name: "Claude Sonnet 4.5",
  contextWindow: 200_000,
  effort: null,
  defaultEffort: null,
  price: { inputPerMTok: 3, outputPerMTok: 15 },
  status: "current" as const,
  recommended: true,
};

const ANTHROPIC: ModelConnectionSummary = {
  modelConnectionId: "mc_a",
  label: "Anthropic",
  provider: "anthropic",
  modelId: SPEC.modelId,
  models: [SPEC, { ...SPEC, modelId: "old", status: "legacy", recommended: false }],
};
const OPENAI: ModelConnectionSummary = {
  modelConnectionId: "mc_o",
  label: "OpenAI",
  provider: "openai",
  modelId: "gpt",
};

describe("what a new session can start from", () => {
  it("lists current models per key, and a key's own model when no catalog came", () => {
    expect(modelOptions([OPENAI, ANTHROPIC]).map((option) => option.modelId)).toEqual([
      "gpt",
      SPEC.modelId,
    ]);
    expect(modelOptions([{ modelConnectionId: "x", label: "x" }])).toEqual([]);
  });

  it("picks the oldest key's recommended model when the person picked none", () => {
    expect(defaultModel(modelOptions([OPENAI, ANTHROPIC]))?.connectionId).toBe("mc_a");
    expect(defaultModel([])).toBeNull();
  });

  it("says which harnesses are ready, need a key, or are not available", () => {
    const connected = connectedProvidersOf([ANTHROPIC]);
    expect(connected).toEqual(new Set(["anthropic"]));
    const options = harnessOptions([{ id: "opencode" }, { id: "codex" }], connected);
    const state = Object.fromEntries(options.map((option) => [option.id, option.state]));
    expect(state.opencode).toBe("ready");
    expect(state.codex).toBe("needs_key");
    expect(state.claude).toBe("unavailable");
    expect(
      harnessOptions(undefined, connected).filter((option) => option.state !== "unavailable"),
    ).toHaveLength(1);
  });

  it("offers nothing while setup is unfinished", () => {
    expect(startChoices({ kind: "connect_github", installUrl: null })).toBeNull();
    const ready: SetupState = {
      kind: "ready",
      repositories: [{ repositoryConnectionId: "rc_1", fullName: "acme/app" }],
      modelConnections: [ANTHROPIC],
      runtimes: [
        { id: "opencode", name: "OpenCode", providers: [], images: true, holdsToolCalls: true },
      ],
    };
    expect(startChoices(ready)).toMatchObject({
      repositories: [{ id: "rc_1", fullName: "acme/app" }],
      models: [{ modelId: SPEC.modelId }],
    });
    expect(startProblem({ text: "  " })).not.toBeNull();
    expect(startProblem({ text: "Go" })).toBeNull();
  });
});

/** An API whose answers to `POST /api/sessions` the test sets in turn, recording each body. */
function api(answers: ApiAnswer[]) {
  const bodies: unknown[] = [];
  const value: Api = {
    request: async (_path, options) => {
      bodies.push(options?.body);
      return answers.shift() ?? { kind: "unreachable" };
    },
  };
  return { value, bodies };
}

describe("the start button", () => {
  it("keeps the start's id after no answer, so a second tap is the same start, and frees it once created", async () => {
    const { value, bodies } = api([
      { kind: "unreachable" },
      { kind: "answered", status: 201, body: { sessionId: "sess_1" } },
      { kind: "answered", status: 201, body: { sessionId: "sess_2" } },
    ]);
    let next = 0;
    const hook = await renderHook(() => useNewSession(value, () => `start_${++next}`));
    await act(async () => {
      await hook.result.current.start({ text: "Fix it." });
    });
    expect(hook.result.current.status).toBe("not_sent");
    expect(hook.result.current.problem).toContain("couldn't be reached");
    await act(async () => {
      await hook.result.current.start({ text: "Fix it." });
    });
    expect(hook.result.current.sessionId).toBe("sess_1");
    await act(async () => {
      await hook.result.current.start({ text: "Another." });
    });
    expect(bodies.map((body) => (body as { commandId: string }).commandId)).toEqual([
      "start_1",
      "start_1",
      "start_2",
    ]);
    await hook.unmount();
  });

  it("says a refusal in the composer's words and sends nothing for empty text", async () => {
    const { value, bodies } = api([
      { kind: "answered", status: 409, body: { error: "base_moved" } },
    ]);
    const hook = await renderHook(() => useNewSession(value, () => "id"));
    await act(async () => {
      expect(await hook.result.current.start({ text: "  " })).toBeNull();
    });
    expect(bodies).toHaveLength(0);
    await act(async () => {
      await hook.result.current.start({ text: "Go" });
    });
    expect(hook.result.current.status).toBe("failed");
    expect(hook.result.current.problem).toContain("The branch moved on GitHub");
    await hook.unmount();
  });
});

describe("any request a screen runs", () => {
  it("runs once per tap, and ignores a second tap while the first is out", async () => {
    let calls = 0;
    let release: (value: { kind: "kept"; expiresAt: string }) => void = () => undefined;
    const hook = await renderHook(() =>
      useRequest(
        () =>
          new Promise<{ kind: "kept"; expiresAt: string }>((resolve) => {
            calls += 1;
            release = resolve;
          }),
      ),
    );
    let first: Promise<unknown> = Promise.resolve();
    await act(async () => {
      first = hook.result.current.run();
    });
    expect(hook.result.current.status).toBe("sending");
    await act(async () => {
      expect(await hook.result.current.run()).toBeNull();
    });
    await act(async () => {
      release({ kind: "kept", expiresAt: "t" });
      await first;
    });
    expect(calls).toBe(1);
    expect(hook.result.current.status).toBe("sent");
    await act(async () => hook.result.current.reset());
    expect(hook.result.current.status).toBe("idle");
    await hook.unmount();
  });

  it("calls a thrown request not sent", async () => {
    const hook = await renderHook(() =>
      useRequest(async (): Promise<{ kind: "read" }> => {
        throw new Error("boom");
      }),
    );
    await act(async () => {
      await hook.result.current.run();
    });
    expect(hook.result.current.status).toBe("not_sent");
    await hook.unmount();
  });

  it("puts every refusal in words a person can act on", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ kind: "denied" }, "signed out"],
      [{ kind: "not_running" }, "not running"],
      [{ kind: "not_found" }, "no longer exists"],
      [{ kind: "already_connected" }, "Replace that one"],
      [{ kind: "validation_failed", category: "nonsense" }, "didn't accept"],
      [{ kind: "test_failed", reason: "nonsense" }, "Modal didn't accept"],
      [{ kind: "invalid", reason: "credential" }, "Paste the whole key"],
      [{ kind: "invalid", reason: "name_reserved" }, "name_reserved"],
      [{ kind: "invalid" }, "isn't valid"],
      [{ kind: "invalid_host", host: "x y", reason: "not_a_hostname" }, "x y can't be used"],
      [{ kind: "too_many_hosts", limit: 20 }, "At most 20"],
      [{ kind: "unconfigured" }, "no GitHub App"],
      [{ kind: "refused", reason: "rate_limited" }, "Too many previews"],
      [{ kind: "refused", reason: "too_many_devices" }, "Not accepted: too_many_devices"],
      [{ kind: "unreadable" }, "couldn't read"],
      [{ kind: "reconnect_github" }, "Reconnect GitHub"],
      [{ kind: "too_large" }, "too large"],
      [{ kind: "not_a_file" }, "folder"],
      [{ kind: "failed", message: "The stop failed." }, "The stop failed."],
      [{ kind: "failed" }, "couldn't do that"],
      [{ kind: "something_new" }, "couldn't do that"],
    ];
    for (const [result, words] of cases) {
      const outcome = requestOutcome(result as { kind: string });
      expect(outcome.status).toBe("failed");
      expect(outcome.problem).toContain(words);
    }
    expect(requestOutcome({ kind: "saved" })).toEqual({ status: "sent", problem: null });
    expect(requestOutcome({ kind: "unreachable" }).status).toBe("not_sent");
  });
});

describe("ids", () => {
  it("use the engine's UUID when it has one, and make UUID-shaped ids otherwise", () => {
    expect(createIds({ randomUUID: () => "uuid" })()).toBe("uuid");
    const fromBytes = createIds({
      getRandomValues: (bytes) => {
        bytes.fill(255);
        return bytes;
      },
    })();
    expect(fromBytes).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const plain = createIds(undefined);
    const ids = new Set(Array.from({ length: 200 }, () => plain()));
    expect(ids.size).toBe(200);
  });
});
