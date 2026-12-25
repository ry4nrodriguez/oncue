import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      // Every price and count a session is charged passes here.
      thresholds: { lines: 100, functions: 100, branches: 100, statements: 100 },
    },
  },
});
