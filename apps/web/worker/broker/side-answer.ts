// A side chat's answer (record 13, "Side chat"), asked by the session object
// of the session's own model with the workspace's key, as `title.ts` asks for
// a name. The key is opened in the control plane and never leaves it; the
// answer streams back as text, never as a tool call, since the request offers
// no tools. The provider's words never reach the person on a failure: only a
// category does.

import { answerCountsOf, createUsageReader } from "@oncue/models/usage-reader";
import { SIDE_LIMITS, type SideFailure } from "@oncue/protocol";
import { safeJsonParse } from "../json";
import { type ConnectionDeps, readStoredKey } from "./connections";
import { openCredential } from "./envelope";
import {
  PROVIDER_ADAPTERS,
  type ProviderAdapter,
  type ProviderChatTurn,
  type ProviderId,
} from "./providers/adapter";
import { WIRE_SHAPES } from "./shapes";
import { type UsageReport, usageReportOf } from "./usage-ledger";

export type SideAnswerDeps = Pick<ConnectionDeps, "db" | "keyring" | "fetchImpl" | "originFor">;

export type SideKey =
  | { readonly kind: "ok"; readonly provider: ProviderId; readonly credential: string }
  /** No such connection in this workspace, one not active, or a sealed key that will not open. */
  | { readonly kind: "no_key" };

/** The session's connection's key, opened, or `no_key`. Never throws on a missing or bad row. */
export async function openSideKey(
  deps: Pick<SideAnswerDeps, "db" | "keyring">,
  workspaceId: string,
  connectionId: string,
): Promise<SideKey> {
  const stored = await readStoredKey(deps.db, workspaceId, connectionId);
  if (stored.kind === "absent" || stored.status !== "active") {
    return { kind: "no_key" };
  }
  const opened = await openCredential(
    deps.keyring,
    { workspaceId, connectionId, provider: stored.provider },
    stored.sealed,
  );
  return opened.kind === "ok"
    ? { kind: "ok", provider: stored.provider, credential: opened.plaintext }
    : { kind: "no_key" };
}

export interface SideAnswerRequest {
  readonly modelId: string;
  readonly effort: string | null;
  readonly system: string;
  readonly turns: readonly ProviderChatTurn[];
}

export type SideAnswerEnd =
  /** The provider finished, or the answer reached its length and was cut. */
  | { readonly kind: "done"; readonly text: string; readonly cut: boolean }
  /** The person stopped it; what had arrived is kept. */
  | { readonly kind: "stopped"; readonly text: string }
  | { readonly kind: "failed"; readonly text: string; readonly failure: SideFailure };

export interface SideAnswerResult {
  readonly end: SideAnswerEnd;
  /** What the call spent, as the provider counted it; absent when the provider never answered. */
  readonly usage?: UsageReport;
}

export interface SideAnswerOptions {
  /** Aborted by the person's Stop, or by the session being deleted. */
  readonly signal: AbortSignal;
  /** Each piece of new text, in order. */
  readonly onText: (text: string) => void;
  readonly timeoutMs?: number;
}

/** The longest error body read for its code; a provider's error is short. */
const ERROR_BODY_CHARS = 16_384;

/**
 * One streamed answer. Never throws: every way it can end is a result, and the
 * text that arrived before an end is kept in it.
 */
