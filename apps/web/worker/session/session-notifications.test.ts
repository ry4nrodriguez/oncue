// Record 17 at the session object: a notification is decided where a state
// change commits, waits out the settle delay, is checked again before it is
// sent, goes once to each target, and carries a title, a state, and a link.
// Every send here goes to an intercepted fetch; nothing leaves the test.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Keyring } from "../broker/envelope";
import { saveSubscription, saveWebhook, writePreferences } from "../notifications/store";
import {
  type BrowserKeys,
  browserKeys,
  decryptPush,
  testKeyring,
  testVapid,
} from "../test/notification-fixtures";
import {
  eventsOfType,
  openClient,
  readyBridge,
  registerSessionWorlds,
  runRowOf,
  type SessionWorld,
  sessionOnRealDriver,
  settle,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import type { SessionHost } from "./object/host";
import {
  deliverableState,
  drainNotifications,
  NOTIFY_MAX_AGE_MS,
  NOTIFY_MAX_ATTEMPTS,
  NOTIFY_SETTLE_MS,
  settleDelayMs,
} from "./object/notifications";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const HOOK = "https://hooks.example.com/in";
const PUSH = "https://fcm.googleapis.com/fcm/send/notify";
const ORIGIN = "https://oncue.example.com";

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

let counter = 0;

/** Seeds a webhook and one browser for the workspace, and catches every send to them. */
async function withTargets(
  world: SessionWorld,
  answers: { hook?: number[]; push?: number[] } = {},
): Promise<{ sent: Sent[]; browser: BrowserKeys }> {
  const keyring: Keyring<"credential"> = await testKeyring();
  const vapid = await testVapid();
  const deps = {
    db: env.DB,
    keyring,
    now: () => WORLD_TIME,
    newId: () => {
      counter += 1;
      return `ntf_${counter}`;
    },
  };
  await saveWebhook(deps, {
    workspaceId: world.workspaceId,
    url: new URL(HOOK),
    appOrigin: ORIGIN,
  });
  const browser = await browserKeys();
  await saveSubscription(deps, {
    workspaceId: world.workspaceId,
    userId: "user_1",
    endpoint: PUSH,
    p256dh: browser.p256dh,
    auth: browser.auth,
    deviceLabel: "Chrome on macOS",
    appOrigin: ORIGIN,
    vapidKeyId: vapid.keyId,
  });
  const sent: Sent[] = [];
  const hookAnswers = [...(answers.hook ?? [200])];
  const pushAnswers = [...(answers.push ?? [201])];
  const next = (list: number[]) =>
    list.length > 1 ? (list.shift() as number) : (list[0] as number);
  const worldFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === HOOK || url === PUSH) {
      sent.push({ url, init: init ?? {} });
      return new Response(null, { status: next(url === HOOK ? hookAnswers : pushAnswers) });
    }
    return worldFetch(input as RequestInfo, init);
  }) as typeof fetch;
  return { sent, browser };
}

async function world(
  sessionId: string,
  settleSeconds: string,
): Promise<{ world: SessionWorld; bridge: TestBridge }> {
  const created = await sessionOnRealDriver(sessionId, {
    workspaceId: `ws_${sessionId}`,
    envOverrides: { ONCUE_NOTIFY_SETTLE_SECONDS: settleSeconds },
  });
  const bridge = await readyBridge(created, 1, { closeOnShutdown: true });
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(async () => (await runRowOf(created.stub, "run_1")).state === "running", "running");
  return { world: created, bridge };
}

function ask(bridge: TestBridge, ref: string) {
  return bridge.event("question.asked", {
    runId: "run_1",
    payload: {
      questionId: ref,
      toolCallId: "call_q",
      questions: [
        {
          id: "q1",
          header: "Database",
          text: "Which database should the service use?",
          options: [{ label: "Postgres", description: "Relational" }],
          multiple: false,
          allowOther: true,
        },
      ],
    },
  });
}

async function questionId(world: SessionWorld): Promise<string> {
  await waitFor(
    async () => (await eventsOfType(world.stub, "question.asked")).length === 1,
    "the question",
  );
  const stored = (await eventsOfType(world.stub, "question.asked"))[0];
  return ((stored as { payload: unknown }).payload as { questionId: string }).questionId;
}

interface QueuedRow {
  readonly kind: string;
  readonly attempts: number;
  readonly done_targets_json: string;
  readonly due_at_ms: number;
}

