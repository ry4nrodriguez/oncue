import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // `src` tests run with no DOM, as the package's code must. `test` holds
    // the source guard, which reads files, and the hook tests, which render
    // under jsdom by their own `@vitest-environment` line.
    include: ["src/**/*.test.ts", "test/**/*.test.{ts,tsx}"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/testing/**"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
