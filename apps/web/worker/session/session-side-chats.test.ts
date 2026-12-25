// Side chats (record 13, "Side chat") through the object's real seams: a
// question answered by the session's own model with the workspace's key,
// streamed to every device, stored in its own tables and never in the event
// log, with its tokens in the session's ledger.

import { env, runInDurableObject } from "cloudflare:test";
import { SIDE_LIMITS, type SideQuestion } from "@oncue/protocol";
import { testModelRecord } from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import { deriveKeyring, sealCredential } from "../broker/envelope";
import { createProviderDouble, type DoubleMode } from "../test/provider-double";
import {
  eventTypes,
  MODAL_CREDENTIAL,
  OWNER_USER_ID,
  openClient,
  REAL_KEYRING_VALUE,
  REPOSITORY,
  registerSessionWorlds,
  type SessionWorld,
  seedModelConnection,
  sessionOnRealDriver,
  setObjectEnv,
  settle,
  stubFor,
  waitFor,
} from "../test/session-world";
import {
  chatTitle,
  handleSideChat,
  lowestEffort,
  questionText,
  readDigestRows,
  SideAnswers,
  type SideChatOp,
  type SideChatResult,
} from "./object/side-chat";
import { forgetSpendMemory } from "./object/spend-gate";
import type { SessionObject } from "./session-object";
import { SIDE_INSTRUCTIONS } from "./side-digest";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const PROVIDER_URL = "https://api.anthropic.com/v1/messages";
const SIDE_MODEL = { ...testModelRecord(), modelId: "claude-sonnet-5", effort: "high" as const };

type Stub = DurableObjectStub<SessionObject>;

/** Seals a real key on the session's connection, so the object can open it. */
async function sealKey(workspaceId: string): Promise<void> {
  const derived = await deriveKeyring(REAL_KEYRING_VALUE, "credential");
  if (derived.kind !== "ok") {
    throw new Error("the test runner always configures a keyring");
  }
  const sealed = await sealCredential(
    derived.keyring,
    { connectionId: "conn_1", workspaceId, provider: "anthropic" },
    "sk-ant-side-0000",
  );
  await env.DB.prepare(
    "UPDATE model_connection SET credential_reference = ?, status = 'active' WHERE connection_id = 'conn_1'",
  )
    .bind(sealed)
    .run();
}

/**
 * A provider answer the test holds open, sends text into, and ends. Its stream
 * is made inside the object's own fetch, since a body made in the test's
 * context cannot be read by the object; the test hands it plain strings.
 */
interface HeldAnswer {
  response(): Response;
  send(text: string): void;
  end(): void;
}

function heldAnswer(): HeldAnswer {
  const encoder = new TextEncoder();
  const pending: Array<string | null> = [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 900, output_tokens: 1 } } })}\n\n`,
  ];
  const push = (chunk: string | null) => {
    pending.push(chunk);
  };
  return {
    response() {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
        async pull(controller) {
          // Polls on the object's own timer: a promise the test resolved would
          // wake this stream in the test's context, which may not touch it.
          while (pending.length === 0) {
            if (cancelled) {
              return;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
          }
          const chunk = pending.shift() as string | null;
          if (chunk === null) {
            controller.close();
          } else {
            controller.enqueue(encoder.encode(chunk));
          }
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    send(text) {
      push(
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      );
    },
    end() {
      push(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 7 } })}\n\n`);
      push(null);
    },
  };
}

interface SideWorld {
  readonly world: SessionWorld;
  readonly stub: Stub;
  /** Every request body the provider was sent, in order. */
  readonly requests: Array<Record<string, unknown>>;
  /** How the provider answers the next requests; absent, the double answers at once. */
  answerWith(
    answer: ((body: Record<string, unknown>) => Response | Promise<Response>) | null,
  ): void;
}

async function sideWorld(
  sessionId: string,
  options: Parameters<typeof sessionOnRealDriver>[1] = {},
): Promise<SideWorld> {
  const world = await sessionOnRealDriver(sessionId, {
    ...options,
    body: { model: SIDE_MODEL, ...options.body },
  });
  await sealKey(world.workspaceId);
  const requests: Array<Record<string, unknown>> = [];
  let answer: ((body: Record<string, unknown>) => Response | Promise<Response>) | null = null;
  world.setController((operation, body) => {
    if (operation !== "messages") {
      return undefined;
    }
    requests.push(body);
    if (answer !== null) {
      return answer(body);
    }
    return createProviderDouble("anthropic").fetchImpl(PROVIDER_URL, {
      method: "POST",
      body: JSON.stringify(body),
    });
  });
  return {
    world,
    stub: world.stub,
    requests,
    answerWith(next) {
      answer = next;
    },
  };
}

