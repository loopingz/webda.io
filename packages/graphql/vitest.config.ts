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
      exclude: ["src/**/*.spec.ts", "src/index.ts"],
      reporter: ["lcov", "html", "text"]
    },
    reporters: "verbose",
    include: ["src/**/*.spec.ts"],
    exclude: ["node_modules/**"],
    // filters.spec.ts builds an application then starts it many times, slow on a loaded machine
    testTimeout: 60000,
    hookTimeout: 180000,
    // graphql-http and graphql-ws must share the ESM build of graphql with the sources (two builds of graphql
    // refuse each other's schemas: "from another module or realm")
    server: { deps: { inline: [/graphql-http/, /graphql-ws/] } }
  }
});
