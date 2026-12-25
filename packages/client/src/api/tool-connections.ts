/**
 * The client's copy of the `/api/connections` contract: defensive parsers
 * returning discriminated unions, shared by the browser and the phone. The
 * Worker never returns a token, so no type here has a token field.
 *
 * An entry this build cannot read (a provider, a status, or a tool kind added
 * later) is left out rather than failing the whole answer, so an older app
 * keeps working against a newer Worker.
 */

export type ToolConnectionStatus = "active" | "reauth_required";
export type ToolConnectionToolKind = "read" | "write";

export interface ToolConnectionTool {
  readonly name: string;
  readonly kind: ToolConnectionToolKind;
  readonly description: string;
}

export interface ToolConnectionProvider {
  readonly id: string;
  readonly name: string;
  readonly blurb: string;
  /** Where in the vendor's own settings a person removes OnCue's access. */
  readonly removeAccessHint: string;
  readonly tools: readonly ToolConnectionTool[];
}

export interface ToolConnectionRow {
  readonly connectionId: string;
  readonly provider: string;
  readonly status: ToolConnectionStatus;
  /** False when the deployment has turned this provider off since it was connected. */
  readonly available: boolean;
  readonly outsideWorkspaceName: string | null;
  readonly connectedAt: string | null;
  /** The latest the vendor keeps the grant, when it has such a limit. */
  readonly reconnectBy: string | null;
}

export type ListToolConnectionsResult =
  | {
      readonly kind: "read";
      readonly providers: readonly ToolConnectionProvider[];
      readonly connections: readonly ToolConnectionRow[];
    }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export type StartToolConnectionFailure =
  | "not_offered"
  | "not_found"
  | "bad_return"
  | "vendor_unreachable"
  | "vendor_refused";

export type StartToolConnectionResult =
  | { readonly kind: "started"; readonly authorizeUrl: string }
  | { readonly kind: "failed"; readonly reason: StartToolConnectionFailure }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export type FinishToolConnectionResult =
  | { readonly kind: "connected"; readonly connection: ToolConnectionRow }
  | { readonly kind: "ended" }
  | { readonly kind: "refused" }
  | { readonly kind: "vendor_unreachable" }
  | { readonly kind: "conflict" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export type TestToolConnectionResult =
  /** `missing` names OnCue's tools the vendor no longer lists. */
  | { readonly kind: "ok"; readonly missing: readonly string[] }
  | { readonly kind: "not_found" }
  | { readonly kind: "reauth_required" }
  | { readonly kind: "vendor_unreachable" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export type VendorRevocation = "revoked" | "unconfirmed" | "not_needed";

export type DisconnectToolConnectionResult =
  | { readonly kind: "disconnected"; readonly vendor: VendorRevocation }
  | { readonly kind: "not_found" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

/** What the Worker's callback put on the return address: finish the sign-in, or why not. */
export type SignInReturn =
  | { readonly kind: "finish"; readonly flow: string; readonly finish: string }
  | { readonly kind: "declined" }
  | { readonly kind: "ended" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseTool(raw: unknown): ToolConnectionTool | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { name, kind, description } = raw;
  if (typeof name !== "string" || typeof description !== "string") {
    return null;
  }
  return kind === "read" || kind === "write" ? { name, kind, description } : null;
}

function parseProvider(raw: unknown): ToolConnectionProvider | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { id, name, blurb, removeAccessHint, tools } = raw;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof blurb !== "string" ||
    typeof removeAccessHint !== "string" ||
    !Array.isArray(tools)
  ) {
    return null;
  }
  const parsed = tools.map(parseTool).filter((tool): tool is ToolConnectionTool => tool !== null);
  return { id, name, blurb, removeAccessHint, tools: parsed };
}

/** Pure. Never throws. */
export function parseToolConnectionRow(raw: unknown): ToolConnectionRow | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { connectionId, provider, status, available, outsideWorkspaceName, connectedAt } = raw;
  const { reconnectBy } = raw;
  if (typeof connectionId !== "string" || typeof provider !== "string") {
    return null;
  }
  if (status !== "active" && status !== "reauth_required") {
    return null;
  }
  if (typeof available !== "boolean") {
    return null;
  }
  if (
    !isNullableString(outsideWorkspaceName) ||
    !isNullableString(connectedAt) ||
    !isNullableString(reconnectBy)
  ) {
    return null;
  }
  return {
    connectionId,
    provider,
    status,
    available,
    outsideWorkspaceName,
    connectedAt,
    reconnectBy,
  };
}

function denialOr(status: number): { readonly kind: "denied" } | { readonly kind: "unreachable" } {
  return status === 401 || status === 403 ? { kind: "denied" } : { kind: "unreachable" };
}

/** Pure. Never throws. */
export function parseListToolConnectionsResponse(
  status: number,
  body: unknown,
): ListToolConnectionsResult {
  if (status !== 200) {
    return denialOr(status);
  }
  if (!isRecord(body) || !Array.isArray(body.providers) || !Array.isArray(body.connections)) {
    return { kind: "unreachable" };
  }
  return {
    kind: "read",
    providers: body.providers
      .map(parseProvider)
      .filter((provider): provider is ToolConnectionProvider => provider !== null),
    connections: body.connections
      .map(parseToolConnectionRow)
      .filter((row): row is ToolConnectionRow => row !== null),
  };
}

const START_FAILURES: Record<string, StartToolConnectionFailure> = {
  unknown_provider: "not_offered",
  not_found: "not_found",
  bad_return: "bad_return",
  vendor_unreachable: "vendor_unreachable",
  vendor_mismatch: "vendor_refused",
  client_refused: "vendor_refused",
};

/**
 * Only an http or https address is followed, so a malformed answer cannot send
 * the person to a script or app address.
 */