/** Asks through the object's own route, so an answer it starts runs in its context. */
async function side(stub: Stub, op: SideChatOp): Promise<SideChatResult> {
  const response = await stub.fetch("https://session/internal/side-chat", {
    method: "POST",
    body: JSON.stringify(op),
  });
  return (await response.json()) as SideChatResult;
}

function question(messageId: string, text: string, quote?: string): SideQuestion {
  return { messageId, text, ...(quote === undefined ? {} : { quote }) } as SideQuestion;
}

function ask(stub: Stub, chatId: number | null, messageId: string, text = "What is it doing?") {
  return side(stub, { op: "ask", chatId, question: question(messageId, text) });
}

type Detail = Extract<SideChatResult, { kind: "chat" }>["detail"];

async function detail(stub: Stub, chatId: number): Promise<Detail> {
  const read = await side(stub, { op: "read", chatId });
  if (read.kind !== "chat") {
    throw new Error(`no chat ${chatId}: ${read.kind}`);
  }
  return read.detail;
}

async function answered(stub: Stub, chatId: number, count = 2): Promise<Detail> {
  let last: Detail | null = null;
  await waitFor(async () => {
    last = await detail(stub, chatId);
    return last.messages.length >= count && last.messages.at(-1)?.state !== "answering";
  }, "the answer to settle");
  return last as unknown as Detail;
}

async function sideRows(stub: Stub) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ message_id: string; state: string; text: string }>(
        "SELECT message_id, state, text FROM side_message ORDER BY position",
      )
      .toArray(),
  );
}

async function ledger(stub: Stub) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ model_id: string; calls: number; interrupted_calls: number }>(
        "SELECT model_id, calls, interrupted_calls FROM model_usage ORDER BY model_id",
      )
      .toArray(),
  );
}

async function sql(stub: Stub, statement: string, ...bindings: unknown[]): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(statement, ...bindings);
  });
}