async function queued(world: SessionWorld): Promise<QueuedRow[]> {
  return runInDurableObject(
    world.stub,
    (_instance, state) =>
      state.storage.sql
        .exec<Record<string, string | number>>(
          "SELECT kind, attempts, done_targets_json, due_at_ms FROM notification_outbox",
        )
        .toArray() as unknown as QueuedRow[],
  );
}

/** Makes every queued row due now and runs the object's drain, as its alarm would. */
async function dueNow(world: SessionWorld, extra = ""): Promise<void> {
  await runInDurableObject(world.stub, async (instance, state) => {
    state.storage.sql.exec(`UPDATE notification_outbox SET due_at_ms = ? ${extra}`, Date.now() - 1);
    instance.notificationDueAtMs = undefined;
    await instance.drainOutboxNow();
  });
}

async function markOf(world: SessionWorld) {
  return runInDurableObject(world.stub, (_instance, state) =>
    state.storage.sql.exec("SELECT kind, run_id FROM notification_mark").toArray(),
  );
}

describe("a question", () => {
  it("sends one push and one signed webhook carrying only the title, the state, and the link", async () => {
    const { world: w, bridge } = await world("ses_ntf_question", "0");
    const { sent, browser } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await waitFor(() => sent.length === 2, "both deliveries");
    await settle();
    expect(sent).toHaveLength(2);

    const hook = sent.find((request) => request.url === HOOK) as Sent;
    const body = JSON.parse(String(hook.init.body)) as Record<string, unknown>;
    expect(body.session).toEqual({
      title: "Fix the failing test",
      state: "question",
      link: `${ORIGIN}/sessions/ses_ntf_question`,
    });
    expect(body.type).toBe("session.needs_you");
    expect(JSON.stringify(body)).not.toContain("Which database");

    const push = sent.find((request) => request.url === PUSH) as Sent;
    const decrypted = JSON.parse(
      await decryptPush(push.init.body as Uint8Array, browser),
    ) as Record<string, unknown>;
    expect(decrypted).toEqual({
      title: "Fix the failing test",
      state: "question",
      link: `${ORIGIN}/sessions/ses_ntf_question`,
    });
    expect(await queued(w)).toEqual([]);
    expect(await markOf(w)).toEqual([{ kind: "needs_you", run_id: "run_1" }]);
  });

  it("answered before the settle delay ends sends nothing", async () => {
    const { world: w, bridge } = await world("ses_ntf_answered", "60");
    const { sent } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    const id = await questionId(w);
    expect((await queued(w)).map((row) => row.kind)).toEqual(["needs_you"]);
    const due = (await queued(w))[0]?.due_at_ms as number;
    expect(due - Date.now()).toBeGreaterThan(55_000);
    const client = await openClient(w);
    await client.send({
      type: "question.resolve",
      commandId: "cmd_answer",
      runId: "run_1",
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: { action: "answer", questionId: id, answers: [["Postgres"]] },
    });
    await waitFor(async () => (await markOf(w))[0]?.kind === "none", "the mark to clear");
    await dueNow(w);
    expect(sent).toEqual([]);
    expect(await queued(w)).toEqual([]);
  });

  it("followed by a pause is one notification, and a second drain sends nothing more", async () => {
    const { world: w, bridge } = await world("ses_ntf_pause", "60");
    const { sent } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    bridge.send(bridge.event("run.paused", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(w.stub, "run_1")).state === "paused", "paused");
    await settle();
    expect(await queued(w)).toHaveLength(1);
    // Two drains at once: the first claims the row, so the second finds nothing due.
    await runInDurableObject(w.stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE notification_outbox SET due_at_ms = ?", Date.now() - 1);
      instance.notificationDueAtMs = undefined;
      await Promise.all([instance.drainOutboxNow(), instance.drainOutboxNow()]);
    });
    expect(sent.map((request) => request.url).sort()).toEqual([PUSH, HOOK].sort());
    const body = JSON.parse(String(sent.find((r) => r.url === HOOK)?.init.body)) as {
      session: { state: string };
    };
    // The bridge's pause ends its question, so the pause is now why it waits.
    expect(body.session.state).toBe("paused");
  });
});

