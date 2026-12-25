/**
 * What a session's two connection tools do (record 06, "Tool connections"):
 * `connection_tools` lists what the session may use, and `connection_call`
 * makes one read. The session object calls these for a frame from its own
 * sandbox; nothing here trusts the sandbox beyond the names it sends.
 *
 * Every refusal is decided here, before the vendor is asked: a connection the
 * session did not choose, one not active, a provider this deployment turned
 * off, a tool not on OnCue's list or not offered, and arguments that fail the
 * tool's own strict check.
 */

import { asRecord } from "./args";
import {
  isProviderEnabled,
  lookupTool,
  offeredTools,
  type ProviderEntry,
  providerById,
} from "./catalogue";
import { labelledResult, refusalText } from "./results";
import { type ConnectionDeps, readConnection } from "./store";
import { type CallOutcome, callVendorTool } from "./vendor-call";

/** What a session chose for one connection. Only reads are offered, whichever is chosen. */
export interface SessionChoice {
  readonly connectionId: string;
  readonly access: "read" | "read_write";
}

/** The answer the harness is given: one text, and whether it is an error in the tool's terms. */
export interface ToolAnswer {
  readonly text: string;
  readonly isError: boolean;
}

/** Arguments larger than this are not a read anyone needs. */
export const MAX_ARGUMENT_BYTES = 32 * 1024;
const MAX_NAMED_TOOLS = 10;
/** A vendor's 429 is retried once when it asks for at most this wait. */
const SHORT_RETRY_SECONDS = 2;

export type CallOutcomeKind =
  | "ok"
  | "vendor_error"
  | "refused"
  | "reauth_required"
  | "unavailable"
  | "rate_limited"
  | "timed_out"
  | "too_large";

/** What the session logs about one call: never the arguments or the result. */
export interface CallRecord {
  readonly connectionId: string;
  readonly provider: string;
  readonly tool: string;
  readonly outcome: CallOutcomeKind;
  readonly resultChars: number;
  readonly durationMs: number;
}

export interface CallResult {
  readonly answer: ToolAnswer;
  /** Null when the call named nothing this session can log: an unknown connection or tool. */
  readonly record: CallRecord | null;
}

interface Usable {
  readonly connectionId: string;
  readonly provider: ProviderEntry;
}

type Resolved =
  | { readonly kind: "usable"; readonly usable: Usable }
  | { readonly kind: "refused"; readonly text: string; readonly provider: ProviderEntry | null };

async function resolve(
  deps: ConnectionDeps,
  workspaceId: string,
  enabledSetting: string | undefined,
  chosen: readonly SessionChoice[],
  connection: unknown,
): Promise<Resolved> {
  if (typeof connection !== "string" || !chosen.some((c) => c.connectionId === connection)) {
    return {
      kind: "refused",
      provider: null,
      text: "This session has no such connection. Call connection_tools for the ones it has.",
    };
  }
  const row = await readConnection(deps.db, workspaceId, connection);
  const provider = row === null ? null : providerById(row.provider);
  if (row === null || row.status === "revoked" || provider === null) {
    return {
      kind: "refused",
      provider,
      text: "That connection was removed. Tell the user; they can connect it again in Settings.",
    };
  }
  if (!isProviderEnabled(enabledSetting, provider.id)) {
    return {
      kind: "refused",
      provider,
      text: `${provider.name} is turned off on this OnCue deployment.`,
    };
  }
  if (row.status === "reauth_required") {
    return {
      kind: "refused",
      provider,
      text: `${provider.name} ended OnCue's access. Tell the user to reconnect it in Settings, Connections.`,
    };
  }
  return { kind: "usable", usable: { connectionId: connection, provider } };
}

function toolLine(name: string, description: string): string {
  return `  - ${name}: ${description}`;
}

/**
 * `connection_tools`: with no names, each chosen connection and one line per
 * tool; with a connection and names, those tools' argument schemas. Vendor
 * text never appears here, not even the outside workspace's name.
 */
