import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "e2e/tier1/**/*.test.ts",
      "e2e/tier2/**/*.test.ts",
      "e2e/tier3/**/*.test.ts",
      "e2e/tier4/**/*.test.ts",
    ],
    passWithNoTests: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
