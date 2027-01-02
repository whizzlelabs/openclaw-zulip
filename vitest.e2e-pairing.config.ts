import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["e2e/pairing.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    fileParallelism: false,
    testTimeout: 360_000,
    hookTimeout: 30_000,
  },
});
