import { defineConfig } from "vitest/config";

const oneHundredPercent = {
  branches: 100,
  functions: 100,
  lines: 100,
  statements: 100,
};

export default defineConfig({
  test: {
    // The annotation picker's tests run in jsdom (`annotate/`), named per file.
    include: ["src/**/*.test.ts", "annotate/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts", "annotate/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "annotate/**/*.test.ts", "annotate/main.ts"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
        // Record 23 puts secret redaction and credential handling at complete
        // branch coverage. These files run inside the sandbox and hold, write,
        // or scrub development secrets and the supervisor's privileged verbs.
        "src/redaction.ts": oneHundredPercent,
        "src/secrets.ts": oneHundredPercent,
        "src/secret-names.ts": oneHundredPercent,
        "src/supervisor-protocol.ts": oneHundredPercent,
        // The live preview's gate: who may reach the app through the public
        // tunnel, and what passes between them (record 09, "Previews").
        "src/preview-access.ts": oneHundredPercent,
        "src/preview-gate.ts": oneHundredPercent,
        "src/preview-splice.ts": { branches: 100, lines: 100, statements: 95, functions: 90 },
        "src/preview-relay.ts": { branches: 100, lines: 100, statements: 95, functions: 85 },
        // Which loopback callers the tool server and the model relay serve.
        "src/loopback-guard.ts": oneHundredPercent,
        // Which page bodies the relay changes, and how.
        "src/preview-inject.ts": oneHundredPercent,
        // What the picker accepts from OnCue's page.
        "annotate/core.ts": { branches: 95, lines: 100, statements: 100, functions: 100 },
        "src/checkpoint.ts": oneHundredPercent,
        // What a commit says about who wrote it, judged before it reaches git.
        "src/commit-identity.ts": oneHundredPercent,
        // Which conversation an event belongs to, and the subagent limit, are
        // state-transition logic that decides what reaches the primary turn.
        "src/subagents.ts": oneHundredPercent,
        // The harness's permission asks: what is forwarded, and how it is answered.
        "src/permissions.ts": oneHundredPercent,
        "src/ask-category.ts": oneHundredPercent,
        // The question a harness waits on: one at a time, ended with its run.
        "src/questions.ts": oneHundredPercent,
        // An ACP agent's permission requests, the options answering them, the
        // framing every request is bounded by, and how an ACP harness starts.
        "src/acp/asks.ts": oneHundredPercent,
        "src/acp/rpc.ts": oneHundredPercent,
        "src/acp/plan.ts": oneHundredPercent,
        // The agent's browser: which addresses it may reach, what the host may
        // answer, what the model is sent, and the one host a session holds.
        "src/browser-gate.ts": oneHundredPercent,
        "src/browser-wire.ts": oneHundredPercent,
        "src/browser-tool.ts": oneHundredPercent,
        "src/browser-session.ts": oneHundredPercent,
      },
    },
  },
});
