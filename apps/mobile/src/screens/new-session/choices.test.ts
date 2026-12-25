import { describe, expect, it } from "@jest/globals";
import type { BranchSummary } from "@oncue/client";
import type { HarnessOption, ModelOption } from "../../actions/new-session";
import {
  agentDetail,
  branchWords,
  DEFAULT_BRANCH_CHOICE,
  type Draft,
  draftProblem,
  effortOf,
  harnessAfterModel,
  harnessAsksPermission,
  isChosenBranch,
  modelAfterHarness,
  modelKey,
  modelsFor,
  selectedHarness,
  selectedModel,
  startInputOf,
  switchMode,
  workRefusal,
} from "./choices";

const OPENCODE: HarnessOption = {
  id: "opencode",
  name: "OpenCode",
  providers: ["anthropic", "openai"],
  state: "ready",
};
const CLAUDE: HarnessOption = {
  id: "claude",
  name: "Claude Code",
  providers: ["anthropic"],
  state: "ready",
};
const CODEX: HarnessOption = { id: "codex", name: "Codex", providers: ["openai"], state: "ready" };
const PI_OFF: HarnessOption = {
  id: "pi",
  name: "Pi",
  providers: ["anthropic"],
  state: "needs_key",
};

const OPUS: ModelOption = {
  connectionId: "mc_a",
  provider: "anthropic",
  modelId: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  effort: ["low", "medium", "high"],
  defaultEffort: "high",
  recommended: true,
};
const SONNET: ModelOption = {
  ...OPUS,
  modelId: "claude-sonnet-5-5",
  name: "Claude Sonnet 5.5",
  recommended: false,
};
const GPT: ModelOption = {
  connectionId: "mc_o",
  provider: "openai",
  modelId: "gpt-6-sol",
  name: "GPT-6 Sol",
  effort: null,
  defaultEffort: null,
  recommended: true,
};

const MAIN: BranchSummary = { name: "main", protected: false, default: true };
const RELEASE: BranchSummary = { name: "release/2.4", protected: true, default: false };
const FEATURE: BranchSummary = { name: "feature", protected: false, default: false };

describe("the branch", () => {
  it("names a new branch from the default until a listing says its name, and a branch worked on directly", () => {
    expect(branchWords(DEFAULT_BRANCH_CHOICE, null)).toEqual({
      value: "New branch",
      detail: "from default",
    });
    expect(branchWords(DEFAULT_BRANCH_CHOICE, "main").detail).toBe("from main");
    expect(branchWords({ name: "feature", mode: "new_branch" }, "main").detail).toBe(
      "from feature",
    );
    expect(branchWords({ name: "feature", mode: "existing_branch" }, "main").value).toBe(
      "On feature",
    );
    expect(branchWords({ name: null, mode: "existing_branch" }, "main").value).toBe(
      "Pick a branch",
    );
  });

  it("refuses the default and protected branches for working directly", () => {
    expect(workRefusal(MAIN)).toBe("Default branch");
    expect(workRefusal(RELEASE)).toBe("Protected");
    expect(workRefusal(FEATURE)).toBeNull();
  });

  it("drops a refused branch when switching to work directly, and keeps any branch for a new one", () => {
    const listed = [MAIN, RELEASE, FEATURE];
    expect(
      switchMode({ name: "release/2.4", mode: "new_branch" }, "existing_branch", listed),
    ).toEqual({ name: null, mode: "existing_branch" });
    expect(switchMode({ name: "feature", mode: "new_branch" }, "existing_branch", listed)).toEqual({
      name: "feature",
      mode: "existing_branch",
    });
    expect(switchMode({ name: null, mode: "new_branch" }, "existing_branch", null).name).toBeNull();
    expect(switchMode({ name: "feature", mode: "existing_branch" }, "new_branch", listed)).toEqual({
      name: "feature",
      mode: "new_branch",
    });
  });

  it("checks the default branch for a new branch with none named, and nothing for working directly", () => {
    expect(isChosenBranch(DEFAULT_BRANCH_CHOICE, MAIN)).toBe(true);
    expect(isChosenBranch({ name: null, mode: "existing_branch" }, MAIN)).toBe(false);
    expect(isChosenBranch({ name: "feature", mode: "existing_branch" }, FEATURE)).toBe(true);
  });
});

