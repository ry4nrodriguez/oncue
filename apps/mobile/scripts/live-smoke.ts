/**
 * A development-only smoke run of the phone's actions against a local stack
 * (`pnpm dev` on the same `ONCUE_PORT_SLOT`), with its doubles: no account,
 * no spend. It signs in with the stand-in bearer token and drives the app's
 * own request layer and command ledger, over a socket opened the way the
 * phone opens it (bearer on the handshake), through a whole session: start,
 * a permission ask, a secret-file ask, a question, a follow-up, a command
 * whose socket drops before its answer, push, a draft pull request on the
 * GitHub double, stopping the sandbox, and archiving. It reads each result
 * back and prints outcomes only, never the token or a secret.
 *
 * Never bundled into the app: nothing under `src/` imports it.
 *
 *   ONCUE_PORT_SLOT=14 apps/web/node_modules/.bin/tsx apps/mobile/scripts/live-smoke.ts
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  type ConnectionState,
  commitEvents,
  emptyStore,
  liveEvent,
  type OutgoingCommand,
  parseFrame,
  resumeFrom,
  type SessionStore,
  socketUrl,
} from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import { slotPorts } from "../../../scripts/dev-ports.mjs";
import { type ActionState, createCommandLedger } from "../src/actions/command-ledger";
import { createIds } from "../src/actions/ids";
import { startChoices } from "../src/actions/new-session";
import {
  checksBeforePublishAction,
  messageAction,
  openPermission,
  openPullRequestAction,
  openQuestion,
  permissionAction,
  pushAction,
  questionAnswerAction,
  type SessionAction,
} from "../src/actions/session-commands";
import { requestOutcome } from "../src/actions/use-request";
import { createApi, type HttpFetch } from "../src/api/request";
import { listSessions, readMe } from "../src/api/routes";
import { archiveSession, createSession, stopSandbox } from "../src/api/sessions";
import type { Auth } from "../src/auth/auth";

const ports = slotPorts(process.env);
const ORIGIN = `http://localhost:${ports.app}`;
const PROVIDER = `http://127.0.0.1:${ports.provider}`;
const STEP_MS = 180_000;

let failures = 0;
function report(step: string, ok: boolean, detail = ""): void {
  if (!ok) {
    failures += 1;
  }
  console.log(`${ok ? "ok  " : "FAIL"} ${step}${detail === "" ? "" : `: ${detail}`}`);
}

/** The stand-in's token, held in memory for this run and never printed. */
async function standInAuth(): Promise<Auth> {
  let token: string | null = null;
  async function fetchToken(): Promise<boolean> {
    const response = await fetch(`${ORIGIN}/dev/bearer-token`, { credentials: "omit" });
    const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
    token = typeof body?.token === "string" ? body.token : null;
    return token !== null;
  }
  await fetchToken();
  return {
    available: true,
    state: () => (token === null ? "signed_out" : "signed_in"),
    subscribe: () => () => undefined,
    restore: async () => undefined,
    signIn: fetchToken,
    token: async () => token,
    refresh: fetchToken,
    signOut: async () => {
      token = null;
    },
  };
}

/** Node's `fetch`, with a file body read from its `file:` URI as React Native's would be. */
const nodeFetch: HttpFetch = async (url, init) => {
  const body =
    init.body === undefined || typeof init.body === "string"
      ? init.body
      : await readFile(fileURLToPath(init.body.uri));
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    credentials: "omit",
    ...(body === undefined ? {} : { body }),
  });
  return response;
};

/**
 * The session socket as the phone holds it: the bearer on the handshake,
 * `after=` the last event held, replayed events folded into the view, and the
 * ledger told of every change. A drop is reconnected only when the run asks.
 */