describe("a run's end", () => {
  it("sends a finished notification only on the channels that asked for one", async () => {
    const { world: w, bridge } = await world("ses_ntf_finished", "0");
    const { sent } = await withTargets(w);
    await writePreferences(
      env.DB,
      w.workspaceId,
      { push: { needsYou: true, finished: false }, webhook: { needsYou: true, finished: true } },
      WORLD_TIME,
    );
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(() => sent.length === 1, "the webhook");
    await settle();
    expect(sent.map((request) => request.url)).toEqual([HOOK]);
    const body = JSON.parse(String(sent[0]?.init.body)) as {
      type: string;
      session: { state: string };
    };
    expect(body).toMatchObject({
      type: "session.finished",
      session: { state: "completed_with_warnings" },
    });
  });

  it("that failed needs the user", async () => {
    const { world: w, bridge } = await world("ses_ntf_failed", "0");
    const { sent } = await withTargets(w);
    bridge.send(bridge.event("run.failed", { runId: "run_1" }));
    await waitFor(() => sent.length === 2, "both deliveries");
    const body = JSON.parse(String(sent.find((r) => r.url === HOOK)?.init.body)) as {
      type: string;
      session: { state: string };
    };
    expect(body).toMatchObject({ type: "session.needs_you", session: { state: "failed" } });
  });
});

