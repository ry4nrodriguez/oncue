import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionFileUrl } from "@/lib/api/sessions";
import {
  archiveSession,
  createSession,
  deleteSession,
  fetchArtifact,
  fetchSessionCost,
  fetchSessionFile,
  keepSandboxAlive,
  listSessions,
  queueAction,
  sideChatTransport,
  stopSandbox,
  unarchiveSession,
} from "./sessions";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createSession", () => {
  it("POSTs the commandId/instruction shape and returns the parsed result", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createSession({ commandId: "cmd-1", text: "Fix the bug" });

    expect(result).toEqual({ kind: "created", sessionId: "s1" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions");
    expect(JSON.parse(init.body as string)).toEqual({
      commandId: "cmd-1",
      instruction: { messageId: "cmd-1", text: "Fix the bug", attachments: [] },
    });
  });

  it("names the model and effort when the composer chose them, and nothing when it did not", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createSession({
      commandId: "cmd-1",
      text: "Fix the bug",
      modelConnectionId: "mc_1",
      modelId: "claude-sonnet-5",
      effort: "low",
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      modelConnectionId: "mc_1",
      modelId: "claude-sonnet-5",
      effort: "low",
    });

    // A model with no effort parameter names null; an unchosen effort names nothing.
    await createSession({ commandId: "cmd-2", text: "x", modelConnectionId: "mc_1", effort: null });
    const [, second] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(second.body as string)).toMatchObject({ effort: null });
    expect(Object.hasOwn(JSON.parse(second.body as string) as object, "modelId")).toBe(false);
  });

  it("names the harness only when the composer offered a choice of one", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createSession({ commandId: "cmd-1", text: "x", runtime: "opencode" });
    await createSession({ commandId: "cmd-2", text: "x" });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(bodies[0].runtime).toBe("opencode");
    expect(Object.hasOwn(bodies[1], "runtime")).toBe(false);
  });

  it("sends skipRequiredChecks only when the person asked to skip", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createSession({ commandId: "cmd-1", text: "x", skipRequiredChecks: true });
    await createSession({ commandId: "cmd-2", text: "x", skipRequiredChecks: false });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(bodies[0].skipRequiredChecks).toBe(true);
    expect(Object.hasOwn(bodies[1], "skipRequiredChecks")).toBe(false);
  });

  it("sends the picked connections only when some are picked", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const connections = [{ connectionId: "tc_1", access: "read" as const }];
    await createSession({ commandId: "cmd-1", text: "x", connections });
    await createSession({ commandId: "cmd-2", text: "x", connections: [] });
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(bodies[0].connections).toEqual(connections);
    expect(Object.hasOwn(bodies[1], "connections")).toBe(false);
  });

  it("names the branch and the mode only when the composer chose them", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createSession({
      commandId: "cmd-1",
      text: "x",
      branch: "feature/login",
      branchMode: "existing_branch",
    });
    await createSession({ commandId: "cmd-2", text: "x" });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(bodies[0]).toMatchObject({ branch: "feature/login", branchMode: "existing_branch" });
    expect(Object.hasOwn(bodies[1], "branch")).toBe(false);
    expect(Object.hasOwn(bodies[1], "branchMode")).toBe(false);
  });

  it("returns unreachable when the fetch itself rejects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    expect(await createSession({ commandId: "cmd-1", text: "x" })).toEqual({ kind: "unreachable" });
  });

  it("returns unreachable when the body is not valid JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 201 })),
    );

    expect(await createSession({ commandId: "cmd-1", text: "x" })).toEqual({ kind: "unreachable" });
  });
});

describe("listSessions", () => {
  it("GETs /api/sessions and returns the parsed result", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await listSessions()).toEqual({ kind: "listed", sessions: [] });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/sessions");
  });

  it("names the branch and the mode only when the composer chose them", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ sessionId: "s1" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createSession({
      commandId: "cmd-1",
      text: "x",
      branch: "feature/login",
      branchMode: "existing_branch",
    });
    await createSession({ commandId: "cmd-2", text: "x" });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(bodies[0]).toMatchObject({ branch: "feature/login", branchMode: "existing_branch" });
    expect(Object.hasOwn(bodies[1], "branch")).toBe(false);
    expect(Object.hasOwn(bodies[1], "branchMode")).toBe(false);
  });

  it("returns unreachable when the fetch itself rejects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    expect(await listSessions()).toEqual({ kind: "unreachable" });
  });
});

