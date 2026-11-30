import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "./src") },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // DB-backed suites each open their own sqlite file; under full parallel
    // load a few exceed the 5s default and fail with a timeout rather than an
    // assertion. 15s removes that noise without hiding a real hang.
    testTimeout: 15000,
  },
});