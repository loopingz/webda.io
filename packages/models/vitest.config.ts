/// <reference types="vitest" />

import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  test: {
    allowOnly: true,
    coverage: {
      enabled: true,
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.spec.ts", "src/**/*.typecheck.ts"],
      reporter: ["lcov", "html", "text"]
    },
    testTransformMode: {
      web: ["./esbuild.webda.ts"]
    },
    setupFiles: ["../../vitest.chdir.mts"],
    reporters: "verbose",
    include: ["src/**/*.spec.ts"]
  }
});
