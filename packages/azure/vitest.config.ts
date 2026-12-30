/// <reference types="vitest" />
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  test: {
    clearMocks: false,
    coverage: {
      enabled: true,
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.spec.ts", "src/index.ts"],
      reporter: ["lcov", "html", "text"]
    },
    // The storage emulator of the CI answers slowly: several tests take 4 to 5 seconds there
    testTimeout: 20000,
    reporters: "verbose",
    include: ["src/**/*.spec.ts"]
  }
});
