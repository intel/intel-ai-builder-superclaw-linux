import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // Allow time for tests that start Python, tsx, or Bun, including cold dependency resolution.
    testTimeout: 60_000,
  },
});
