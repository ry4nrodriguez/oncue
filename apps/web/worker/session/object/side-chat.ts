// Side chats (record 13, "Side chat"): questions about the session, answered
// by the session's own model at its lowest effort with the workspace's key,
// beside the agent and never by it. The object makes the call, not the
// Worker, because it can hold an outgoing request for minutes after the
// phone that asked has locked, it has every device's socket, and it stores
// the answer.
//
// Nothing here writes an event or a command: the chat lives in its own two
// tables and reaches clients as `side.*` frames, which older clients ignore.
// Every read is bounded (record 01, "Read cost"), and no bridge or client
// frame reads these tables.

import {
  buildSideFrame,
  SIDE_LIMITS,
  SIDE_MESSAGES_PER_CHAT,
  type SideChatDetail,
  type SideChatSummary,
  type SideFailure,
  type SideFrame,
  type SideMessageState,
  type SideMessageView,
  type SideQuestion,
  type SideRefusal,
} from "@oncue/protocol";
import { modelAllowed } from "../../broker/model-guard";
import { resolveProviderOrigin } from "../../broker/providers/adapter";
import { findModel } from "../../broker/providers/catalog";
import {
  openSideKey,
  type SideAnswerResult,
  type SideKey,
  streamSideAnswer,
} from "../../broker/side-answer";
import { cachedCredentialKeyring } from "../../routes/credential-keyring";
import {
  chatTurns,
  composeDigest,
  composeNews,
  type DigestRow,
  type SessionFacts,
  SIDE_INSTRUCTIONS,
  type StoredTurn,
} from "../side-digest";
import { limitCents } from "../spend";
import type { SessionHost } from "./host";
import { readSpendFact } from "./spend-gate";
import { findRunModel, readRuntimeId } from "./store-session";
import type { RunModel, SessionRow } from "./types";
import { recordUsage } from "./usage";

/** How often streamed text is gathered into one frame to every device. */
export const SIDE_FLUSH_MS = 100;
/** The most stored event bytes one digest or news reads, whatever the row count. */
export const SIDE_READ_BYTES = 4 * 1024 * 1024;

/** An answer being written, in memory only: a restart loses it and the next read marks it interrupted. */
interface SideJob {
  readonly chatId: number;
  readonly answerId: string;
  text: string;
  /** How much of `text` every device has been sent. */
  sent: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  readonly abort: AbortController;
}

/** The answers this object is writing now, by chat: one per chat, three per session. */
export class SideAnswers {
  readonly jobs = new Map<number, SideJob>();

  /** Stops every answer, as the session is deleted; what each had is not written. */
  abortAll(): void {
    for (const job of this.jobs.values()) {
      job.abort.abort();
      if (job.flushTimer !== null) {
        clearTimeout(job.flushTimer);
      }
    }
    this.jobs.clear();
  }
}

export type SideChatOp =
  | { readonly op: "list" }
  | { readonly op: "read"; readonly chatId: number }
  | { readonly op: "ask"; readonly chatId: number | null; readonly question: SideQuestion }
  | { readonly op: "stop"; readonly chatId: number }
  | { readonly op: "delete"; readonly chatId: number };

export type SideChatResult =
  | { readonly kind: "list"; readonly chats: readonly SideChatSummary[] }
  | { readonly kind: "chat"; readonly detail: SideChatDetail }
  | {
      readonly kind: "asked";
      readonly chatId: number;
      readonly questionId: string;
      readonly answerId: string;
    }
  | { readonly kind: "refused"; readonly reason: SideRefusal }
  | { readonly kind: "ok" }
  /** No session here, one being deleted, or no such chat. */
  | { readonly kind: "not_found" };

const NOT_FOUND: SideChatResult = { kind: "not_found" };

export async function handleSideChat(host: SessionHost, op: SideChatOp): Promise<SideChatResult> {
  switch (op.op) {
    case "list":
      return listSideChats(host);
    case "read":
      return readSideChat(host, op.chatId);
    case "ask":
      return askSideChat(host, op.chatId, op.question);
    case "stop":
      return stopSideChat(host, op.chatId);
    case "delete":
      return deleteSideChat(host, op.chatId);
  }
}

