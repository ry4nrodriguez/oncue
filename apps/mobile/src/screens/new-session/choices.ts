/**
 * What the new-session screen has chosen, and the rules the web's Home
 * applies to it: which harness and model a start names when the person
 * picked none, what moving one does to the other, the branch's words, and
 * what a start sends. Pure, so each rule is tested without a screen. The
 * Worker decides every start again; these only keep the screen from offering
 * what it would refuse.
 */
import {
  BRANCH_REFUSAL_COPY,
  type BranchMode,
  type BranchSummary,
  CHOOSE_REPOSITORY_COPY,
  harnessAsksPermission,
  type SessionConnectionChoice,
  shortModelName,
} from "@oncue/client";
import type { ApprovalMode, ArtifactRef, EffortLevel } from "@oncue/protocol";
import {
  defaultModel,
  type HarnessOption,
  type ModelOption,
  type StartChoices,
} from "../../actions/new-session";
import type { CreateSessionInput } from "../../api/sessions";

/** Where the session works: a new task branch from `name`, or `name` itself. */
export type BranchChoice = {
  /** Null for the repository's default branch. */
  readonly name: string | null;
  readonly mode: BranchMode;
};

/** A new branch from the default branch: what every session did before the choice. */
export const DEFAULT_BRANCH_CHOICE: BranchChoice = { name: null, mode: "new_branch" };

/** Why a branch cannot be worked on directly, as its row says it; null when it can. */
export function workRefusal(branch: BranchSummary): string | null {
  if (branch.default) {
    return "Default branch";
  }
  if (branch.protected) {
    return "Protected";
  }
  return null;
}

/**
 * The choice after the mode moves. Working directly cannot keep a branch the
 * listing shows as the default or protected, so it starts with none chosen.
 */
export function switchMode(
  choice: BranchChoice,
  mode: BranchMode,
  branches: readonly BranchSummary[] | null,
): BranchChoice {
  if (mode !== "existing_branch") {
    return { name: choice.name, mode };
  }
  if (choice.name === null) {
    return { name: null, mode };
  }
  const listed = branches?.find((branch) => branch.name === choice.name);
  return { name: listed !== undefined && workRefusal(listed) !== null ? null : choice.name, mode };
}

/** The branch row's two parts: "New branch" "from main", or "On fix-login". */
export function branchWords(
  choice: BranchChoice,
  defaultBranch: string | null,
): { readonly value: string; readonly detail: string | null } {
  if (choice.mode === "existing_branch") {
    return choice.name === null
      ? { value: "Pick a branch", detail: null }
      : { value: `On ${choice.name}`, detail: null };
  }
  return { value: "New branch", detail: `from ${choice.name ?? defaultBranch ?? "default"}` };
}

/** Whether the row for `branch` is the one chosen; with no name, the default branch for a new one. */
export function isChosenBranch(choice: BranchChoice, branch: BranchSummary): boolean {
  return choice.name === null
    ? branch.default && choice.mode === "new_branch"
    : branch.name === choice.name;
}

/**
 * The harness a start names: the chosen one while it can run, else the first
 * that can, else the first listed.
 */
export function selectedHarness(
  options: readonly HarnessOption[],
  chosenId: string | null,
): HarnessOption | null {
  const chosen = options.find((option) => option.id === chosenId);
  if (chosen !== undefined && chosen.state === "ready") {
    return chosen;
  }
  return options.find((option) => option.state === "ready") ?? options[0] ?? null;
}

/** Whether a harness can run a model; a model of no known provider is left to the Worker. */
export function runs(harness: HarnessOption | null, model: ModelOption): boolean {
  return harness === null || model.provider === null || harness.providers.includes(model.provider);
}

/** A model's key in the lists: its connection and its id. */
export function modelKey(model: Pick<ModelOption, "connectionId" | "modelId">): string {
  return `${model.connectionId}\n${model.modelId}`;
}

/**
 * The model a start names: the chosen one while it is still offered, else
 * the oldest key's recommended model, as Home opens on it.
 */
export function selectedModel(
  models: readonly ModelOption[],
  chosenKey: string | null,
): ModelOption | null {
  return models.find((model) => modelKey(model) === chosenKey) ?? defaultModel(models);
}

/** The models a harness can run, in the Worker's order. */
export function modelsFor(
  models: readonly ModelOption[],
  harness: HarnessOption | null,
): readonly ModelOption[] {
  return models.filter((model) => runs(harness, model));
}

/**
 * The model after a harness is chosen: kept when the harness runs it, else
 * the recommended model of the first key it can run, as the web's chip moves it.
 */
