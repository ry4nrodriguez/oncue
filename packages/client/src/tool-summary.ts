/**
 * A tool call in a few words: a verb and what it acted on, such as "Ran pnpm
 * test" or "Edited src/app.ts". Each harness names its inputs differently, so
 * the target is read from whichever of the known fields the call carries; a
 * call with none of them keeps the title its harness wrote.
 */
import type { PayloadOf, ToolView } from "@oncue/protocol";

export type ToolCategory = PayloadOf<"tool.requested">["category"];
export type ToolFailureCategory = PayloadOf<"tool.failed">["category"];

// A declined or expired approval never reaches `tool.failed`, so its failure
// is read from the approval rather than from `failure`.
const APPROVAL_DENIAL: Record<"rejected" | "expired", ToolFailureCategory> = {
  rejected: "approval_rejected",
  expired: "approval_expired",
};

export function toolFailureCategory(
  tool: Pick<ToolView, "failure" | "approval">,
): ToolFailureCategory | null {
  if (tool.failure !== null) {
    return tool.failure.category;
  }
  const approval = tool.approval?.state;
  if (approval === "rejected" || approval === "expired") {
    return APPROVAL_DENIAL[approval];
  }
  return null;
}

export type ToolSummary = {
  /** `null` when the target already reads as a sentence, or the call never ran. */
  readonly verb: string | null;
  readonly target: string;
  /** How the target is drawn: a command in monospace, a path with its directory dimmed, or plain words. */
  readonly kind: "command" | "path" | "text";
};

type Rec = Readonly<Record<string, unknown>>;

/** The sandbox's working directory; a path under it is shown from the repository's root. */
const WORKSPACE_PREFIX = "/workspace/";

/** A file header in the patch format some harnesses edit with. */
const PATCH_FILE_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

export function inputRecord(input: unknown): Rec | null {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Rec)
    : null;
}

/** The first of `keys` that holds a non-empty string. */
export function textField(record: Rec | null, ...keys: readonly string[]): string | null {
  if (record === null) {
    return null;
  }
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

/** A path as the reader knows it: from the repository's root, not the sandbox's. */
export function displayPath(path: string): string {
  return path.startsWith(WORKSPACE_PREFIX) ? path.slice(WORKSPACE_PREFIX.length) : path;
}

/** The command a shell call ran, where its input says. */
export function commandOf(tool: Pick<ToolView, "input">): string | null {
  const input = inputRecord(tool.input);
  const command = input?.command ?? input?.cmd;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return command.length === 0 ? null : command.join(" ");
  }
  return textField(input, "command", "cmd");
}

/** The file a call read or wrote, where its input says. */
export function pathOf(tool: Pick<ToolView, "input">): string | null {
  const input = inputRecord(tool.input);
  const path = textField(input, "file_path", "filePath", "path", "notebook_path");
  if (path !== null) {
    return displayPath(path);
  }
  // A patch names its files in its own headers; some harnesses send only the list.
  const patch = textField(input, "patchText", "patch", "input");
  const named = Array.isArray(input?.paths)
    ? input.paths.filter((item): item is string => typeof item === "string")
    : patch === null
      ? []
      : [...patch.matchAll(PATCH_FILE_HEADER)].map((match) => (match[1] ?? "").trim());
  const first = named[0];
  if (first === undefined || first.length === 0) {
    return null;
  }
  return named.length === 1
    ? displayPath(first)
    : `${displayPath(first)} and ${named.length - 1} more`;
}

/** Whether the call has ended, well or badly. */
function settled(tool: ToolView): boolean {
  return (
    tool.result !== null ||
    tool.failure !== null ||
    tool.state === "output-available" ||
    tool.state === "output-error" ||
    tool.state === "output-denied"
  );
}

const RUN_VERBS = ["Ran", "Running"] as const;

/** The verb for a call that ended and for one under way; `null` for a category the title speaks for. */
const VERBS: Record<ToolCategory, readonly [done: string, doing: string] | null> = {
  shell: RUN_VERBS,
  git_local: RUN_VERBS,
  git_remote: RUN_VERBS,
  verification: RUN_VERBS,
  file_read: ["Read", "Reading"],
  file_write: ["Edited", "Editing"],
  search: ["Searched for", "Searching for"],
  web: ["Fetched", "Fetching"],
  browser: ["Opened", "Opening"],
  artifact: null,
  policy_propose: null,
  other: null,
};

const WRITE_VERBS = ["Wrote", "Writing"] as const;
const LIST_VERBS = ["Listed", "Listing"] as const;
const WEB_SEARCH_VERBS = ["Searched the web for", "Searching the web for"] as const;

/** A whole-file write carries the file's content and nothing to replace. */
function isWholeFileWrite(input: Rec | null): boolean {
  return (
    typeof input?.content === "string" &&
    textField(input, "old_string", "oldString", "oldText") === null &&
    !Array.isArray(input.edits)
  );
}