describe("the agent", () => {
  it("opens on the chosen harness while it is ready, else the first ready one", () => {
    expect(selectedHarness([PI_OFF, CLAUDE, OPENCODE], null)?.id).toBe("claude");
    expect(selectedHarness([PI_OFF, CLAUDE, OPENCODE], "opencode")?.id).toBe("opencode");
    expect(selectedHarness([PI_OFF, CLAUDE], "pi")?.id).toBe("claude");
    expect(selectedHarness([PI_OFF], null)?.id).toBe("pi");
    expect(selectedHarness([], null)).toBeNull();
  });

  it("opens on the chosen model while it is offered, else the oldest key's recommended one", () => {
    const models = [GPT, SONNET, OPUS];
    expect(selectedModel(models, null)?.modelId).toBe(OPUS.modelId);
    expect(selectedModel(models, modelKey(GPT))?.modelId).toBe(GPT.modelId);
    expect(selectedModel(models, "gone\nmodel")?.modelId).toBe(OPUS.modelId);
  });

  it("moves the model when a harness cannot run it, and the harness when a model needs another", () => {
    const models = [GPT, SONNET, OPUS];
    expect(modelsFor(models, CODEX)).toEqual([GPT]);
    expect(modelAfterHarness(models, CODEX, OPUS)?.modelId).toBe(GPT.modelId);
    expect(modelAfterHarness(models, OPENCODE, OPUS)).toBe(OPUS);
    expect(modelAfterHarness(models, CLAUDE, null)).toBeNull();
    expect(harnessAfterModel([CLAUDE, CODEX], CLAUDE, GPT)?.id).toBe("codex");
    expect(harnessAfterModel([CLAUDE, OPENCODE], OPENCODE, GPT)?.id).toBe("opencode");
  });

  it("keeps an effort with its model and falls back to the model's default", () => {
    expect(effortOf(OPUS, null)).toBe("high");
    expect(effortOf(OPUS, { key: modelKey(OPUS), effort: "low" })).toBe("low");
    expect(effortOf(SONNET, { key: modelKey(OPUS), effort: "low" })).toBe("high");
    expect(effortOf(GPT, null)).toBeNull();
    expect(effortOf(null, null)).toBeNull();
    expect(agentDetail(OPUS, "high")).toBe("Opus 5.5 · High");
    expect(agentDetail(GPT, null)).toBe("GPT-6 Sol");
    expect(agentDetail(null, null)).toBeNull();
  });

  it("runs a Google model on a harness that carries Google, at its minimal level", () => {
    const lite: ModelOption = {
      connectionId: "mc_g",
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      name: "Gemini 3.5 Flash-Lite",
      effort: ["minimal", "low", "medium", "high"],
      defaultEffort: "minimal",
      recommended: true,
    };
    const wide: HarnessOption = { ...OPENCODE, providers: ["anthropic", "openai", "google"] };
    expect(modelsFor([OPUS, lite], wide)).toEqual([OPUS, lite]);
    expect(modelsFor([OPUS, lite], CLAUDE)).toEqual([OPUS]);
    expect(harnessAfterModel([CLAUDE, wide], CLAUDE, lite)?.id).toBe("opencode");
    expect(effortOf(lite, null)).toBe("minimal");
    expect(agentDetail(lite, "minimal")).toBe("Gemini 3.5 Flash-Lite · Minimal");
  });

  it("offers the approvals choice only for harnesses whose own gate asks", () => {
    expect(harnessAsksPermission("opencode")).toBe(true);
    expect(harnessAsksPermission("claude")).toBe(true);
    expect(harnessAsksPermission("codex")).toBe(false);
    expect(harnessAsksPermission(null)).toBe(true);
  });
});

const DRAFT: Draft = {
  text: "Add a retry helper",
  repositoryId: "rc_1",
  branch: DEFAULT_BRANCH_CHOICE,
  harness: OPENCODE,
  model: OPUS,
  effort: "high",
  approvalMode: "ask",
  attachments: [],
  connections: [],
};

describe("what a start sends", () => {
  it("needs words, a repository when there are any, and a branch to work on directly", () => {
    const choices = {
      repositories: [{ id: "rc_1", fullName: "acme/api" }],
      models: [],
      harnesses: [],
    };
    expect(draftProblem({ ...DRAFT, text: "  " }, choices)).toContain("Write");
    expect(draftProblem({ ...DRAFT, repositoryId: null }, choices)).toContain(
      "Choose a repository",
    );
    expect(
      draftProblem({ ...DRAFT, repositoryId: null }, { ...choices, repositories: [] }),
    ).toBeNull();
    expect(
      draftProblem({ ...DRAFT, branch: { name: null, mode: "existing_branch" } }, choices),
    ).toContain("default branch");
    expect(draftProblem(DRAFT, choices)).toBeNull();
  });

  it("leaves out the default branch, a new branch, one harness, and an approval mode that is not this session's", () => {
    expect(startInputOf(DRAFT, 1)).toEqual({
      text: DRAFT.text,
      modelConnectionId: "mc_a",
      modelId: OPUS.modelId,
      effort: "high",
      repositoryConnectionId: "rc_1",
      attachments: [],
    });
  });

  it("names the harness, the branch, its mode, and this session's approvals when chosen", () => {
    const input = startInputOf(
      {
        ...DRAFT,
        branch: { name: "feature", mode: "existing_branch" },
        approvalMode: "session",
        model: GPT,
        effort: null,
      },
      3,
    );
    expect(input).toMatchObject({
      runtime: "opencode",
      branch: "feature",
      branchMode: "existing_branch",
      approvalMode: "session",
      effort: null,
    });
    // A harness that never asks gets no approval mode.
    expect(
      startInputOf({ ...DRAFT, harness: CODEX, approvalMode: "session" }, 3).approvalMode,
    ).toBeUndefined();
    // With no repository there is no branch to name.
    expect(
      startInputOf(
        { ...DRAFT, repositoryId: null, branch: { name: "x", mode: "existing_branch" } },
        1,
      ),
    ).not.toHaveProperty("branch");
  });

  it("carries the connections turned on, and leaves the field out with none", () => {
    expect(startInputOf(DRAFT, 1)).not.toHaveProperty("connections");
    expect(
      startInputOf({ ...DRAFT, connections: [{ connectionId: "tc_1", access: "read" }] }, 1)
        .connections,
    ).toEqual([{ connectionId: "tc_1", access: "read" }]);
  });
});