export function modelAfterHarness(
  models: readonly ModelOption[],
  harness: HarnessOption,
  current: ModelOption | null,
): ModelOption | null {
  if (current === null || runs(harness, current)) {
    return current;
  }
  const runnable = modelsFor(models, harness);
  return runnable.find((model) => model.recommended) ?? runnable[0] ?? current;
}

/** The harness after a model is chosen: kept when it runs the model, else the first ready one that can. */
export function harnessAfterModel(
  harnesses: readonly HarnessOption[],
  current: HarnessOption | null,
  model: ModelOption,
): HarnessOption | null {
  if (runs(current, model)) {
    return current;
  }
  return (
    harnesses.find((option) => option.state === "ready" && runs(option, model)) ?? current ?? null
  );
}

/** The effort in force: the one chosen for this model, else the model's default. */
export function effortOf(
  model: ModelOption | null,
  chosen: { readonly key: string; readonly effort: EffortLevel } | null,
): EffortLevel | null {
  if (model === null || model.effort === null) {
    return null;
  }
  if (chosen !== null && chosen.key === modelKey(model) && model.effort.includes(chosen.effort)) {
    return chosen.effort;
  }
  return model.defaultEffort ?? model.effort[0] ?? null;
}

const EFFORT_WORDS: Readonly<Record<EffortLevel, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "X-High",
  max: "Max",
};

export function effortWord(level: EffortLevel): string {
  return EFFORT_WORDS[level];
}

/** The agent row's quiet part: "Opus 5.5 · High". */
export function agentDetail(model: ModelOption | null, effort: EffortLevel | null): string | null {
  if (model === null) {
    return null;
  }
  const name = shortModelName(model.name);
  return effort === null ? name : `${name} · ${effortWord(effort)}`;
}

/** The shared rule and words (`@oncue/client`'s approvals), under the names this screen uses. */
export { harnessAsksPermission, MODE_CHOICES, type ModeChoice, modeChoice } from "@oncue/client";

/** What the screen holds when Send is tapped. */
export type Draft = {
  readonly text: string;
  readonly repositoryId: string | null;
  readonly branch: BranchChoice;
  readonly harness: HarnessOption | null;
  readonly model: ModelOption | null;
  readonly effort: EffortLevel | null;
  /** The approval mode in force; only "session" rides the request. */
  readonly approvalMode: ApprovalMode | null;
  readonly attachments: readonly ArtifactRef[];
  /** The outside connections turned on for the session. */
  readonly connections: readonly SessionConnectionChoice[];
};

/**
 * Why Send cannot go yet, in words, or null. A workspace with repositories
 * needs one named, and working directly needs a branch named, as on the web.
 */
export function draftProblem(draft: Draft, choices: StartChoices | null): string | null {
  if (draft.text.trim().length === 0) {
    return "Write what the agent should do.";
  }
  if (draft.repositoryId === null && (choices?.repositories.length ?? 0) > 0) {
    return CHOOSE_REPOSITORY_COPY;
  }
  if (draft.repositoryId !== null && draft.branch.mode === "existing_branch") {
    return draft.branch.name === null ? BRANCH_REFUSAL_COPY.default : null;
  }
  return null;
}

/**
 * The start's fields, as the web's Home sends them: the harness only when the
 * deployment enables more than one, the default branch and a new task branch
 * left out, "Allow for this session" only for a harness that asks, and the
 * connections only when one is on.
 */
export function startInputOf(
  draft: Draft,
  enabledRuntimes: number,
): Omit<CreateSessionInput, "commandId"> {
  const runtime = enabledRuntimes > 1 && draft.harness !== null ? draft.harness.id : undefined;
  const asks = harnessAsksPermission(draft.harness?.id ?? null);
  return {
    text: draft.text,
    ...(draft.model === null
      ? {}
      : {
          modelConnectionId: draft.model.connectionId,
          modelId: draft.model.modelId,
          effort: draft.effort,
        }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(draft.repositoryId === null ? {} : { repositoryConnectionId: draft.repositoryId }),
    ...(draft.repositoryId === null || draft.branch.name === null
      ? {}
      : { branch: draft.branch.name }),
    ...(draft.repositoryId === null || draft.branch.mode === "new_branch"
      ? {}
      : { branchMode: draft.branch.mode }),
    attachments: draft.attachments,
    ...(asks && draft.approvalMode === "session" ? { approvalMode: "session" as const } : {}),
    ...(draft.connections.length === 0 ? {} : { connections: draft.connections }),
  };
}