export async function streamSideAnswer(
  deps: Pick<SideAnswerDeps, "fetchImpl" | "originFor">,
  key: { readonly provider: ProviderId; readonly credential: string },
  request: SideAnswerRequest,
  options: SideAnswerOptions,
): Promise<SideAnswerResult> {
  const adapter: ProviderAdapter = PROVIDER_ADAPTERS[key.provider];
  const headers = new Headers({ "content-type": "application/json" });
  adapter.applyCredential(headers, key.credential);
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, options.timeoutMs ?? SIDE_LIMITS.answerMs);
  const onOuterAbort = () => abort.abort();
  if (options.signal.aborted) {
    abort.abort();
  } else {
    options.signal.addEventListener("abort", onOuterAbort);
  }
  let text = "";
  let cutShort = false;
  const shape = WIRE_SHAPES[adapter.shapes[0]];
  // The broker's own reader, so a side answer is counted as a forwarded call is.
  const usageReader = createUsageReader(shape.usage);
  let answered = false;
  // A holder, so the reader below can set it and the loop can see it.
  const midStream: { failure: SideFailure | null } = { failure: null };

  // Usage is reported only once the provider has answered: a refused call spent nothing.
  const withUsage = (end: SideAnswerEnd, ended: "complete" | "cancelled"): SideAnswerResult =>
    answered
      ? {
          end,
          usage: usageReportOf({
            provider: key.provider,
            modelId: request.modelId,
            usage: answerCountsOf(usageReader.end()),
            ended,
            at: new Date().toISOString(),
          }),
        }
      : { end };

  const take = (piece: string): void => {
    const room = SIDE_LIMITS.answerChars - text.length;
    const kept = piece.length > room ? piece.slice(0, room) : piece;
    if (kept.length > 0) {
      text += kept;
      options.onText(kept);
    }
    if (piece.length > room) {
      cutShort = true;
    }
  };

  const readLine = (line: string): void => {
    if (!line.startsWith("data:")) {
      return;
    }
    const data = line.slice("data:".length).trim();
    if (data === "" || data === "[DONE]") {
      return;
    }
    const parsed = safeJsonParse(data);
    if (!parsed.ok) {
      return;
    }
    // Each event whole, so a line the reader cannot follow never hides the counts after it.
    usageReader.push(`data: ${data}\n\n`);
    const event = parsed.value as { readonly type?: unknown; readonly error?: unknown };
    // Google's stream names no event type: a failure is an object with `error`.
    const failed =
      event !== null &&
      typeof event === "object" &&
      (event.type === "error" ||
        (adapter.id === "google" && typeof event.error === "object" && event.error !== null));
    if (failed) {
      // A failure partway through the stream: the provider's own code, never its words.
      midStream.failure ??= adapter.classify(500, adapter.errorCodeOf(event));
      return;
    }
    const piece = adapter.streamTextOf(event);
    if (piece !== null && piece.length > 0) {
      take(piece);
    }
  };

  try {
    // The streaming route, which only Google's shape reads: the others have one path.
    const path = shape.upstreamPath(request.modelId, {
      rest: `/v1beta/models/${request.modelId}:streamGenerateContent`,
      query: "alt=sse",
    });
    const response = await deps.fetchImpl(`${deps.originFor(adapter)}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(
        adapter.chatRequest({
          model: request.modelId,
          system: request.system,
          turns: request.turns,
          maxOutputTokens: SIDE_LIMITS.answerTokens,
          effort: request.effort,
        }),
      ),
      signal: abort.signal,
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, ERROR_BODY_CHARS);
      const parsed = safeJsonParse(body);
      const code = parsed.ok ? adapter.errorCodeOf(parsed.value) : null;
      return {
        end: { kind: "failed", text, failure: adapter.classify(response.status, code) },
      };
    }
    answered = true;
    const reader = response.body?.getReader();
    if (reader === undefined) {
      return withUsage({ kind: "done", text, cut: false }, "complete");
    }
    // Cancels the read itself, so a stop or timeout never waits on a body that ignores the signal.
    // The listener needs no removal: this call's own controller can abort only before it returns.
    abort.signal.addEventListener("abort", () => {
      reader.cancel().catch(() => undefined);
    });
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffered += decoder.decode(value, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        readLine(buffered.slice(0, newline).replace(/\r$/, ""));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
      if (cutShort || midStream.failure !== null) {
        await reader.cancel();
        break;
      }
    }
    if (abort.signal.aborted) {
      throw new Error("the answer was stopped or timed out");
    }
    readLine(buffered.replace(/\r$/, ""));
    if (midStream.failure !== null) {
      return withUsage({ kind: "failed", text, failure: midStream.failure }, "cancelled");
    }
    return withUsage({ kind: "done", text, cut: cutShort }, cutShort ? "cancelled" : "complete");
  } catch {
    if (options.signal.aborted) {
      return withUsage({ kind: "stopped", text }, "cancelled");
    }
    return withUsage(
      { kind: "failed", text, failure: timedOut ? "timeout" : "temporary_service_failure" },
      "cancelled",
    );
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onOuterAbort);
  }
}
