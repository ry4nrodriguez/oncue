/**
 * An ACP agent's permission requests in OnCue's terms (record 09): the ask the
 * reducer classifies, its category, and which of the agent's options answers
 * the user's choice. Pure.
 *
 * A request carries the tool call it holds, with the call's kind and the paths
 * it touches, so a file tool on a secret file or outside the work tree is
 * named as such; anything else asks the user as `other_request`. The bridge
 * only ever picks a "once" option: an "always" option would save a rule the
 * next call is allowed under without a card.
 */

import {
  type ClassifyContext,
  classifyOtherAsk,
  type HarnessAsk,
  isInside,
  isSecretFilePath,
} from "../ask-category";
import type { ClassifiedAsk } from "../permissions";
import type { ToolCategory } from "../runtime";

/** ACP's tool kinds (`ToolKind`) in OnCue's categories. `think`, `switch_mode` and `other` are "other". */
export const ACP_KIND_CATEGORY: Readonly<Record<string, ToolCategory>> = {
  read: "file_read",
  edit: "file_write",
  delete: "file_write",
  move: "file_write",
  search: "search",
  execute: "shell",
  fetch: "web",
};

/** The kinds whose locations are files the call reads or changes. */
const FILE_KINDS: ReadonlySet<string> = new Set(["read", "edit", "delete", "move", "search"]);

/** A kind's category; a name that is not one of ACP's kinds, `constructor` included, is "other". */
export function kindCategory(kind: string): ToolCategory {
  return Object.hasOwn(ACP_KIND_CATEGORY, kind)
    ? (ACP_KIND_CATEGORY[kind] as ToolCategory)
    : "other";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The paths a tool call names (`locations[].path`), in order, without repeats. */
export function locationPaths(toolCall: Record<string, unknown>): readonly string[] {
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
  const paths: string[] = [];
  for (const location of locations) {
    const path = text(asRecord(location)?.path);
    if (path !== null && !paths.includes(path)) {
      paths.push(path);
    }
  }
  return paths;
}

/**
 * The tool a call is shown and classified under: its name where the agent
 * gives one, its kind otherwise.
 */
export function acpToolName(toolCall: Record<string, unknown>): string {
  return text(toolCall.name) ?? text(toolCall.kind) ?? "tool";
}

/**
 * A file tool on a secret file, then one outside the work tree; anything else
 * is `other_request`, which always asks.
 */
export function classifyAcpAsk(ask: HarnessAsk, ctx: ClassifyContext): ClassifiedAsk {
  const kind = text(ask.metadata.kind);
  if (kind !== null && FILE_KINDS.has(kind)) {
    const toolCategory = kindCategory(kind);
    const secret = ask.patterns.find(isSecretFilePath);
    if (secret !== undefined) {
      return { category: "secret_file", resource: secret, toolCategory };
    }
    const outside = ask.patterns.filter((path) => !isInside(path, ctx.cwd));
    if (outside.length > 0) {
      return { category: "outside_project", resource: outside.join(", "), toolCategory };
    }
  }
  return classifyOtherAsk(ask, ctx);
}

export type PermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/**
 * The agent's option for the user's answer: its `allow_once` for "once" and
 * its `reject_once` for "reject". Where it offers no such option the request
 * is cancelled, which the agent treats as not allowed.
 */
export function permissionOutcome(options: unknown, reply: "once" | "reject"): PermissionOutcome {
  const wanted = reply === "once" ? "allow_once" : "reject_once";
  for (const option of Array.isArray(options) ? options : []) {
    const record = asRecord(option);
    const optionId = text(record?.optionId);
    if (record?.kind === wanted && optionId !== null) {
      return { outcome: "selected", optionId };
    }
  }
  return { outcome: "cancelled" };
}