/** The session, unless there is none here or it is being deleted. */
function liveSession(host: SessionHost): SessionRow | null {
  if (host.erased) {
    return null;
  }
  const session = host.readSession();
  return session === null || session.state === "deletion_pending" ? null : session;
}

type ChatRow = {
  readonly id: number;
  readonly title: string;
  readonly digest: string;
  readonly context_through: number;
  readonly stored_chars: number;
  readonly created_at: string;
  readonly updated_at: string;
};

function readChat(sql: SqlStorage, chatId: number): ChatRow | null {
  return (
    sql
      .exec<ChatRow>(
        "SELECT id, title, digest, context_through, stored_chars, created_at, updated_at FROM side_chat WHERE id = ?",
        chatId,
      )
      .toArray()[0] ?? null
  );
}

function summaryOf(
  host: SessionHost,
  row: Omit<ChatRow, "digest" | "context_through" | "stored_chars">,
): SideChatSummary {
  return {
    chatId: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    answering: host.sideAnswers.jobs.has(row.id),
  } as SideChatSummary;
}

export function listSideChats(host: SessionHost): SideChatResult {
  if (liveSession(host) === null) {
    return NOT_FOUND;
  }
  const rows = host.objectCtx.storage.sql
    .exec<Omit<ChatRow, "digest" | "context_through" | "stored_chars">>(
      "SELECT id, title, created_at, updated_at FROM side_chat ORDER BY id ASC LIMIT ?",
      SIDE_LIMITS.chatsPerSession,
    )
    .toArray();
  return { kind: "list", chats: rows.map((row) => summaryOf(host, row)) };
}

type MessageRow = {
  readonly message_id: string;
  readonly role: "user" | "assistant";
  readonly state: SideMessageState;
  readonly text: string;
  readonly news: string | null;
  readonly model_json: string | null;
  readonly failure: string | null;
  readonly created_at: string;
};