describe("stopSandbox", () => {
  it("posts to the session's stop path and never throws", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        calls.push(input);
        return new Response(JSON.stringify({ sessionId: "s 1", generation: 1 }), { status: 200 });
      }),
    );
    await expect(stopSandbox("s 1")).resolves.toEqual({ kind: "stopped", generation: 1 });
    expect(calls).toEqual(["/api/sessions/s%201/sandbox/stop"]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(stopSandbox("s")).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("keepSandboxAlive", () => {
  it("posts an empty JSON body to the session's keep-alive path and never throws", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ expiresAt: "2026-09-02T01:00:00.000Z" }), {
          status: 200,
        });
      }),
    );
    await expect(keepSandboxAlive("s 1")).resolves.toEqual({
      kind: "kept",
      expiresAt: "2026-09-02T01:00:00.000Z",
    });
    expect(calls).toEqual([
      {
        url: "/api/sessions/s%201/sandbox/keep-alive",
        init: { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 502 })),
    );
    await expect(keepSandboxAlive("s")).resolves.toEqual({ kind: "unreachable" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(keepSandboxAlive("s")).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("fetchSessionFile", () => {
  function answering(status: number, body: BodyInit | null, headers: Record<string, string> = {}) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(body, { status, headers });
      }),
    );
    return calls;
  }

  it("asks for the path at the base commit, and for the whole file to download", async () => {
    const calls = answering(200, "hello\n", { "x-oncue-file-kind": "text" });
    expect(await fetchSessionFile("s 1", "src/a b.ts")).toEqual({ kind: "text", text: "hello\n" });
    expect(calls).toEqual(["/api/sessions/s%201/files?path=src%2Fa+b.ts"]);
    expect(sessionFileUrl("s", "x/y", true)).toBe("/api/sessions/s/files?path=x%2Fy&download=1");
  });

  it("reads each answer the Worker gives", async () => {
    answering(200, new Uint8Array([1]), { "x-oncue-file-kind": "image" });
    expect((await fetchSessionFile("s", "a.png")).kind).toBe("image");
    answering(200, new Uint8Array([0]), { "x-oncue-file-kind": "binary" });
    expect(await fetchSessionFile("s", "a.bin")).toEqual({ kind: "binary" });
    answering(413, JSON.stringify({ error: "too_large", size: 5 }));
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "too_large", size: 5 });
    answering(413, "not json");
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "too_large", size: null });
    answering(404, JSON.stringify({ error: "not_found" }));
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "not_found" });
    answering(404, JSON.stringify({ error: "no_repository" }));
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "unavailable" });
    answering(422, JSON.stringify({ error: "not_a_file" }));
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "not_a_file" });
    answering(409, JSON.stringify({ error: "github_reverification_required" }));
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "reconnect_github" });
    answering(502, JSON.stringify({ error: "github_failed" }));
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "unavailable" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchSessionFile("s", "a")).toEqual({ kind: "unavailable" });
  });
});

describe("fetchArtifact", () => {
  it("returns the bytes on a 200 and unavailable for anything else, never throwing", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response("artifact bytes", { status: 200 });
      }),
    );
    const fetched = await fetchArtifact("s 1", "art/1");
    expect(fetched.kind).toBe("fetched");
    expect(fetched.kind === "fetched" ? await fetched.blob.text() : null).toBe("artifact bytes");
    expect(calls).toEqual(["/api/sessions/s%201/artifacts/art%2F1"]);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "artifact_unavailable" }), { status: 404 }),
      ),
    );
    await expect(fetchArtifact("s", "a")).resolves.toEqual({ kind: "unavailable" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(fetchArtifact("s", "a")).resolves.toEqual({ kind: "unavailable" });
  });
});