/** What the call acted on and the verb pair that goes with it, or `null` when the input does not say. */
function targetOf(
  tool: ToolView,
): { verbs: readonly [string, string]; target: string; kind: ToolSummary["kind"] } | null {
  const verbs = VERBS[tool.category];
  if (verbs === null) {
    return null;
  }
  const input = inputRecord(tool.input);
  switch (tool.category) {
    case "shell":
    case "git_local":
    case "git_remote":
    case "verification": {
      const command = commandOf(tool);
      return command === null ? null : { verbs, target: command, kind: "command" };
    }
    case "file_read": {
      const path = pathOf(tool);
      return path === null ? null : { verbs, target: path, kind: "path" };
    }
    case "file_write": {
      const path = pathOf(tool);
      if (path === null) {
        return null;
      }
      return { verbs: isWholeFileWrite(input) ? WRITE_VERBS : verbs, target: path, kind: "path" };
    }
    case "search": {
      const pattern = textField(input, "pattern", "query");
      if (pattern !== null) {
        return { verbs, target: pattern, kind: "command" };
      }
      const path = pathOf(tool);
      return path === null ? null : { verbs: LIST_VERBS, target: path, kind: "path" };
    }
    case "web":
    case "browser": {
      const url = textField(input, "url");
      if (url !== null) {
        return { verbs, target: url, kind: "text" };
      }
      const query = tool.category === "web" ? textField(input, "query") : null;
      return query === null ? null : { verbs: WEB_SEARCH_VERBS, target: query, kind: "text" };
    }
    default:
      return null;
  }
}

/**
 * OnCue's own tools, by the name each harness gives them (`run_checks`,
 * `oncue_run_checks`, `mcp__oncue__run_checks`): the verb pair and what follows it.
 */
const ONCUE_TOOLS: readonly {
  readonly name: string;
  readonly verbs: readonly [done: string, doing: string];
  readonly target: (input: Rec | null) => string;
}[] = [
  { name: "run_checks", verbs: RUN_VERBS, target: () => "the repository's checks" },
  {
    name: "git_commit",
    verbs: ["Committed", "Committing"],
    target: (input) => firstLine(textField(input, "message") ?? "the work so far"),
  },
  {
    name: "git_push",
    verbs: ["Asked to", "Asking to"],
    target: (input) =>
      input?.openPullRequest === true ? "push and open a draft pull request" : "push",
  },
  {
    name: "preview_start",
    verbs: ["Started", "Starting"],
    target: (input) =>
      typeof input?.port === "number" ? `the preview on port ${input.port}` : "the preview",
  },
  {
    name: "pull_request_describe",
    verbs: ["Described", "Describing"],
    target: () => "the pull request",
  },
  {
    name: "connection_tools",
    verbs: ["Listed", "Listing"],
    target: () => "the session's outside connections",
  },
  {
    // Only the tool's own name is shown: the connection's id means nothing to a person.
    name: "connection_call",
    verbs: ["Used", "Using"],
    target: (input) => {
      const tool = textField(input, "tool");
      return tool === null ? "an outside connection" : `${tool} on an outside connection`;
    },
  },
];

function oncueToolOf(tool: ToolView) {
  return ONCUE_TOOLS.find(
    (entry) => tool.runtimeName === entry.name || tool.runtimeName.endsWith(`_${entry.name}`),
  );
}

export function summarizeTool(tool: ToolView): ToolSummary {
  const own = oncueToolOf(tool);
  if (own !== undefined) {
    return {
      verb: own.verbs[settled(tool) ? 0 : 1],
      target: own.target(inputRecord(tool.input)),
      kind: "text",
    };
  }
  const found = targetOf(tool);
  if (found === null) {
    return { verb: null, target: tool.title, kind: "text" };
  }
  // A call that was refused never ran, so it gets no verb, only what it asked for.
  const failure = toolFailureCategory(tool);
  const refused =
    failure === "denied_by_policy" ||
    failure === "approval_rejected" ||
    failure === "approval_expired";
  if (refused) {
    return { verb: null, target: found.target, kind: found.kind };
  }
  return {
    verb: found.verbs[settled(tool) ? 0 : 1],
    target: found.target,
    kind: found.kind,
  };
}

/** The first line of a command, with a mark when more follow. */
export function firstLine(text: string): string {
  const lines = text.trim().split("\n");
  const first = lines[0] ?? "";
  return lines.length > 1 ? `${first} …` : first;
}

/** The summary as plain words, for a headline or an accessible name. */
export function toolLine(tool: ToolView): string {
  const summary = summarizeTool(tool);
  const target = firstLine(summary.target);
  return summary.verb === null ? target : `${summary.verb} ${target}`;
}
