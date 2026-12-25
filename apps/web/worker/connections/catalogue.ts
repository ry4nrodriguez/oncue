/**
 * OnCue's own list of outside tools, per provider (record 06, "Tool
 * connections"). The model sees only these names, descriptions, and schemas;
 * no text from the vendor reaches the tool list, so a changed vendor
 * description cannot instruct the model. OnCue decides each tool's kind, since
 * a server's own annotations are not trusted.
 *
 * Anything not on a provider's list is refused here, whatever the sandbox
 * sends, and each tool's arguments are checked strictly before they are
 * mapped onto the vendor's.
 */

import type { UntrustedSource } from "../session/untrusted-block";
import { NOTION_PROVIDER } from "./providers/notion";

/** `read` changes nothing outside. `write` is listed for later stages and is never offered yet. */
export type ToolKind = "read" | "write";

export type ArgumentCheck =
  | { readonly ok: true; readonly vendorArguments: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly why: string };

/** A JSON Schema object as the harness is shown it. Strict: no extra properties. */
export interface ToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export interface CatalogueTool {
  /** OnCue's name, what the agent calls. */
  readonly name: string;
  /** The vendor's tool this one calls. Never shown to the model. */
  readonly vendorTool: string;
  readonly kind: ToolKind;
  /** OnCue's own one line. */
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
  /** Strict check of what the agent sent, mapped onto the vendor's arguments. */
  readonly check: (args: unknown) => ArgumentCheck;
}

export interface ProviderEntry {
  readonly id: string;
  readonly name: string;
  /** The MCP endpoint, which is also the OAuth `resource`. */
  readonly resource: string;
  /** The issuer OnCue expects; the vendor's metadata must name exactly this. */
  readonly issuer: string;
  /** Every host the vendor's endpoints may sit on. Anything else is refused. */
  readonly allowedHosts: readonly string[];
  /** The longest a grant lives after sign-in, whatever refreshes happen; null when unknown. */
  readonly maxGrantDays: number | null;
  /** Where a person removes OnCue's access on the vendor's side, in words. */
  readonly removeAccessHint: string;
  /** A short line for Settings. */
  readonly blurb: string;
  /** What the markers around this provider's text in a session call it. */
  readonly untrustedSource: UntrustedSource;
  readonly tools: readonly CatalogueTool[];
}

export const PROVIDERS: Readonly<Record<string, ProviderEntry>> = {
  [NOTION_PROVIDER.id]: NOTION_PROVIDER,
};

/** The provider, or null for an id OnCue does not know. */
export function providerById(id: string): ProviderEntry | null {
  return Object.hasOwn(PROVIDERS, id) ? (PROVIDERS[id] as ProviderEntry) : null;
}

/**
 * The providers this deployment turned on with `ONCUE_CONNECTIONS`, a
 * comma-separated list of ids. Unset or empty means connections are off.
 * Unknown ids are ignored rather than fatal, so a typo cannot stop the Worker.
 */
export function enabledProviders(setting: string | undefined): readonly ProviderEntry[] {
  if (setting === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const enabled: ProviderEntry[] = [];
  for (const raw of setting.split(",")) {
    const provider = providerById(raw.trim());
    if (provider !== null && !seen.has(provider.id)) {
      seen.add(provider.id);
      enabled.push(provider);
    }
  }
  return enabled;
}

/** The latest a grant made at `at` can last, for a vendor that limits it. */
export function grantExpiry(provider: ProviderEntry, at: Date): string | null {
  return provider.maxGrantDays === null
    ? null
    : new Date(at.getTime() + provider.maxGrantDays * 86_400_000).toISOString();
}

export function isProviderEnabled(setting: string | undefined, id: string): boolean {
  return enabledProviders(setting).some((provider) => provider.id === id);
}

/** The tools a session may use today: reads only, until the approval stages land. */
export function offeredTools(provider: ProviderEntry): readonly CatalogueTool[] {
  return provider.tools.filter((tool) => tool.kind === "read");
}

export type ToolLookup =
  | { readonly kind: "found"; readonly tool: CatalogueTool }
  | { readonly kind: "not_offered" }
  | { readonly kind: "unknown" };

/** A write tool is known but not offered; any other name is unknown. Both are refused. */
export function lookupTool(provider: ProviderEntry, name: string): ToolLookup {
  const tool = provider.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    return { kind: "unknown" };
  }
  return tool.kind === "read" ? { kind: "found", tool } : { kind: "not_offered" };
}
