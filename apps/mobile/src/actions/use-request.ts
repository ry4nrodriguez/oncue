/**
 * Any HTTP action a screen runs (start a session, archive, save a key, ...),
 * as plain state: idle, sending, sent, not sent, or failed, with the result
 * and the problem in words. A request is made once per tap; while one is out
 * a second tap does nothing, and nothing is ever retried by itself. Not sent
 * means no answer came back at all; failed means the Worker answered no, and
 * the words are its reason.
 */
import { MODEL_FAILURE_WORDS, type ModalTestFailureReason } from "@oncue/client";
import type { ModelFailureCategory } from "@oncue/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

export type RequestStatus = "idle" | "sending" | "sent" | "not_sent" | "failed";

export type RequestState<R> = {
  readonly status: RequestStatus;
  readonly result: R | null;
  readonly problem: string | null;
};

/**
 * Every result kind that means the Worker did what was asked. A re-check's
 * `revoked` (the key was removed meanwhile) is an answer too, which the
 * screen shows from the result.
 */
const DONE_KINDS: ReadonlySet<string> = new Set([
  "created",
  "stopped",
  "stopping",
  "kept",
  "changed",
  "deleted",
  "issued",
  "read",
  "listed",
  "saved",
  "replaced",
  "revoked",
  "checked",
  "disconnected",
  "updated",
  "uploaded",
  "sent",
  "minted",
  "none",
  "declared",
]);

const MODAL_TEST_WORDS: Readonly<Record<ModalTestFailureReason, string>> = {
  invalid_credentials:
    "Modal didn't recognize that token pair. Check that both halves are from the same token.",
  no_environment_access:
    "Modal accepted the token, but it can't see any Environment. Give it a role on one in Modal, then try again.",
  unreachable: "OnCue couldn't reach Modal to check the token. Try again in a moment.",
  controller_unavailable:
    "OnCue can't check Modal credentials right now. This is on OnCue's side. Try again in a moment.",
};

const PREVIEW_WORDS: Readonly<Record<string, string>> = {
  no_sandbox: "The sandbox is not running, so there is nothing to preview.",
  sandbox_starting: "The sandbox is still starting. Try again in a moment.",
  preview_unsupported: "This sandbox can't show a preview.",
  rate_limited: "Too many previews opened just now. Try again in a minute.",
  bridge_unavailable: "The sandbox isn't answering. Try again in a moment.",
};

const INVALID_WORDS: Readonly<Record<string, string>> = {
  provider: "Choose a provider OnCue supports.",
  credential: "That doesn't look like a key. Paste the whole key.",
  tokenId: "That doesn't look like a Modal token id.",
  tokenSecret: "That doesn't look like a Modal token secret.",
};

type AnyResult = { readonly kind: string } & Readonly<Record<string, unknown>>;

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A result's own words for a refusal, where a route has better ones than the defaults. */
export type ProblemWords<R> = (result: R) => string | null;

/** The status a result means, and its problem in words. Pure. */
export function requestOutcome<R extends { readonly kind: string }>(
  result: R,
  words?: ProblemWords<R>,
): {
  readonly status: "sent" | "not_sent" | "failed";
  readonly problem: string | null;
} {
  if (DONE_KINDS.has(result.kind)) {
    return { status: "sent", problem: null };
  }
  if (result.kind === "unreachable") {
    return { status: "not_sent", problem: UNREACHABLE_WORDS };
  }
  return { status: "failed", problem: words?.(result) ?? failureWords(result as AnyResult) };
}

const UNREACHABLE_WORDS = "OnCue couldn't be reached. Check the connection and try again.";

function failureWords(r: AnyResult): string {
  switch (r.kind) {
    case "denied":
      return "You're signed out. Sign in again.";
    case "run_open":
      return "A run is still open, and archiving ends it. Confirm to archive anyway.";
    case "not_running":
      return "The sandbox is not running.";
    case "not_found":
      return "That no longer exists.";
    case "already_connected":
      return "This provider already has a key. Replace that one instead.";
    case "validation_failed": {
      const words = MODEL_FAILURE_WORDS[r.category as ModelFailureCategory];
      return words === undefined
        ? "The provider didn't accept the key."
        : `The key wasn't accepted: ${words}.`;
    }
    case "test_failed":
      return (
        MODAL_TEST_WORDS[r.reason as ModalTestFailureReason] ??
        "Modal didn't accept the token pair."
      );
    case "invalid":
      return INVALID_WORDS[String(r.reason)] ?? text(r.reason) ?? "That isn't valid.";
    case "invalid_host":
      return `${String(r.host)} can't be used: ${String(r.reason)}.`;
    case "too_many_hosts":
      return `At most ${String(r.limit)} extra hosts can be allowed.`;
    case "unconfigured":
      return "This deployment has no GitHub App configured.";
    case "refused":
      return PREVIEW_WORDS[String(r.reason)] ?? `Not accepted: ${String(r.reason)}.`;
    case "unreadable":
      return "OnCue couldn't read what the repository asks for. Try again.";
    case "reconnect_github":
      return "GitHub needs to verify your access again. Reconnect GitHub, then try again.";
    case "too_large":
      return "The file is too large to show here.";
    case "not_a_file":
      return "That is a folder, not a file.";
    case "failed":
      return text(r.message) ?? "OnCue couldn't do that. Try again.";
    default:
      return "OnCue couldn't do that. Try again.";
  }
}

/**
 * Runs `request` on a tap and keeps its state. The request function may
 * change between renders; the latest one runs.
 */
export function useRequest<A extends readonly unknown[], R extends { readonly kind: string }>(
  request: (...args: A) => Promise<R>,
  words?: ProblemWords<R>,
) {
  const [state, setState] = useState<RequestState<R>>({
    status: "idle",
    result: null,
    problem: null,
  });
  const latest = useRef({ request, words });
  latest.current = { request, words };
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const run = useCallback(async (...args: A): Promise<R | null> => {
    if (busy.current) {
      return null;
    }
    busy.current = true;
    setState((current) => ({ ...current, status: "sending", problem: null }));
    try {
      const result = await latest.current.request(...args);
      const outcome = requestOutcome(result, latest.current.words);
      if (live.current) {
        setState({ status: outcome.status, result, problem: outcome.problem });
      }
      return result;
    } catch {
      if (live.current) {
        setState({ status: "not_sent", result: null, problem: UNREACHABLE_WORDS });
      }
      return null;
    } finally {
      busy.current = false;
    }
  }, []);

  const reset = useCallback(() => {
    if (!busy.current) {
      setState({ status: "idle", result: null, problem: null });
    }
  }, []);

  return { ...state, run, reset };
}