function sessionSocket(sessionId: string, auth: Auth, ledger: ReturnType<typeof makeLedger>) {
  let store: SessionStore = emptyStore();
  let connection: ConnectionState = "connecting";
  let socket: WebSocket | null = null;
  const waiters = new Set<() => void>();
  function changed() {
    ledger.ledger.observe(store.view.commands, connection);
    for (const waiter of [...waiters]) {
      waiter();
    }
  }
  async function open(): Promise<void> {
    const token = await auth.token();
    const next = new WebSocket(socketUrl(sessionId, resumeFrom(store), ORIGIN), {
      headers: { Authorization: `Bearer ${token ?? ""}` },
    } as unknown as string[]);
    socket = next;
    connection = resumeFrom(store) === 0 ? "connecting" : "reconnecting";
    next.onmessage = (event) => {
      if (socket !== next || typeof event.data !== "string") {
        return;
      }
      const frame = parseFrame(event.data);
      if (frame.kind === "replay") {
        store = commitEvents(store, frame.events);
      } else if (frame.kind === "caught_up") {
        connection = "caught_up";
      } else if (frame.kind === "committed") {
        store = commitEvents(store, [frame.event]);
        connection = "live";
      } else if (frame.kind === "live") {
        store = liveEvent(store, frame.event);
      }
      changed();
    };
    next.onclose = () => {
      if (socket === next) {
        socket = null;
        connection = "reconnecting";
        changed();
      }
    };
    await new Promise<void>((resolve, reject) => {
      next.onopen = () => resolve();
      next.onerror = () => reject(new Error("the socket did not open"));
    });
  }
  return {
    open,
    /** Drops the socket at once, as a phone losing its network does. */
    drop() {
      const old = socket;
      socket = null;
      connection = "reconnecting";
      old?.close();
      changed();
    },
    close() {
      const old = socket;
      socket = null;
      old?.close();
    },
    send(command: OutgoingCommand): "sent" | "not_sent" {
      if (socket === null || socket.readyState !== WebSocket.OPEN) {
        return "not_sent";
      }
      socket.send(
        JSON.stringify({
          type: "command",
          command: {
            commandId: command.commandId,
            sessionId,
            runId: command.runId,
            issuedAt: new Date().toISOString(),
            expected: command.expected,
            type: command.type,
            payload: command.payload,
          },
        }),
      );
      return "sent";
    },
    view: (): SessionView => store.view,
    /** Resolves once `test` holds for the view, or rejects after `ms`. */
    until<T>(
      what: string,
      test: (view: SessionView, connection: ConnectionState) => T | null | false,
      ms = STEP_MS,
    ): Promise<T> {
      return new Promise((resolve, reject) => {
        const check = () => {
          const value = test(store.view, connection);
          if (value !== null && value !== false) {
            waiters.delete(check);
            clearTimeout(timer);
            resolve(value);
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`timed out waiting for ${what}`));
        }, ms);
        waiters.add(check);
        check();
      });
    },
  };
}

