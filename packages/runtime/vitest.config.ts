/// <reference types="vitest" />

import { defineConfig } from "vite";
import { configDefaults } from "vitest/config";

// Still written for @testdeck/mocha and Webda 3: remove a spec from this list when it is migrated to @webda/test
const NOT_MIGRATED = [
  "src/models/binarymodel.spec.ts",
  "src/services/cluster.spec.ts",
  "src/services/echo.spec.ts",
  "src/services/proxy.spec.ts",
  "src/services/version.spec.ts",
  "src/utils/iterators.spec.ts"
];

export default defineConfig({
  clearScreen: false,
  test: {
    allowOnly: true,
    coverage: {
      enabled: true,
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.spec.ts", "src/index.ts"],
      reporter: ["lcov", "html", "text"]
    },
    reporters: "verbose",
    include: ["src/**/*.spec.ts"],
    exclude: [...configDefaults.exclude, ...NOT_MIGRATED]
  }
});