describe("delivery", () => {
  it("retries only the target that failed, then stops once it lands", async () => {
    const { world: w, bridge } = await world("ses_ntf_retry", "0");
    const { sent } = await withTargets(w, { hook: [503, 200] });
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await waitFor(() => sent.length === 2, "the first attempt");
    await settle();
    const [row] = await queued(w);
    expect(row?.attempts).toBe(1);
    expect(JSON.parse(row?.done_targets_json as string)).toEqual([expect.stringMatching(/^push:/)]);
    expect((row?.due_at_ms as number) - Date.now()).toBeGreaterThan(500);
    await dueNow(w);
    expect(sent.map((request) => request.url)).toEqual(expect.arrayContaining([PUSH, HOOK, HOOK]));
    expect(sent).toHaveLength(3);
    expect(await queued(w)).toEqual([]);
  });

  it("gives up after its attempts, and on a notification too old to be news", async () => {
    const { world: w, bridge } = await world("ses_ntf_giveup", "0");
    const { sent } = await withTargets(w, { hook: [503], push: [503] });
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await waitFor(async () => (await queued(w))[0]?.attempts === 1, "the first failure");
    for (let attempt = 2; attempt < NOTIFY_MAX_ATTEMPTS; attempt += 1) {
      await dueNow(w);
      expect((await queued(w))[0]?.attempts).toBe(attempt);
    }
    await dueNow(w);
    expect(await queued(w)).toEqual([]);
    expect(sent).toHaveLength(NOTIFY_MAX_ATTEMPTS * 2);

    // A new reason to need the user, queued and then aged past the limit.
    const client = await openClient(w);
    const id = await questionId(w);
    await client.send({
      type: "question.resolve",
      commandId: "cmd_answer",
      runId: "run_1",
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: { action: "answer", questionId: id, answers: [["Postgres"]] },
    });
    await waitFor(async () => (await markOf(w))[0]?.kind === "none", "the mark to clear");
    await runInDurableObject(w.stub, (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, {
        ONCUE_NOTIFY_SETTLE_SECONDS: "60",
      });
    });
    bridge.send(bridge.event("run.failed", { runId: "run_1" }));
    await waitFor(async () => (await queued(w)).length === 1, "a queued failure");
    const before = sent.length;
    await dueNow(w, `, created_at_ms = ${Date.now() - NOTIFY_MAX_AGE_MS - 1}`);
    expect(await queued(w)).toEqual([]);
    expect(sent).toHaveLength(before);
  });

  it("drops a notification for a session that is no longer active", async () => {
    const { world: w, bridge } = await world("ses_ntf_archived", "60");
    const { sent } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await runInDurableObject(w.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE session SET state = 'archived'");
    });
    await dueNow(w);
    expect(sent).toEqual([]);
    expect(await queued(w)).toEqual([]);
  });

  it("sends nothing, and drops the row, on a deployment with no keyring", async () => {
    const { world: w, bridge } = await world("ses_ntf_nokeyring", "60");
    const { sent } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await runInDurableObject(w.stub, (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, { ONCUE_BROKER_KEYRING: "" });
    });
    await dueNow(w);
    expect(sent).toEqual([]);
    expect(await queued(w)).toEqual([]);
  });

  it("sends nothing from an object whose session was erased", async () => {
    const { world: w, bridge } = await world("ses_ntf_erased", "60");
    const { sent } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await runInDurableObject(w.stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE notification_outbox SET due_at_ms = ?", Date.now() - 1);
      instance.notificationDueAtMs = undefined;
      instance.erased = true;
      await drainNotifications(instance as unknown as SessionHost);
      instance.erased = false;
    });
    expect(sent).toEqual([]);
    expect(await queued(w)).toHaveLength(1);
  });

  it("records an older session's first class without notifying", async () => {
    const { world: w, bridge } = await world("ses_ntf_older", "0");
    const { sent } = await withTargets(w);
    await runInDurableObject(w.stub, (instance, state) => {
      state.storage.sql.exec("DELETE FROM notification_mark");
      instance.notificationMark = undefined;
    });
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await waitFor(async () => (await markOf(w)).length === 1, "the mark");
    await settle();
    expect(await markOf(w)).toEqual([{ kind: "needs_you", run_id: "run_1" }]);
    expect(await queued(w)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("queues nothing while turned off, and still keeps the mark", async () => {
    const { world: w, bridge } = await world("ses_ntf_off", "off");
    const { sent } = await withTargets(w);
    bridge.send(ask(bridge, "ref_1"));
    await questionId(w);
    await settle();
    expect(await markOf(w)).toEqual([{ kind: "needs_you", run_id: "run_1" }]);
    expect(await queued(w)).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("settleDelayMs", () => {
  it("is fifteen seconds unless a local stack says otherwise", () => {
    expect(NOTIFY_SETTLE_MS).toBe(15_000);
    expect(settleDelayMs({ ONCUE_ENV: "hosted", ONCUE_NOTIFY_SETTLE_SECONDS: "off" })).toBe(
      NOTIFY_SETTLE_MS,
    );
    expect(settleDelayMs({ ONCUE_ENV: "local" })).toBe(NOTIFY_SETTLE_MS);
    expect(settleDelayMs({ ONCUE_ENV: "local", ONCUE_NOTIFY_SETTLE_SECONDS: "" })).toBe(
      NOTIFY_SETTLE_MS,
    );
    expect(settleDelayMs({ ONCUE_ENV: "local", ONCUE_NOTIFY_SETTLE_SECONDS: "2" })).toBe(2000);
    expect(settleDelayMs({ ONCUE_ENV: "local", ONCUE_NOTIFY_SETTLE_SECONDS: "0" })).toBe(0);
    expect(settleDelayMs({ ONCUE_ENV: "local", ONCUE_NOTIFY_SETTLE_SECONDS: "off" })).toBeNull();
    expect(settleDelayMs({ ONCUE_ENV: "local", ONCUE_NOTIFY_SETTLE_SECONDS: "-1" })).toBe(
      NOTIFY_SETTLE_MS,
    );
    expect(settleDelayMs({ ONCUE_ENV: "local", ONCUE_NOTIFY_SETTLE_SECONDS: "soon" })).toBe(
      NOTIFY_SETTLE_MS,
    );
  });
});

describe("deliverableState", () => {
  const needsRow = { kind: "needs_you" as const, run_id: "run_1" };
  const finishedRow = { kind: "finished" as const, run_id: "run_1" };

  it("names the card or the run's state for a session that still needs the user", () => {
    expect(
      deliverableState(needsRow, { kind: "needs_you", reason: "waiting", runId: "run_1" }, true),
    ).toBe("question");
    expect(
      deliverableState(needsRow, { kind: "needs_you", reason: "waiting", runId: "run_1" }, false),
    ).toBe("approval");
    expect(
      deliverableState(needsRow, { kind: "needs_you", reason: "blocked", runId: "run_1" }, false),
    ).toBe("blocked");
    expect(deliverableState(needsRow, { kind: "none" }, false)).toBeNull();
  });

  it("sends a finished notification only for the run that finished", () => {
    expect(
      deliverableState(finishedRow, { kind: "finished", state: "verified", runId: "run_1" }, false),
    ).toBe("verified");
    expect(
      deliverableState(finishedRow, { kind: "finished", state: "verified", runId: "run_2" }, false),
    ).toBeNull();
    expect(deliverableState(finishedRow, { kind: "none" }, false)).toBeNull();
  });
});