/** What an answer row records of its model and its cost. */
interface AnswerModel {
  readonly provider: string;
  readonly modelId: string;
  readonly effort: string | null;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

function viewOf(row: MessageRow, liveText: string | null): SideMessageView {
  const base = {
    messageId: row.message_id,
    role: row.role,
    state: row.state,
    text: liveText ?? row.text,
    createdAt: row.created_at,
  };
  if (row.model_json === null) {
    return base as SideMessageView;
  }
  // Written only by this module, so it always reads back.
  const model = JSON.parse(row.model_json) as AnswerModel;
  return {
    ...base,
    model: { provider: model.provider, modelId: model.modelId, effort: model.effort },
    ...(model.usage === undefined ? {} : { usage: model.usage }),
    ...(row.failure === null ? {} : { failure: row.failure as SideFailure }),
  } as SideMessageView;
}

function readMessages(sql: SqlStorage, chatId: number): MessageRow[] {
  return sql
    .exec<MessageRow>(
      `SELECT message_id, role, state, text, news, model_json, failure, created_at
         FROM side_message WHERE chat_id = ? ORDER BY position ASC LIMIT ?`,
      chatId,
      SIDE_MESSAGES_PER_CHAT,
    )
    .toArray();
}

/**
 * One chat with every message. An answer still being written here carries
 * the text so far; one marked answering with no writer here was lost to a
 * restart, and is marked interrupted now, so no alarm is needed for it.
 */
export function readSideChat(host: SessionHost, chatId: number): SideChatResult {
  if (liveSession(host) === null) {
    return NOT_FOUND;
  }
  const sql = host.objectCtx.storage.sql;
  const chat = readChat(sql, chatId);
  if (chat === null) {
    return NOT_FOUND;
  }
  const job = host.sideAnswers.jobs.get(chatId);
  const messages: SideMessageView[] = [];
  for (const row of readMessages(sql, chatId)) {
    if (row.state !== "answering") {
      messages.push(viewOf(row, null));
    } else if (job !== undefined && job.answerId === row.message_id) {
      messages.push(viewOf(row, job.text));
    } else {
      sql.exec(
        "UPDATE side_message SET state = 'interrupted' WHERE message_id = ? AND state = 'answering'",
        row.message_id,
      );
      messages.push(viewOf({ ...row, state: "interrupted" }, null));
    }
  }
  return { kind: "chat", detail: { chat: summaryOf(host, chat), messages } as SideChatDetail };
}

/**
 * The exchange an id already names, so a retried POST asks once. A question
 * and its answer are written together and deleted together, one position
 * apart, so either id finds both.
 */
function findAsked(
  sql: SqlStorage,
  messageId: string,
): { chatId: number; questionId: string; answerId: string } | null {
  const found = sql
    .exec<{ position: number; chat_id: number; role: string }>(
      "SELECT position, chat_id, role FROM side_message WHERE message_id = ?",
      messageId,
    )
    .toArray()[0];
  if (found === undefined) {
    return null;
  }
  const first = found.role === "user" ? found.position : found.position - 1;
  const [question, answer] = sql
    .exec<{ message_id: string }>(
      "SELECT message_id FROM side_message WHERE position IN (?, ?) ORDER BY position ASC",
      first,
      first + 1,
    )
    .toArray() as [{ message_id: string }, { message_id: string }];
  return { chatId: found.chat_id, questionId: question.message_id, answerId: answer.message_id };
}

/** Whether another question may be asked here now; null when it may. */
function admit(host: SessionHost, sql: SqlStorage, chatId: number | null): SideChatResult | null {
  const jobs = host.sideAnswers.jobs;
  if (chatId === null) {
    const { count } = sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM side_chat")
      .toArray()[0] as { count: number };
    if (count >= SIDE_LIMITS.chatsPerSession) {
      return { kind: "refused", reason: "too_many_chats" };
    }
  } else {
    if (readChat(sql, chatId) === null) {
      return NOT_FOUND;
    }
    if (jobs.has(chatId)) {
      return { kind: "refused", reason: "busy" };
    }
  }
  if (jobs.size >= SIDE_LIMITS.answersPerSession) {
    return { kind: "refused", reason: "busy" };
  }
  // A side answer is paid from the same key and lands in the same ledger, so
  // a session at its limit takes no more questions until the person allows more.
  const spend = readSpendFact(sql);
  if (spend.spentCents >= limitCents(spend.state)) {
    return { kind: "refused", reason: "spend_limit" };
  }
  return null;
}

/** The lowest effort the catalog documents for the model, or null when it has none or is unknown. */
export function lowestEffort(model: Pick<RunModel, "provider" | "modelId">): string | null {
  return findModel(model.provider, model.modelId)?.effort?.[0] ?? null;
}

/** The facts above the record. A run's row is written with its `run.queued`, so the run named is there. */
function readFacts(
  sql: SqlStorage,
  session: SessionRow,
  runId: string,
  model: RunModel,
): SessionFacts {
  const run = sql
    .exec<{ state: string; outcome: string | null }>(
      "SELECT state, outcome FROM run WHERE id = ?",
      runId,
    )
    .toArray()[0] as { state: string; outcome: string | null };
  const repository = sql
    .exec<{ full_name: string; task_branch: string | null }>(
      "SELECT full_name, task_branch FROM session_repository LIMIT 1",
    )
    .toArray()[0];
  const sandbox = sql
    .exec<{ state: string | null }>(
      "SELECT state FROM sandbox_attachment WHERE generation = ?",
      session.sandboxGeneration,
    )
    .toArray()[0];
  return {
    title: session.title,
    sessionState: session.state,
    run: { runId, state: run.state, outcome: run.outcome },
    harness: readRuntimeId(sql),
    model: { provider: model.provider, modelId: model.modelId, effort: model.effort },
    repository: repository === undefined ? null : repository.full_name,
    branch: repository === undefined ? null : repository.task_branch,
    sandbox: sandbox === undefined ? null : sandbox.state,
  };
}

/**
 * The newest stored events, newest first, at most `limit` rows and
 * `SIDE_READ_BYTES` of envelopes, after `after` when given. `readAll` is
 * whether nothing older in that range was left unread.
 */
export function readDigestRows(
  sql: SqlStorage,
  after: number | null,
  limit: number,
): { readonly rows: DigestRow[]; readonly readAll: boolean } {
  const cursor =
    after === null
      ? sql.exec<{ session_sequence: number; envelope_json: string }>(
          "SELECT session_sequence, envelope_json FROM event ORDER BY session_sequence DESC LIMIT ?",
          limit,
        )
      : sql.exec<{ session_sequence: number; envelope_json: string }>(
          "SELECT session_sequence, envelope_json FROM event WHERE session_sequence > ? ORDER BY session_sequence DESC LIMIT ?",
          after,
          limit,
        );
  const rows: DigestRow[] = [];
  let bytes = 0;
  for (const row of cursor) {
    bytes += row.envelope_json.length;
    if (bytes > SIDE_READ_BYTES) {
      return { rows, readAll: false };
    }
    rows.push({ sequence: row.session_sequence, envelope: row.envelope_json });
  }
  return { rows, readAll: rows.length < limit };
}

/** The question as stored and shown: the quoted text first, set off as a quotation. */
export function questionText(question: SideQuestion): string {
  const quote = question.quote?.trim() ?? "";
  if (quote === "") {
    return question.text;
  }
  const quoted = quote
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `${quoted}\n\n${question.text}`;
}

/** A chat's name: its first question's first words, cut. */
export function chatTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= SIDE_LIMITS.titleChars
    ? line
    : `${line.slice(0, SIDE_LIMITS.titleChars - 1).trimEnd()}…`;
}