describe("a side chat's answer", () => {
  it("comes from the session's model at its lowest effort, reaches every device, and stays out of the event log", async () => {
    const { stub, requests, world } = await sideWorld("sess_side_answer");
    const phone = await openClient(world);
    const browser = await openClient(world);
    const before = await eventTypes(stub);

    const asked = await ask(stub, null, "q_1");

    expect(asked).toMatchObject({ kind: "asked", chatId: 1, questionId: "q_1" });
    const answerId = (asked as { answerId: string }).answerId;
    expect(answerId).toMatch(/^side_/);
    const chat = await answered(stub, 1);
    expect(chat.chat).toMatchObject({ chatId: 1, title: "What is it doing?", answering: false });
    expect(chat.messages[0]).toMatchObject({
      messageId: "q_1",
      role: "user",
      state: "done",
      text: "What is it doing?",
    });
    const answer = chat.messages[1];
    expect(answer).toMatchObject({
      messageId: answerId,
      role: "assistant",
      state: "done",
      model: { provider: "anthropic", modelId: "claude-sonnet-5", effort: "low" },
    });
    expect(answer?.text.length).toBeGreaterThan(0);
    expect(answer?.usage?.inputTokens).toBeGreaterThan(0);
    expect(answer?.usage?.outputTokens).toBeGreaterThan(0);
    expect(answer?.failure).toBeUndefined();

    // One request, tool-less, at the lowest effort, told the record first.
    expect(requests).toHaveLength(1);
    const sent = requests[0] as {
      model: string;
      system: string;
      output_config: { effort: string };
      messages: Array<{ content: Array<{ text: string; cache_control?: unknown }> }>;
      tools?: unknown;
    };
    expect(sent.model).toBe("claude-sonnet-5");
    expect(sent.output_config.effort).toBe("low");
    expect(sent.system).toBe(SIDE_INSTRUCTIONS);
    expect(sent.tools).toBeUndefined();
    expect(sent.messages[0]?.content[0]?.text).toContain("<session_record>");
    expect(sent.messages[0]?.content[0]?.text).toContain("Fix the bug");
    expect(sent.messages[0]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });

    // Every device hears the chat start, both messages, the text, and the end.
    for (const client of [phone, browser]) {
      await waitFor(
        () =>
          client.received.some(
            (frame) =>
              frame.type === "side.message" &&
              (frame.message as { state: string }).state === "done" &&
              (frame.message as { role: string }).role === "assistant",
          ),
        "the settled answer frame",
      );
      const sideFrames = client.received.filter((frame) => String(frame.type).startsWith("side."));
      expect(sideFrames[0]).toMatchObject({ type: "side.chat", chatId: 1, change: "started" });
      expect(sideFrames[1]).toMatchObject({ type: "side.message", message: { messageId: "q_1" } });
      expect(sideFrames[2]).toMatchObject({
        type: "side.message",
        message: { messageId: answerId, state: "answering", text: "" },
      });
      const streamed = sideFrames
        .filter((frame) => frame.type === "side.delta")
        .map((frame) => String(frame.text))
        .join("");
      // The settled frame carries the whole text, so a delta still pending then is not sent.
      expect(answer?.text.startsWith(streamed)).toBe(true);
      const settledFrame = sideFrames.findLast(
        (frame) =>
          frame.type === "side.message" && (frame.message as { state: string }).state === "done",
      );
      expect(settledFrame?.message).toMatchObject({ text: answer?.text });
    }

    // The log gains only the ledger's own event, which is not activity.
    const after = await eventTypes(stub);
    expect(after.slice(before.length).filter((type) => type !== "usage.updated")).toEqual([]);
    expect(after.some((type) => type.startsWith("side"))).toBe(false);
    expect(await ledger(stub)).toEqual([
      { model_id: "claude-sonnet-5", calls: 1, interrupted_calls: 0 },
    ]);
    expect(await side(stub, { op: "list" })).toEqual({
      kind: "list",
      chats: [expect.objectContaining({ chatId: 1, answering: false })],
    });
  });

  it("sends a follow-up the same record byte for byte, then what happened since and the quote", async () => {
    const { stub, requests } = await sideWorld("sess_side_follow");
    await ask(stub, null, "q_1");
    await answered(stub, 1);

    expect(
      await side(stub, {
        op: "ask",
        chatId: 1,
        question: question("q_2", "And now?", "line a\nline b"),
      }),
    ).toMatchObject({ kind: "asked", chatId: 1, questionId: "q_2" });
    const chat = await answered(stub, 1, 4);

    expect(chat.messages[2]?.text).toBe("> line a\n> line b\n\nAnd now?");
    const [first, second] = requests as Array<{
      messages: Array<{ role: string; content: Array<{ text: string; cache_control?: unknown }> }>;
    }>;
    expect(second?.messages[0]).toEqual(first?.messages[0]);
    expect(second?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(second?.messages[2]?.content[0]?.text).toContain("<since_last_question>");
    expect(second?.messages[2]?.content[0]?.text).toContain("> line a");
    expect(second?.messages[2]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(await ledger(stub)).toEqual([
      { model_id: "claude-sonnet-5", calls: 2, interrupted_calls: 0 },
    ]);
  });

  it("answers a repeated question id once, whichever of its ids is sent again", async () => {
    const { stub, requests } = await sideWorld("sess_side_repeat");
    const first = await ask(stub, null, "q_1");
    await answered(stub, 1);
    const answerId = (first as { answerId: string }).answerId;

    expect(await ask(stub, null, "q_1")).toEqual(first);
    expect(await ask(stub, 1, answerId)).toEqual(first);
    expect(requests).toHaveLength(1);
  });

  it("answers with no effort named for a model that has none", async () => {
    const { stub, requests } = await sideWorld("sess_side_no_effort", {
      body: { model: testModelRecord() },
    });
    await ask(stub, null, "q_1");
    const chat = await answered(stub, 1);
    expect(chat.messages[1]?.model).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      effort: null,
    });
    expect(requests[0]).not.toHaveProperty("output_config");
  });

  it("is failed with the provider's category when the provider refuses, and counts nothing", async () => {
    const { stub, world } = await sideWorld("sess_side_refused");
    const client = await openClient(world);
    const before = await eventTypes(stub);
    world.setController((operation, body) =>
      operation === "messages"
        ? createProviderDouble("anthropic", "rate_limited" satisfies DoubleMode).fetchImpl(
            PROVIDER_URL,
            { method: "POST", body: JSON.stringify(body) },
          )
        : undefined,
    );

    await ask(stub, null, "q_1");
    const chat = await answered(stub, 1);

    expect(chat.messages[1]).toMatchObject({
      state: "failed",
      failure: "rate_limited",
      text: "",
    });
    expect(chat.messages[1]?.usage).toBeUndefined();
    expect(await ledger(stub)).toEqual([]);
    expect(await eventTypes(stub)).toEqual(before);
    await waitFor(
      () =>
        client.received.some(
          (frame) =>
            frame.type === "side.message" &&
            (frame.message as { failure?: string }).failure === "rate_limited",
        ),
      "the failed answer on the socket",
    );
    expect(client.received.some((frame) => frame.type === "side.delta")).toBe(false);
  });
});