function isWebAddress(value: unknown): value is string {
  // A pattern, not `URL`: this package names no platform global.
  return typeof value === "string" && /^https?:\/\/[^\s/?#]+[^\s]*$/i.test(value);
}

/** Pure. Never throws. */
export function parseStartToolConnectionResponse(
  status: number,
  body: unknown,
): StartToolConnectionResult {
  if (status === 200) {
    const authorizeUrl = isRecord(body) ? body.authorizeUrl : undefined;
    return isWebAddress(authorizeUrl) ? { kind: "started", authorizeUrl } : { kind: "unreachable" };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  const error = isRecord(body) ? body.error : undefined;
  const reason = typeof error === "string" ? START_FAILURES[error] : undefined;
  return reason === undefined ? { kind: "unreachable" } : { kind: "failed", reason };
}

/** Pure. Never throws. */
export function parseFinishToolConnectionResponse(
  status: number,
  body: unknown,
): FinishToolConnectionResult {
  if (status === 200) {
    const connection = parseToolConnectionRow(isRecord(body) ? body.connection : undefined);
    return connection === null ? { kind: "unreachable" } : { kind: "connected", connection };
  }
  if (status === 410) {
    return { kind: "ended" };
  }
  if (status === 422) {
    return { kind: "refused" };
  }
  if (status === 409) {
    return { kind: "conflict" };
  }
  if (status === 503 && isRecord(body) && body.error === "vendor_unreachable") {
    return { kind: "vendor_unreachable" };
  }
  return denialOr(status);
}

/** Pure. Never throws. */
export function parseTestToolConnectionResponse(
  status: number,
  body: unknown,
): TestToolConnectionResult {
  if (status === 200) {
    const missing = isRecord(body) ? body.missing : undefined;
    return Array.isArray(missing) && missing.every((name) => typeof name === "string")
      ? { kind: "ok", missing }
      : { kind: "unreachable" };
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  if (status === 409) {
    return { kind: "reauth_required" };
  }
  if (status === 503 && isRecord(body) && body.error === "unavailable") {
    return { kind: "vendor_unreachable" };
  }
  return denialOr(status);
}

/** Pure. Never throws. */
export function parseDisconnectToolConnectionResponse(
  status: number,
  body: unknown,
): DisconnectToolConnectionResult {
  if (status === 200) {
    const vendor = isRecord(body) ? body.vendor : undefined;
    // An unknown answer about the vendor is the cautious one: access may remain.
    return {
      kind: "disconnected",
      vendor: vendor === "revoked" || vendor === "not_needed" ? vendor : "unconfirmed",
    };
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  return denialOr(status);
}

const MAX_RETURN_VALUE = 200;

function shortValue(value: string | null): string | null {
  return value !== null && value.length > 0 && value.length <= MAX_RETURN_VALUE ? value : null;
}

/**
 * Reads the Worker's answer from the return address: the web page's fragment
 * or the phone link's query, both read as search parameters by the app
 * (`URLSearchParams` fits). `null` when the
 * address carries no sign-in answer at all.
 */
export interface SignInReturnParams {
  get(name: string): string | null;
}

export function readSignInReturn(params: SignInReturnParams): SignInReturn | null {
  const flow = shortValue(params.get("flow"));
  const finish = shortValue(params.get("finish"));
  if (flow !== null && finish !== null) {
    return { kind: "finish", flow, finish };
  }
  const result = params.get("result");
  if (result === "declined") {
    return { kind: "declined" };
  }
  if (result === null && params.get("flow") === null && params.get("finish") === null) {
    return null;
  }
  return { kind: "ended" };
}

/** The person-facing words for each sign-in or connection outcome, shared by both apps. */
export const TOOL_CONNECTION_COPY = {
  declined: (name: string) => `${name} was not connected. Try again when you're ready.`,
  ended: "This sign-in has ended. Start again.",
  refused: (name: string) => `${name} did not accept the sign-in. Start again.`,
  vendorUnreachable: (name: string) => `${name} did not answer. Try again in a moment.`,
  vendorRefused: (name: string) =>
    `${name} did not accept this OnCue address. The operator should check that the address is public and uses https.`,
  conflict: (name: string) =>
    `Another sign-in to the same ${name} account finished first. Reload to see it.`,
  notOffered: (name: string) => `${name} is not offered on this OnCue.`,
  unreachable: "OnCue couldn't be reached. Try again in a moment.",
  denied: "You don't have access to these connections.",
  reauth: (name: string) => `${name} needs to be reconnected.`,
  unavailable: (name: string) =>
    `${name} is turned off on this OnCue. Disconnect it, or ask the operator to turn it back on.`,
  testOk: (name: string) => `${name} answered. Every tool OnCue uses is there.`,
  testMissing: (name: string, missing: readonly string[]) =>
    `${name} answered, but no longer offers: ${missing.join(", ")}.`,
  disconnected: {
    revoked: (name: string) => `Disconnected. ${name} confirmed OnCue's access is removed.`,
    not_needed: (name: string) => `Disconnected. ${name} had already ended OnCue's access.`,
    unconfirmed: (name: string, hint: string) =>
      `Disconnected from OnCue, but ${name} did not confirm. ${hint}`,
  },
} as const;

/** "Reconnect by 31 May 2027", read from an ISO instant without the device's locale. */
export function reconnectByText(iso: string): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return `Reconnect by ${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Within this many days of the vendor's limit, both apps say so. */
export const RECONNECT_SOON_DAYS = 14;

export function reconnectSoon(iso: string | null, now: Date): boolean {
  if (iso === null) {
    return false;
  }
  const at = Date.parse(iso);
  return !Number.isNaN(at) && at - now.getTime() <= RECONNECT_SOON_DAYS * 24 * 60 * 60 * 1000;
}
