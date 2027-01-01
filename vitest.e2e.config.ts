import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["e2e/**/*.test.ts"],
    exclude: ["e2e/**/*.unit.test.ts", "e2e/pairing.test.ts", "**/node_modules/**", "**/dist/**"],
    fileParallelism: false,
    testTimeout: 150_000,
    hookTimeout: 30_000,
  },
});
