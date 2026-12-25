/**
 * The session list, the identity, and the sidebar's preferences, read only,
 * each answer read by the client package's parser where it has one.
 */
import {
  type ListSessionsResult,
  parseListSessionsResponse,
  parseSetupState,
  parseSidebarPreferencesResponse,
  type SetupState,
  type SidebarPreferencesResult,
} from "@oncue/client";
import type { Api } from "./request";

export async function listSessions(api: Api): Promise<ListSessionsResult> {
  const answer = await api.request("/api/sessions");
  if (answer.kind === "signed_out") {
    return { kind: "denied" };
  }
  if (answer.kind === "unreachable") {
    return { kind: "unreachable" };
  }
  return parseListSessionsResponse(answer.status, answer.body);
}

export type MeResult =
  | {
      readonly kind: "allowed";
      readonly setup: SetupState;
      /** The GitHub user who connected the workspace's App, for their picture; null when none. */
      readonly githubLogin: string | null;
    }
  /** Signed in, but this account is not on the deployment's allowlist. */
  | { readonly kind: "blocked" }
  | { readonly kind: "signed_out" }
  | { readonly kind: "unreachable" };

/** `GET /api/me`, read the way the web app's gate reads it. */
export async function readMe(api: Api): Promise<MeResult> {
  const answer = await api.request("/api/me");
  if (answer.kind !== "answered") {
    return answer;
  }
  const body = answer.body;
  if (answer.status === 403) {
    return { kind: "blocked" };
  }
  if (answer.status !== 200 || typeof body !== "object" || body === null) {
    return { kind: "unreachable" };
  }
  const record = body as Record<string, unknown>;
  const setup = parseSetupState(record.setup);
  const github = record.github;
  const githubLogin =
    typeof github === "object" &&
    github !== null &&
    typeof (github as { login?: unknown }).login === "string"
      ? (github as { login: string }).login
      : null;
  return setup === null ? { kind: "unreachable" } : { kind: "allowed", setup, githubLogin };
}

export async function readSidebarPreferences(api: Api): Promise<SidebarPreferencesResult> {
  const answer = await api.request("/api/sidebar-preferences");
  return answer.kind === "answered"
    ? parseSidebarPreferencesResponse(answer.status, answer.body)
    : { kind: "unavailable" };
}
