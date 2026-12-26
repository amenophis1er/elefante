import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/helpers/build-cli.ts"],
    setupFiles: ["tests/helpers/setup.ts"],
    testTimeout: 20_000, // many tests run a lot of real Git commands
    globals: false,
    passWithNoTests: true,
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/cli.ts", "src/mcp-server.ts", "src/index.ts", "src/auth.ts", "src/import-claude.ts", "src/server.ts", "src/dashboard/**"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