export async function describeTools(
  deps: ConnectionDeps,
  input: {
    readonly workspaceId: string;
    readonly enabledSetting: string | undefined;
    readonly chosen: readonly SessionChoice[];
    readonly args: unknown;
  },
): Promise<ToolAnswer> {
  const args = asRecord(input.args) ?? {};
  const named = Array.isArray(args.tools) ? args.tools : null;
  if (named !== null) {
    if (
      named.length === 0 ||
      named.length > MAX_NAMED_TOOLS ||
      !named.every((name) => typeof name === "string")
    ) {
      return {
        text: `Name 1 to ${MAX_NAMED_TOOLS} tools, as strings, with the connection they belong to.`,
        isError: true,
      };
    }
    const resolved = await resolve(
      deps,
      input.workspaceId,
      input.enabledSetting,
      input.chosen,
      args.connection,
    );
    if (resolved.kind === "refused") {
      return { text: resolved.text, isError: true };
    }
    const offered = offeredTools(resolved.usable.provider);
    const lines = (named as string[]).map((name) => {
      const tool = offered.find((candidate) => candidate.name === name);
      return tool === undefined
        ? `${name}: not a tool this connection offers.`
        : `${name}: ${tool.description}\nArguments (JSON Schema): ${JSON.stringify(tool.inputSchema)}`;
    });
    return { text: lines.join("\n\n"), isError: false };
  }
  if (input.chosen.length === 0) {
    return {
      text: "This session has no connections. The user can turn one on from the composer's Add menu.",
      isError: false,
    };
  }
  const blocks: string[] = [];
  for (const choice of input.chosen) {
    const resolved = await resolve(
      deps,
      input.workspaceId,
      input.enabledSetting,
      input.chosen,
      choice.connectionId,
    );
    if (resolved.kind === "refused") {
      const name = resolved.provider?.name ?? "A connection";
      blocks.push(`${choice.connectionId} (${name}): unavailable. ${resolved.text}`);
      continue;
    }
    const { provider } = resolved.usable;
    blocks.push(
      [
        `${choice.connectionId} (${provider.name}, read only):`,
        ...offeredTools(provider).map((tool) => toolLine(tool.name, tool.description)),
      ].join("\n"),
    );
  }
  return {
    text: `${blocks.join("\n\n")}\n\nCall connection_tools with a connection and tool names for their arguments, then connection_call.`,
    isError: false,
  };
}

/** How the session logs a vendor outcome. */
export function callOutcomeKind(outcome: CallOutcome): CallOutcomeKind {
  switch (outcome.kind) {
    case "result":
      return "ok";
    case "rpc_error":
      return "vendor_error";
    case "not_found":
      return "refused";
    case "reauth_required":
    case "unauthorized":
      return "reauth_required";
    case "forbidden":
      return "vendor_error";
    case "rate_limited":
      return "rate_limited";
    case "too_large":
      return "too_large";
    case "timed_out":
      return "timed_out";
    case "unavailable":
      return "unavailable";
  }
}

/** `connection_call`: one read, checked here, made by the Worker, labelled as outside text. */
export async function callForSession(
  deps: ConnectionDeps,
  input: {
    readonly workspaceId: string;
    readonly enabledSetting: string | undefined;
    readonly chosen: readonly SessionChoice[];
    readonly connection: unknown;
    readonly tool: unknown;
    readonly arguments: unknown;
    /** The arguments' size as the bridge sent them. */
    readonly argumentBytes: number;
  },
): Promise<CallResult> {
  const started = deps.now().getTime();
  const resolved = await resolve(
    deps,
    input.workspaceId,
    input.enabledSetting,
    input.chosen,
    input.connection,
  );
  if (resolved.kind === "refused") {
    return { answer: { text: resolved.text, isError: true }, record: null };
  }
  const { connectionId, provider } = resolved.usable;
  const record = (tool: string, outcome: CallOutcomeKind, resultChars: number): CallRecord => ({
    connectionId,
    provider: provider.id,
    tool,
    outcome,
    resultChars,
    durationMs: Math.max(0, deps.now().getTime() - started),
  });
  if (typeof input.tool !== "string") {
    return { answer: { text: "Name the tool, a string.", isError: true }, record: null };
  }
  const lookup = lookupTool(provider, input.tool);
  if (lookup.kind !== "found") {
    // A write is known but not offered; logging it shows what the agent tried.
    return {
      answer: {
        text:
          lookup.kind === "not_offered"
            ? `${input.tool} changes ${provider.name}, and this session may only read. Tell the user what you would change instead.`
            : `${provider.name} has no tool ${input.tool} here. Call connection_tools for the list.`,
        isError: true,
      },
      record: lookup.kind === "not_offered" ? record(input.tool, "refused", 0) : null,
    };
  }
  const tool = lookup.tool;
  if (input.argumentBytes > MAX_ARGUMENT_BYTES) {
    return {
      answer: { text: `The arguments are over ${MAX_ARGUMENT_BYTES} bytes.`, isError: true },
      record: record(tool.name, "refused", 0),
    };
  }
  const checked = tool.check(input.arguments ?? {});
  if (!checked.ok) {
    return {
      answer: { text: `Not called: ${checked.why}`, isError: true },
      record: record(tool.name, "refused", 0),
    };
  }
  const call = () =>
    callVendorTool(deps, input.workspaceId, connectionId, tool.vendorTool, checked.vendorArguments);
  let outcome = await call();
  // A short rate-limit wait is cheaper than the model's own retry; a long one is passed on.
  if (
    outcome.kind === "rate_limited" &&
    outcome.retryAfterSeconds !== null &&
    outcome.retryAfterSeconds <= SHORT_RETRY_SECONDS
  ) {
    await deps.sleep(outcome.retryAfterSeconds * 1000);
    outcome = await call();
  }
  const kind = callOutcomeKind(outcome);
  if (outcome.kind === "result") {
    const labelled = labelledResult(provider, outcome.result);
    return {
      answer: { text: labelled.text, isError: labelled.vendorError },
      record: record(tool.name, labelled.vendorError ? "vendor_error" : "ok", labelled.chars),
    };
  }
  return {
    answer: {
      text: refusalText(provider, outcome),
      isError: true,
    },
    record: record(tool.name, kind, 0),
  };
}