describe("the workspace's key", () => {
  it("appears in no log line, frame, stored row, or event, whether the answer succeeds or fails", async () => {
    const KEY = "sk-ant-side-0000";
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(
          args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
        );
      }),
    );
    try {
      const { stub, world } = await sideWorld("sess_side_key_scan");
      const client = await openClient(world);
      await ask(stub, null, "q_1");
      await answered(stub, 1);
      world.setController((operation, body) =>
        operation === "messages"
          ? createProviderDouble("anthropic", "auth_failed" satisfies DoubleMode).fetchImpl(
              PROVIDER_URL,
              { method: "POST", body: JSON.stringify(body) },
            )
          : undefined,
      );
      await ask(stub, null, "q_2");
      const failed = await answered(stub, 2);
      expect(failed.messages[1]).toMatchObject({ state: "failed" });

      const stored = await runInDurableObject(stub, (_instance, state) =>
        JSON.stringify([
          state.storage.sql.exec("SELECT * FROM side_chat").toArray(),
          state.storage.sql.exec("SELECT * FROM side_message").toArray(),
          state.storage.sql.exec("SELECT envelope_json FROM event").toArray(),
        ]),
      );
      expect(stored).not.toContain(KEY);
      expect(JSON.stringify(client.received)).not.toContain(KEY);
      for (const line of lines) {
        expect(line).not.toContain(KEY);
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

describe("answers being written", () => {
  it("lets one answer run per chat and three per session, and shows the text so far", async () => {
    const side4 = await sideWorld("sess_side_busy");
    const held: HeldAnswer[] = [];
    side4.answerWith(() => {
      const answer = heldAnswer();
      held.push(answer);
      return answer.response();
    });
    const { stub } = side4;
    const client = await openClient(side4.world);

    await ask(stub, null, "q_1");
    await waitFor(() => held.length === 1, "the first request");
    held[0]?.send("partial ");
    // Text is sent in batches a moment apart, as a delta at its offset.
    await waitFor(
      () =>
        client.received.some(
          (frame) => frame.type === "side.delta" && frame.text === "partial " && frame.offset === 0,
        ),
      "the batched text",
    );
    await waitFor(
      async () => (await detail(stub, 1)).messages[1]?.text === "partial ",
      "the text so far",
    );
    expect((await detail(stub, 1)).chat.answering).toBe(true);
    expect(await ask(stub, 1, "q_1b")).toEqual({ kind: "refused", reason: "busy" });

    expect(await ask(stub, null, "q_2")).toMatchObject({ kind: "asked", chatId: 2 });
    expect(await ask(stub, null, "q_3")).toMatchObject({ kind: "asked", chatId: 3 });
    expect(await ask(stub, null, "q_4")).toEqual({ kind: "refused", reason: "busy" });
    expect(await side(stub, { op: "list" })).toMatchObject({
      chats: [{ answering: true }, { answering: true }, { answering: true }],
    });

    await waitFor(() => held.length === 3, "three requests");
    for (const answer of held) {
      answer.send("done");
      answer.end();
    }
    await answered(stub, 1);
    await answered(stub, 2);
    await answered(stub, 3);
    expect((await detail(stub, 1)).messages[1]).toMatchObject({
      state: "done",
      text: "partial done",
    });
    expect(await ask(stub, null, "q_4")).toMatchObject({ kind: "asked", chatId: 4 });
  });

  it("stops an answer and keeps what had arrived; a stop with nothing running changes nothing", async () => {
    const { stub, answerWith } = await sideWorld("sess_side_stop");
    const held = heldAnswer();
    answerWith(() => held.response());
    await ask(stub, null, "q_1");
    held.send("half an ");
    await waitFor(
      async () => (await detail(stub, 1)).messages[1]?.text === "half an ",
      "the text so far",
    );

    expect(await side(stub, { op: "stop", chatId: 1 })).toEqual({ kind: "ok" });
    const chat = await answered(stub, 1);

    expect(chat.messages[1]).toMatchObject({ state: "stopped", text: "half an " });
    expect(await ledger(stub)).toEqual([
      { model_id: "claude-sonnet-5", calls: 1, interrupted_calls: 1 },
    ]);
    expect(await side(stub, { op: "stop", chatId: 1 })).toEqual({ kind: "ok" });
    expect((await detail(stub, 1)).messages[1]?.state).toBe("stopped");
  });

  it("deletes a chat while it answers, and still counts the tokens spent", async () => {
    const { stub, world, answerWith } = await sideWorld("sess_side_delete");
    const client = await openClient(world);
    const held = heldAnswer();
    answerWith(() => held.response());
    await ask(stub, null, "q_1");
    held.send("some");
    await waitFor(
      async () => (await detail(stub, 1)).messages[1]?.text === "some",
      "the text so far",
    );

    expect(await side(stub, { op: "delete", chatId: 1 })).toEqual({ kind: "ok" });
    await waitFor(async () => (await ledger(stub)).length === 1, "the usage");

    expect(await side(stub, { op: "read", chatId: 1 })).toEqual({ kind: "not_found" });
    expect(await side(stub, { op: "list" })).toEqual({ kind: "list", chats: [] });
    expect(await sideRows(stub)).toEqual([]);
    expect(await ledger(stub)).toEqual([
      { model_id: "claude-sonnet-5", calls: 1, interrupted_calls: 1 },
    ]);
    await waitFor(
      () =>
        client.received.some((frame) => frame.type === "side.chat" && frame.change === "deleted"),
      "the deletion on the socket",
    );
    // A deleted chat's number is never given to another.
    expect(await ask(stub, null, "q_2")).toMatchObject({ kind: "asked", chatId: 2 });
  });

  it("marks an answer lost to a restart as interrupted when its chat is read", async () => {
    const { stub, answerWith } = await sideWorld("sess_side_interrupted");
    await ask(stub, null, "q_1");
    await answered(stub, 1);
    // An answer the object was writing when it restarted: its row says answering, and no job holds it.
    await sql(
      stub,
      `INSERT INTO side_message (chat_id, message_id, role, state, text, news, model_json, failure, created_at)
         VALUES (1, 'q_lost', 'user', 'done', 'Lost?', NULL, NULL, NULL, '2026-12-03T00:00:00.000Z'),
                (1, 'a_lost', 'assistant', 'answering', '', NULL, '{"provider":"anthropic","modelId":"claude-sonnet-5","effort":"low"}', NULL, '2026-12-03T00:00:00.000Z')`,
    );
    const held = heldAnswer();
    answerWith(() => held.response());
    await ask(stub, 1, "q_live", "Still there?");
    held.send("yes");
    await waitFor(
      async () => (await detail(stub, 1)).messages.at(-1)?.text === "yes",
      "the live answer",
    );

    const chat = await detail(stub, 1);
    expect(chat.messages.map((message) => [message.messageId, message.state])).toEqual([
      ["q_1", "done"],
      [expect.any(String), "done"],
      ["q_lost", "done"],
      ["a_lost", "interrupted"],
      ["q_live", "done"],
      [expect.any(String), "answering"],
    ]);
    expect((await sideRows(stub)).find((row) => row.message_id === "a_lost")?.state).toBe(
      "interrupted",
    );
    held.end();
    await answered(stub, 1, 6);
  });

  it("writes nothing more once the session is being deleted", async () => {
    const { stub, answerWith } = await sideWorld("sess_side_session_deleted");
    const held = heldAnswer();
    answerWith(() => held.response());
    await ask(stub, null, "q_1");
    held.send("before");
    await waitFor(
      async () => (await detail(stub, 1)).messages[1]?.text === "before",
      "the text so far",
    );

    await runInDurableObject(stub, (instance: SessionObject) =>
      instance.deleteSession({
        requestedByUserId: OWNER_USER_ID,
        modalCredential: MODAL_CREDENTIAL,
      }),
    );
    await settle();

    expect(
      await runInDurableObject(stub, (instance: SessionObject) => instance.sideAnswers.jobs.size),
    ).toBe(0);
    expect((await sideRows(stub)).map((row) => row.state)).toEqual(["done", "answering"]);
    expect(await ledger(stub)).toEqual([]);
    for (const op of [
      { op: "list" },
      { op: "read", chatId: 1 },
      { op: "stop", chatId: 1 },
      { op: "delete", chatId: 1 },
    ] as const) {
      expect(await side(stub, op)).toEqual({ kind: "not_found" });
    }
    expect(await ask(stub, 1, "q_2")).toEqual({ kind: "not_found" });
  });
});

describe("what a question is refused for", () => {
  it("refuses an archived session's questions, and keeps its chats readable", async () => {
    const { stub } = await sideWorld("sess_side_archived");
    await ask(stub, null, "q_1");
    await answered(stub, 1);
    await sql(stub, "UPDATE session SET state = 'archived'");

    expect(await ask(stub, 1, "q_2")).toEqual({ kind: "refused", reason: "archived" });
    expect(await ask(stub, null, "q_3")).toEqual({ kind: "refused", reason: "archived" });
    expect((await detail(stub, 1)).messages).toHaveLength(2);
    expect(await side(stub, { op: "delete", chatId: 1 })).toEqual({ kind: "ok" });
  });

  it("refuses with no run to take the model from", async () => {
    const { stub } = await sideWorld("sess_side_no_run");
    await sql(stub, "UPDATE session SET current_run_id = 'run_unknown'");
    expect(await ask(stub, null, "q_1")).toEqual({ kind: "refused", reason: "no_model" });
    await sql(stub, "UPDATE session SET current_run_id = NULL");
    expect(await ask(stub, null, "q_2")).toEqual({ kind: "refused", reason: "no_model" });
  });

  it("refuses a model the deployment does not allow", async () => {
    const side5 = await sideWorld("sess_side_allowlist");
    await setObjectEnv(side5.world, { ONCUE_MODEL_ALLOWLIST: "claude-opus-5-5" });
    try {
      expect(await ask(side5.stub, null, "q_1")).toEqual({
        kind: "refused",
        reason: "model_not_allowed",
      });
    } finally {
      await setObjectEnv(side5.world, { ONCUE_MODEL_ALLOWLIST: "" });
    }
  });

  it("refuses with no usable key: a placeholder, an inactive connection, or no keyring", async () => {
    const side6 = await sideWorld("sess_side_no_key");
    await env.DB.prepare(
      "UPDATE model_connection SET credential_reference = 'sealed-placeholder' WHERE connection_id = 'conn_1'",
    ).run();
    expect(await ask(side6.stub, null, "q_1")).toEqual({ kind: "refused", reason: "no_key" });
    await sealKey(side6.world.workspaceId);
    await seedModelConnection(side6.world.workspaceId, "invalid");
    expect(await ask(side6.stub, null, "q_2")).toEqual({ kind: "refused", reason: "no_key" });
    await sealKey(side6.world.workspaceId);
    await setObjectEnv(side6.world, { ONCUE_BROKER_KEYRING: "not-a-keyring" });
    try {
      expect(await ask(side6.stub, null, "q_3")).toEqual({ kind: "refused", reason: "no_key" });
    } finally {
      await setObjectEnv(side6.world, { ONCUE_BROKER_KEYRING: REAL_KEYRING_VALUE });
    }
    expect(await ask(side6.stub, null, "q_4")).toMatchObject({ kind: "asked" });
    expect(side6.requests).toHaveLength(1);
  });

  it("refuses an eleventh chat, and a question to a chat told all it may be", async () => {
    const { stub } = await sideWorld("sess_side_full");
    await ask(stub, null, "q_1");
    await answered(stub, 1);
    await sql(stub, "UPDATE side_chat SET stored_chars = ? WHERE id = 1", SIDE_LIMITS.chatChars);
    expect(await ask(stub, 1, "q_2")).toEqual({ kind: "refused", reason: "chat_full" });
    expect(await sideRows(stub)).toHaveLength(2);

    for (let index = 2; index <= SIDE_LIMITS.chatsPerSession; index += 1) {
      await sql(
        stub,
        "INSERT INTO side_chat (title, digest, context_through, stored_chars, created_at, updated_at) VALUES ('t', 'd', 0, 1, 'x', 'x')",
      );
    }
    expect(await ask(stub, null, "q_3")).toEqual({ kind: "refused", reason: "too_many_chats" });
  });

  it("refuses a question once the session has spent its limit, and takes one under it", async () => {
    const { stub } = await sideWorld("sess_side_spend");
    // $2 of Sonnet 5 input already in the ledger, against a $2 limit.
    await sql(
      stub,
      "INSERT INTO spend_limit (id, warn_cents, pause_cents, raised_cents, warned, paused_run_id) VALUES (1, 100, 200, 0, 1, NULL)",
    );
    await sql(
      stub,
      `INSERT INTO model_usage (provider, model_id, calls, interrupted_calls, long_context_calls,
         input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens,
         output_tokens, reasoning_tokens)
       VALUES ('anthropic', 'claude-sonnet-5', 1, 0, 0, 1000000, 0, 0, 0, 0, 0)`,
    );
    expect(await ask(stub, null, "q_over")).toEqual({ kind: "refused", reason: "spend_limit" });
    expect(await sideRows(stub)).toHaveLength(0);
    // Allowed more, the same question is taken.
    await sql(stub, "UPDATE spend_limit SET raised_cents = 100 WHERE id = 1");
    await runInDurableObject(stub, (_instance, state) => forgetSpendMemory(state.storage.sql));
    expect(await ask(stub, null, "q_under")).toMatchObject({ kind: "asked" });
  });

  it("finds no chat or session that is not there", async () => {
    const { stub } = await sideWorld("sess_side_missing");
    for (const op of [
      { op: "read", chatId: 9 },
      { op: "stop", chatId: 9 },
      { op: "delete", chatId: 9 },
    ] as const) {
      expect(await side(stub, op)).toEqual({ kind: "not_found" });
    }
    expect(await ask(stub, 9, "q_1")).toEqual({ kind: "not_found" });

    const empty = stubFor("sess_side_never_created");
    expect(await side(empty, { op: "list" })).toEqual({ kind: "not_found" });
    expect(await ask(empty, null, "q_1")).toEqual({ kind: "not_found" });
  });

  it("finds nothing on an object whose session was erased", async () => {
    const { stub } = await sideWorld("sess_side_erased");
    await runInDurableObject(stub, (instance: SessionObject) => {
      instance.erased = true;
    });
    expect(await side(stub, { op: "list" })).toEqual({ kind: "not_found" });
  });
});

describe("a question checked again after the key is opened", () => {
  async function racing(
    stub: Stub,
    op: SideChatOp,
    meanwhile: (instance: SessionObject, sqlStorage: SqlStorage) => void,
  ): Promise<SideChatResult> {
    return runInDurableObject(stub, async (instance: SessionObject, state) => {
      const pending = handleSideChat(instance, op);
      // Runs before the ask resumes from opening the key.
      meanwhile(instance, state.storage.sql);
      return pending;
    });
  }

  it("is refused for a session archived meanwhile", async () => {
    const { stub } = await sideWorld("sess_side_late_archive");
    expect(
      await racing(stub, { op: "ask", chatId: null, question: question("q_1", "Hi") }, (_i, s) =>
        s.exec("UPDATE session SET state = 'archived'"),
      ),
    ).toEqual({ kind: "refused", reason: "archived" });
  });

  it("finds nothing for a session being deleted meanwhile", async () => {
    const { stub } = await sideWorld("sess_side_late_delete");
    expect(
      await racing(stub, { op: "ask", chatId: null, question: question("q_1", "Hi") }, (_i, s) =>
        s.exec("UPDATE session SET state = 'deletion_pending'"),
      ),
    ).toEqual({ kind: "not_found" });
  });

  it("answers the same question once when it is sent twice at once", async () => {
    const { stub, requests } = await sideWorld("sess_side_late_repeat");
    // The other copy of the question is recorded while this one opens the key.
    expect(
      await racing(stub, { op: "ask", chatId: null, question: question("q_1", "Hi") }, (_i, s) => {
        s.exec(
          "INSERT INTO side_chat (id, title, digest, context_through, stored_chars, created_at, updated_at) VALUES (1, 'Hi', 'd', 0, 2, 'x', 'x')",
        );
        s.exec(
          `INSERT INTO side_message (chat_id, message_id, role, state, text, news, model_json, failure, created_at)
           VALUES (1, 'q_1', 'user', 'done', 'Hi', NULL, NULL, NULL, 'x'),
                  (1, 'side_other', 'assistant', 'done', 'Yes.', NULL, NULL, NULL, 'x')`,
        );
      }),
    ).toEqual({ kind: "asked", chatId: 1, questionId: "q_1", answerId: "side_other" });
    expect(requests).toHaveLength(0);
  });

  it("is refused when the limit was reached meanwhile", async () => {
    const { stub } = await sideWorld("sess_side_late_limit");
    expect(
      await racing(stub, { op: "ask", chatId: null, question: question("q_1", "Hi") }, (_i, s) => {
        for (let index = 0; index < SIDE_LIMITS.chatsPerSession; index += 1) {
          s.exec(
            "INSERT INTO side_chat (title, digest, context_through, stored_chars, created_at, updated_at) VALUES ('t', 'd', 0, 1, 'x', 'x')",
          );
        }
      }),
    ).toEqual({ kind: "refused", reason: "too_many_chats" });
  });
});

describe("what a chat is told", () => {
  it("states the repository and branch, and no sandbox when there is none", async () => {
    const { stub, requests } = await sideWorld("sess_side_facts", { repository: REPOSITORY });
    await sql(stub, "DELETE FROM sandbox_attachment");
    await ask(stub, null, "q_1");
    await answered(stub, 1);
    const first = (requests[0] as { messages: Array<{ content: Array<{ text: string }> }> })
      .messages[0]?.content[0]?.text;
    expect(first).toContain(`- Repository: ${REPOSITORY.fullName}`);
    expect(first).toContain("- Sandbox: none");
  });

  it("reads at most its bytes of stored events, and says the rest is not shown", async () => {
    const { stub, requests } = await sideWorld("sess_side_bytes");
    const big = (sequence: number) =>
      JSON.stringify({
        type: "tool.requested",
        runId: "run_1",
        payload: {
          toolCallId: `call_big_${sequence}`,
          title: "Big",
          category: "shell",
          input: "x".repeat(1_100_000),
          inputComplete: true,
        },
      });
    const insertBig = async (from: number) => {
      for (let sequence = from; sequence < from + 4; sequence += 1) {
        await sql(
          stub,
          `INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json)
             VALUES (?, ?, 'tool.requested', 'run_1', 1, NULL, 'x', 'x', ?)`,
          sequence,
          `evt_big_${sequence}`,
          big(sequence),
        );
      }
    };
    await insertBig(1_000_000);
    await ask(stub, null, "q_1");
    await answered(stub, 1);
    await insertBig(2_000_000);
    await ask(stub, 1, "q_2");
    await answered(stub, 1, 4);

    const texts = (
      requests as Array<{ messages: Array<{ content: Array<{ text: string }> }> }>
    ).map((request) => request.messages.at(-1)?.content[0]?.text ?? "");
    expect(texts[0]).toContain("(Earlier parts of the session are not shown.)");
    expect(texts[1]).toContain("(Some of what happened since is not shown.)");
  });

  it("knows when its rows reached the end of what it asked for", async () => {
    const { stub } = await sideWorld("sess_side_rows");
    const counts = await runInDurableObject(stub, (_instance, state) => {
      const sqlStorage = state.storage.sql;
      return {
        few: readDigestRows(sqlStorage, null, 2),
        all: readDigestRows(sqlStorage, null, 10_000),
        after: readDigestRows(sqlStorage, 1, 10_000),
      };
    });
    expect(counts.few.rows).toHaveLength(2);
    expect(counts.few.readAll).toBe(false);
    expect(counts.all.readAll).toBe(true);
    expect(counts.after.rows.every((row) => row.sequence > 1)).toBe(true);
    expect(counts.after.readAll).toBe(true);
  });
});

describe("side chat helpers", () => {
  it("sets the quote apart above the question", () => {
    expect(questionText(question("q", "Why?"))).toBe("Why?");
    expect(questionText(question("q", "Why?", "  \n "))).toBe("Why?");
    expect(questionText(question("q", "Why?", "a\nb"))).toBe("> a\n> b\n\nWhy?");
  });

  it("names a chat by its first question, cut", () => {
    expect(chatTitle("  What   is it doing?  ")).toBe("What is it doing?");
    const long = chatTitle("word ".repeat(40));
    expect(long).toHaveLength(SIDE_LIMITS.titleChars);
    expect(long.endsWith("…")).toBe(true);
  });

  it("stops every answer at once, with or without a batch of text waiting", () => {
    const answers = new SideAnswers();
    let flushed = false;
    const job = (chatId: number, waiting: boolean) => ({
      chatId,
      answerId: `side_${chatId}`,
      text: "",
      sent: 0,
      flushTimer: waiting
        ? setTimeout(() => {
            flushed = true;
          }, 0)
        : null,
      abort: new AbortController(),
    });
    const waiting = job(1, true);
    const idle = job(2, false);
    answers.jobs.set(1, waiting);
    answers.jobs.set(2, idle);
    answers.abortAll();
    expect(waiting.abort.signal.aborted && idle.abort.signal.aborted).toBe(true);
    expect(answers.jobs.size).toBe(0);
    expect(flushed).toBe(false);
  });

  it("takes the lowest effort the catalog documents", () => {
    expect(lowestEffort({ provider: "anthropic", modelId: "claude-sonnet-5" })).toBe("low");
    expect(lowestEffort({ provider: "anthropic", modelId: "claude-sonnet-4-5" })).toBeNull();
    expect(lowestEffort({ provider: "anthropic", modelId: "claude-unknown" })).toBeNull();
  });
});