describe("deleteSession", () => {
  it("sends DELETE to the session's path and never throws", async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        calls.push({ url: input, method: init?.method });
        return new Response(null, { status: 202 });
      }),
    );
    await expect(deleteSession("s 1")).resolves.toEqual({ kind: "deleted" });
    expect(calls).toEqual([{ url: "/api/sessions/s%201", method: "DELETE" }]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(deleteSession("s")).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("archiveSession and unarchiveSession", () => {
  it("post to their paths with the confirmation, and never throw", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        calls.push({ url: input, body: JSON.parse(String(init?.body)) });
        return new Response(
          JSON.stringify({ state: input.endsWith("/archive") ? "archived" : "active" }),
          {
            status: 200,
          },
        );
      }),
    );
    await expect(archiveSession("s 1", true)).resolves.toEqual({
      kind: "changed",
      state: "archived",
    });
    await expect(unarchiveSession("s 1")).resolves.toEqual({ kind: "changed", state: "active" });
    expect(calls).toEqual([
      { url: "/api/sessions/s%201/archive", body: { cancelOpenRun: true } },
      { url: "/api/sessions/s%201/unarchive", body: {} },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 502 })),
    );
    await expect(archiveSession("s", false)).resolves.toEqual({ kind: "failed" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(unarchiveSession("s")).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("fetchSessionCost", () => {
  it("reads the session's cost path and never throws", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        calls.push(input);
        return Response.json({ cost: null });
      }),
    );
    await expect(fetchSessionCost("s 1")).resolves.toEqual({ kind: "cost", cost: null });
    expect(calls).toEqual(["/api/sessions/s%201/cost"]);

    // An older Worker answers its catch-all page, which is no JSON.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>", { status: 404 })),
    );
    await expect(fetchSessionCost("s")).resolves.toEqual({ kind: "unreachable" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(fetchSessionCost("s")).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("queueAction", () => {
  it("posts an edit's words, and an empty body otherwise, to the message's route", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return new Response("{}", { status: 200 });
      }),
    );
    await expect(queueAction("s 1", "m1", "edit", "new")).resolves.toEqual({ kind: "done" });
    await expect(queueAction("s 1", "m1", "send_now")).resolves.toEqual({ kind: "done" });
    expect(calls.map((call) => [call.url, call.init?.body])).toEqual([
      ["/api/sessions/s%201/queue/m1/edit", JSON.stringify({ text: "new" })],
      ["/api/sessions/s%201/queue/m1/send-now", "{}"],
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "run_paused" }), { status: 409 })),
    );
    await expect(queueAction("s", "m1", "send_now")).resolves.toEqual({
      kind: "refused",
      reason: "run_paused",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(queueAction("s", "m1", "remove")).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("sideChatTransport", () => {
  it("calls each side-chat route with its method and body, and reads each answer", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const answers: Response[] = [
      new Response(JSON.stringify({ chats: [] }), { status: 200 }),
      new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
      new Response(JSON.stringify({ chatId: 1, questionId: "q_1", answerId: "side_1" }), {
        status: 202,
      }),
      new Response(JSON.stringify({ error: "busy" }), { status: 409 }),
      new Response("{}", { status: 200 }),
      new Response("not json", { status: 502 }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET", body: init?.body });
        return answers.shift() as Response;
      }),
    );
    const side = sideChatTransport("s 1");
    const question = { messageId: "q_1", text: "Why?" } as never;
    await expect(side.list()).resolves.toEqual({ kind: "ok", value: { chats: [] } });
    await expect(side.read(3)).resolves.toEqual({ kind: "not_found" });
    await expect(side.ask(null, question)).resolves.toMatchObject({ kind: "ok" });
    await expect(side.ask(3, question)).resolves.toEqual({ kind: "refused", reason: "busy" });
    await expect(side.stop(3)).resolves.toEqual({ kind: "ok", value: null });
    await expect(side.remove(3)).resolves.toEqual({ kind: "unreachable" });
    expect(calls).toEqual([
      { url: "/api/sessions/s%201/side-chats", method: "GET", body: undefined },
      { url: "/api/sessions/s%201/side-chats/3", method: "GET", body: undefined },
      { url: "/api/sessions/s%201/side-chats", method: "POST", body: JSON.stringify(question) },
      {
        url: "/api/sessions/s%201/side-chats/3/messages",
        method: "POST",
        body: JSON.stringify(question),
      },
      { url: "/api/sessions/s%201/side-chats/3/stop", method: "POST", body: "{}" },
      { url: "/api/sessions/s%201/side-chats/3", method: "DELETE", body: undefined },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(side.list()).resolves.toEqual({ kind: "unreachable" });
  });
});
