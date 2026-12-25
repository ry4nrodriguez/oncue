/**
 * The additional-data contexts the connection values are sealed under. Each
 * kind of value has its own provider string, so a refresh token presented as
 * an access token, or a sign-in's verifier lifted into a grant column, fails
 * the AEAD tag. The strings sit in a `Record` over the closed union, so a new
 * kind is a compile error here.
 */

import type { CredentialContext } from "../broker/envelope";

export type ConnectionValueKind = "access_token" | "refresh_token" | "flow_verifier" | "flow_code";

const PROVIDER: Readonly<Record<ConnectionValueKind, string>> = {
  access_token: "tool_access_token",
  refresh_token: "tool_refresh_token",
  flow_verifier: "tool_flow_verifier",
  flow_code: "tool_flow_code",
};

/** A grant's tokens, bound to OnCue's own connection id and the workspace. */
export function grantContext(
  connectionId: string,
  workspaceId: string,
  kind: "access_token" | "refresh_token",
): CredentialContext {
  return { connectionId, workspaceId, provider: PROVIDER[kind] };
}

/** A sign-in's verifier and code, bound to the flow row and the workspace that started it. */
export function flowContext(
  flowId: string,
  workspaceId: string,
  kind: "flow_verifier" | "flow_code",
): CredentialContext {
  return { connectionId: flowId, workspaceId, provider: PROVIDER[kind] };
}