async function askSideChat(
  host: SessionHost,
  chatId: number | null,
  question: SideQuestion,
): Promise<SideChatResult> {
  const sql = host.objectCtx.storage.sql;
  const first = liveSession(host);
  if (first === null) {
    return NOT_FOUND;
  }
  const repeated = findAsked(sql, question.messageId);
  if (repeated !== null) {
    return { kind: "asked", ...repeated };
  }
  if (first.state === "archived") {
    return { kind: "refused", reason: "archived" };
  }
  const early = admit(host, sql, chatId);
  if (early !== null) {
    return early;
  }
  const runId = first.currentRunId;
  const model = runId === null ? null : findRunModel(sql, runId);
  if (runId === null || model === null) {
    return { kind: "refused", reason: "no_model" };
  }
  const env = host.objectEnv as {
    readonly ONCUE_ENV: string;
    readonly ONCUE_MODEL_ALLOWLIST?: string | undefined;
    readonly ONCUE_PROVIDER_DOUBLE_ORIGIN?: string | undefined;
    readonly ONCUE_BROKER_KEYRING: string;
    readonly DB: D1Database;
  };
  if (!modelAllowed(env.ONCUE_ENV, env.ONCUE_MODEL_ALLOWLIST, model.modelId)) {
    return { kind: "refused", reason: "model_not_allowed" };
  }
  const keyring = await cachedCredentialKeyring(env.ONCUE_BROKER_KEYRING);
  const key: SideKey =
    keyring.kind === "ok"
      ? await openSideKey(
          { db: env.DB, keyring: keyring.keyring },
          first.workspaceId,
          model.modelConnectionId,
        )
      : { kind: "no_key" };
  if (key.kind === "no_key") {
    return { kind: "refused", reason: "no_key" };
  }

  // The awaits above let other requests in, so everything is checked again
  // before anything is written, and the job is registered in the same turn.
  const session = liveSession(host);
  if (session === null) {
    return NOT_FOUND;
  }
  const again = findAsked(sql, question.messageId);
  if (again !== null) {
    return { kind: "asked", ...again };
  }
  if (session.state === "archived") {
    return { kind: "refused", reason: "archived" };
  }
  const late = admit(host, sql, chatId);
  if (late !== null) {
    return late;
  }

  const facts = readFacts(sql, session, runId, model);
  const text = questionText(question);
  const now = new Date().toISOString();
  const effort = lowestEffort(model);
  const answerId = `side_${crypto.randomUUID()}`;
  let targetChat: number;
  let news: string | null = null;
  if (chatId === null) {
    const { rows, readAll } = readDigestRows(sql, null, SIDE_LIMITS.digestEvents);
    const digest = composeDigest(facts, rows, readAll);
    const created = sql
      .exec<{ id: number }>(
        `INSERT INTO side_chat (title, digest, context_through, stored_chars, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        chatTitle(question.text),
        digest.text,
        digest.through,
        digest.text.length + text.length,
        now,
        now,
      )
      .toArray()[0] as { id: number };
    targetChat = created.id;
  } else {
    const chat = readChat(sql, chatId) as ChatRow;
    const { rows, readAll } = readDigestRows(sql, chat.context_through, SIDE_LIMITS.newsEvents);
    const composed = composeNews(facts, rows, readAll, chat.context_through);
    news = composed.text;
    const adds = text.length + composed.text.length;
    if (chat.stored_chars + adds > SIDE_LIMITS.chatChars) {
      return { kind: "refused", reason: "chat_full" };
    }
    sql.exec(
      "UPDATE side_chat SET context_through = ?, stored_chars = stored_chars + ?, updated_at = ? WHERE id = ?",
      composed.through,
      adds,
      now,
      chatId,
    );
    targetChat = chatId;
  }
  const answerModel: AnswerModel = { provider: model.provider, modelId: model.modelId, effort };
  sql.exec(
    `INSERT INTO side_message (chat_id, message_id, role, state, text, news, model_json, failure, created_at)
       VALUES (?, ?, 'user', 'done', ?, ?, NULL, NULL, ?)`,
    targetChat,
    question.messageId,
    text,
    news,
    now,
  );
  sql.exec(
    `INSERT INTO side_message (chat_id, message_id, role, state, text, news, model_json, failure, created_at)
       VALUES (?, ?, 'assistant', 'answering', '', NULL, ?, NULL, ?)`,
    targetChat,
    answerId,
    JSON.stringify(answerModel),
    now,
  );

  const job: SideJob = {
    chatId: targetChat,
    answerId,
    text: "",
    sent: 0,
    flushTimer: null,
    abort: new AbortController(),
  };
  host.sideAnswers.jobs.set(targetChat, job);

  const chat = readChat(sql, targetChat) as ChatRow;
  if (chatId === null) {
    host.broadcastToClients(
      buildSideFrame({
        type: "side.chat",
        chatId: targetChat,
        change: "started",
        chat: summaryOf(host, chat),
      }),
    );
  }
  for (const row of readMessages(sql, targetChat).slice(-2)) {
    host.broadcastToClients(
      buildSideFrame({ type: "side.message", chatId: targetChat, message: viewOf(row, null) }),
    );
  }

  const stored: StoredTurn[] = readMessages(sql, targetChat)
    .filter((row) => row.message_id !== answerId)
    .map((row) => ({ role: row.role, text: row.text, news: row.news }));
  const turns = chatTurns(chat.digest, stored);
  void runAnswer(host, job, key, {
    modelId: model.modelId,
    effort,
    system: SIDE_INSTRUCTIONS,
    turns,
    answerModel,
    origin: env,
  });
  return { kind: "asked", chatId: targetChat, questionId: question.messageId, answerId };
}

/** Sends what arrived since the last frame. Its timer is set only by new text, so there is always some. */
function flush(host: SessionHost, job: SideJob): void {
  job.flushTimer = null;
  host.broadcastToClients(
    buildSideFrame({
      type: "side.delta",
      chatId: job.chatId,
      messageId: job.answerId,
      offset: job.sent,
      text: job.text.slice(job.sent),
    } as SideFrame),
  );
  job.sent = job.text.length;
}

async function runAnswer(
  host: SessionHost,
  job: SideJob,
  key: Extract<SideKey, { kind: "ok" }>,
  call: {
    readonly modelId: string;
    readonly effort: string | null;
    readonly system: string;
    readonly turns: ReturnType<typeof chatTurns>;
    readonly answerModel: AnswerModel;
    readonly origin: {
      readonly ONCUE_ENV: string;
      readonly ONCUE_PROVIDER_DOUBLE_ORIGIN?: string | undefined;
    };
  },
): Promise<void> {
  // Never throws: every way an answer can end is a result.
  const result = await streamSideAnswer(
    {
      // Read at call time, not bound once, so the global the runtime offers now is the one used.
      fetchImpl: (input, init) => fetch(input, init),
      originFor: (adapter) =>
        resolveProviderOrigin(
          adapter,
          call.origin.ONCUE_ENV,
          call.origin.ONCUE_PROVIDER_DOUBLE_ORIGIN,
        ),
    },
    key,
    { modelId: call.modelId, effort: call.effort, system: call.system, turns: call.turns },
    {
      signal: job.abort.signal,
      onText: (piece) => {
        job.text += piece;
        job.flushTimer ??= setTimeout(() => flush(host, job), SIDE_FLUSH_MS);
      },
    },
  );
  settleAnswer(host, job, result, call.answerModel);
}

/**
 * Writes the answer once, as it ended. Nothing is written for a session that
 * has gone, and only the usage for a chat deleted while it answered: the
 * tokens were spent all the same.
 */
export function settleAnswer(
  host: SessionHost,
  job: SideJob,
  result: SideAnswerResult,
  answerModel: AnswerModel,
): void {
  if (job.flushTimer !== null) {
    clearTimeout(job.flushTimer);
    job.flushTimer = null;
  }
  if (host.sideAnswers.jobs.get(job.chatId) === job) {
    host.sideAnswers.jobs.delete(job.chatId);
  }
  if (liveSession(host) === null) {
    return;
  }
  const sql = host.objectCtx.storage.sql;
  const end = result.end;
  const state: SideMessageState =
    end.kind === "done" ? "done" : end.kind === "stopped" ? "stopped" : "failed";
  const failure = end.kind === "failed" ? end.failure : null;
  const usage =
    result.usage === undefined
      ? undefined
      : {
          inputTokens:
            result.usage.tokens.inputTokens +
            result.usage.tokens.cachedInputTokens +
            result.usage.tokens.cacheWriteTokens +
            result.usage.cacheWrite1hTokens,
          outputTokens: result.usage.tokens.outputTokens + result.usage.tokens.reasoningTokens,
        };
  const model: AnswerModel = { ...answerModel, ...(usage === undefined ? {} : { usage }) };
  const now = new Date().toISOString();
  const written = sql.exec(
    `UPDATE side_message SET state = ?, text = ?, model_json = ?, failure = ?
       WHERE message_id = ? AND state = 'answering'`,
    state,
    end.text,
    JSON.stringify(model),
    failure,
    job.answerId,
  ).rowsWritten;
  if (written > 0) {
    sql.exec(
      "UPDATE side_chat SET stored_chars = stored_chars + ?, updated_at = ? WHERE id = ?",
      end.text.length,
      now,
      job.chatId,
    );
    const row = sql
      .exec<MessageRow>(
        `SELECT message_id, role, state, text, news, model_json, failure, created_at
           FROM side_message WHERE message_id = ?`,
        job.answerId,
      )
      .toArray()[0] as MessageRow;
    host.broadcastToClients(
      buildSideFrame({ type: "side.message", chatId: job.chatId, message: viewOf(row, null) }),
    );
  }
  if (result.usage !== undefined) {
    // The ledger logs a report it refuses; the answer stands either way.
    recordUsage(host, JSON.stringify(result.usage));
  }
}

function stopSideChat(host: SessionHost, chatId: number): SideChatResult {
  if (liveSession(host) === null || readChat(host.objectCtx.storage.sql, chatId) === null) {
    return NOT_FOUND;
  }
  host.sideAnswers.jobs.get(chatId)?.abort.abort();
  return { kind: "ok" };
}

function deleteSideChat(host: SessionHost, chatId: number): SideChatResult {
  const sql = host.objectCtx.storage.sql;
  if (liveSession(host) === null || readChat(sql, chatId) === null) {
    return NOT_FOUND;
  }
  host.sideAnswers.jobs.get(chatId)?.abort.abort();
  sql.exec("DELETE FROM side_message WHERE chat_id = ?", chatId);
  sql.exec("DELETE FROM side_chat WHERE id = ?", chatId);
  host.broadcastToClients(buildSideFrame({ type: "side.chat", chatId, change: "deleted" }));
  return { kind: "ok" };
}