function makeLedger(send: { current: (command: OutgoingCommand) => "sent" | "not_sent" }) {
  const ids = createIds(globalThis.crypto);
  const ledger = createCommandLedger({
    send: (command) => send.current(command),
    timers: {
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
    newId: ids,
  });
  return { ledger };
}

async function setMode(mode: string): Promise<void> {
  const response = await fetch(`${PROVIDER}/__mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) {
    throw new Error(`the provider double refused mode ${mode}`);
  }
}

function settled(state: ActionState): boolean {
  return state.kind === "sent" || state.kind === "failed" || state.kind === "not_sent";
}

async function main(): Promise<void> {
  const auth = await standInAuth();
  report("stand-in sign-in", auth.state() === "signed_in");
  const api = createApi({ origin: ORIGIN, fetch: nodeFetch, auth });

  const me = await readMe(api);
  const choices = me.kind === "allowed" ? startChoices(me.setup) : null;
  report("GET /api/me", choices !== null, me.kind);
  if (choices === null) {
    return;
  }
  const repository = choices.repositories[0];
  const model = choices.models.at(-1);
  report(
    "start choices",
    repository !== undefined && model !== undefined,
    `${choices.repositories.length} repositories, ${choices.models.length} models, harnesses ${choices.harnesses.map((h) => `${h.id}=${h.state}`).join(" ")}`,
  );

  // The first run edits a file, so the branch has something to push. The
  // double edits only in a conversation with no tool result yet, so it goes first.
  await setMode("edit_file");
  const ids = createIds(globalThis.crypto);
  const startId = ids();
  const created = await createSession(api, {
    commandId: startId,
    text: "Phone smoke: edit a file",
    ...(repository === undefined ? {} : { repositoryConnectionId: repository.id }),
    ...(model === undefined
      ? {}
      : { modelConnectionId: model.connectionId, modelId: model.modelId }),
  });
  report(
    "POST /api/sessions",
    created.kind === "created",
    requestOutcome(created).problem ?? created.kind,
  );
  if (created.kind !== "created") {
    return;
  }
  const sessionId = created.sessionId;

  const sender = { current: (_command: OutgoingCommand): "sent" | "not_sent" => "not_sent" };
  const { ledger } = makeLedger(sender);
  const socket = sessionSocket(sessionId, auth, { ledger });
  sender.current = socket.send;
  await socket.open();
  report("socket opened with the bearer", true);

  /** Sends an action and waits for its answer, as a screen's button does. */
  async function act(name: string, action: SessionAction): Promise<ActionState> {
    const first = ledger.issue(action.key, action.build);
    if (first.kind === "idle") {
      report(name, false, "the view said the command cannot apply");
      return first;
    }
    const state = await socket.until(name, () => {
      const now = ledger.state(action.key);
      return settled(now) ? now : null;
    });
    report(
      name,
      state.kind === "sent",
      state.kind === "failed" ? `${state.reason}: ${state.detail}` : state.kind,
    );
    return state;
  }

  await socket.until("the editing run to end", (view) => view.run?.outcome != null);
  const edited = socket.view().git;
  report(
    "the first run changed files",
    edited.dirty || edited.ahead > 0 || edited.changedFiles.size > 0 || edited.additions > 0,
  );
  await setMode("ok");

  // A follow-up becomes the next run on the same model; starting a subagent asks.
  const firstRun = socket.view().run?.runId;
  await act(
    "follow-up message (subagent-start ask)",
    messageAction({
      run: socket.view().run,
      text: "Phone smoke: [double: start subagent]",
      sandboxLive: true,
    }),
  );
  const permission = await socket.until("the subagent-start ask", (view) => openPermission(view));
  const run = socket.view().run;
  if (run === null || run.runId === firstRun) {
    throw new Error("no new run");
  }
  await act("allow once (subagent start)", permissionAction(run, permission, "approved", "once"));
  await socket.until("the subagent-start run to end", (view) => view.run?.outcome != null);

  // The secret file asks next.
  await act(
    "follow-up message (secret file ask)",
    messageAction({
      run: socket.view().run,
      text: "Phone smoke: [double: read env]",
      sandboxLive: true,
    }),
  );
  const secret = await socket.until("the secret-file ask", (view) => {
    const open = openPermission(view);
    return open?.category === "secret_file" ? open : null;
  });
  const secretRun = socket.view().run as NonNullable<SessionView["run"]>;
  const wider = permissionAction(secretRun, secret, "approved", "session").build("never-sent");
  report("a secret file cannot be allowed for the session", wider === null);
  await act("deny the secret file", permissionAction(secretRun, secret, "rejected"));
  await socket.until(
    "the second run to end",
    (view) => view.run?.outcome != null && view.run.runId !== run.runId,
  );

  // A question: the double asks through the harness's own question tool.
  await setMode("ask_question");
  await act(
    "follow-up message (question)",
    messageAction({ run: socket.view().run, text: "Phone smoke: [ask:single]", sandboxLive: true }),
  );
  const question = await socket.until("the question", (view) => openQuestion(view));
  await act(
    "answer the question",
    questionAnswerAction(socket.view(), question, [{ chosen: ["Postgres"] }]),
  );
  const answered = await socket.until("the answer recorded", (view) =>
    view.questions.get(question.questionId)?.state === "answered"
      ? view.questions.get(question.questionId)
      : null,
  );
  report(
    "question answered as sent",
    JSON.stringify(answered?.answers) === JSON.stringify([["Postgres"]]),
  );
  await socket.until("the question's run to end", (view) => view.run?.outcome != null);

  await setMode("ok");

  // With no socket a command is not sent, a new socket writes nothing, and the
  // person's retry writes it once under the same id.
  const setting = checksBeforePublishAction(true);
  const tries: string[] = [];
  const liveSend = socket.send;
  sender.current = (command) => {
    const result = liveSend(command);
    if (result === "sent") {
      tries.push(command.commandId);
    }
    return result;
  };
  socket.drop();
  const unsent = ledger.issue(setting.key, setting.build);
  await socket.open();
  await socket.until(
    "the socket to catch up",
    (_view, state) => state === "caught_up" || state === "live",
  );
  report(
    "command with no socket: not sent, and nothing written on reconnect",
    unsent.kind === "not_sent" &&
      ledger.state(setting.key).kind === "not_sent" &&
      tries.length === 0,
    unsent.kind === "not_sent" ? unsent.why : unsent.kind,
  );
  const retried = ledger.retry(setting.key);
  const afterRetry = await socket.until("the retried command's answer", () => {
    const now = ledger.state(setting.key);
    return settled(now) ? now : null;
  });
  report(
    "retry tap: written once under the same id, and accepted",
    afterRetry.kind === "sent" &&
      tries.length === 1 &&
      unsent.kind === "not_sent" &&
      tries[0] === unsent.commandId &&
      retried.kind === "sending",
    afterRetry.kind,
  );
  sender.current = liveSend;

  // The send-once rule, live: the socket drops right after the write, and the
  // next socket's replay settles the command; nothing is written twice.
  const pushKey = pushAction();
  const writes: string[] = [];
  const realSend = socket.send;
  sender.current = (command) => {
    writes.push(command.commandId);
    return realSend(command);
  };
  ledger.issue(pushKey.key, pushKey.build);
  // Dropped just after the write, before any answer can come back.
  await Promise.resolve();
  socket.drop();
  const waiting = ledger.state(pushKey.key);
  report(
    "push: socket dropped before its answer",
    waiting.kind === "sending" && waiting.awaiting === "reconnect",
    waiting.kind === "sending" ? `awaiting ${waiting.awaiting}` : waiting.kind,
  );
  await socket.open();
  const pushed = await socket.until("the push to settle from the replay", () => {
    const now = ledger.state(pushKey.key);
    return settled(now) ? now : null;
  });
  report(
    "push settled from the replay, written once",
    pushed.kind === "sent" && writes.length === 1,
    `${pushed.kind}, ${writes.length} write(s)`,
  );
  const landed = await socket.until("the push to land", (view) => {
    const done = [...view.git.pushes.values()].find((push) => push.state !== "requested");
    return done ?? null;
  });
  report("branch pushed (read back)", landed.state === "completed", landed.state);

  await act("open the draft pull request", openPullRequestAction());
  const pr = await socket.until("the pull request", (view) => view.git.pullRequest);
  report("draft pull request on the GitHub double (read back)", true, `#${pr.number}, ${pr.state}`);

  const stopped = await stopSandbox(api, sessionId);
  report("stop sandbox", stopped.kind === "stopped" || stopped.kind === "stopping", stopped.kind);
  await socket.until("the sandbox to stop", (view) => view.sandbox.state === "stopped");
  report("sandbox stopped (read back)", true);

  let archived = await archiveSession(api, sessionId, false);
  if (archived.kind === "run_open") {
    report("archive refused with a run open", true, requestOutcome(archived).problem ?? "");
    archived = await archiveSession(api, sessionId, true);
  }
  report("archive", archived.kind === "changed" && archived.state === "archived", archived.kind);
  const listed = await listSessions(api);
  const row =
    listed.kind === "listed" ? listed.sessions.find((s) => s.sessionId === sessionId) : undefined;
  report(
    "archived in the session list (read back)",
    row?.state === "archived",
    row?.state ?? listed.kind,
  );
  socket.close();
}

main().then(
  () => {
    console.log(failures === 0 ? "smoke passed" : `smoke failed: ${failures} step(s)`);
    process.exit(failures === 0 ? 0 : 1);
  },
  (error: unknown) => {
    // Only the message: no request, header, or body is in it.
    console.log(`FAIL ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  },
);
