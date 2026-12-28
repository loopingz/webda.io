import { defineConfig } from "vite";

export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    include: ["test/**/*.ts"],
    // Playwright specs run through `pnpm test:e2e`
    exclude: ["test/e2e/**", "node_modules/**"],
    // graphql-http must share the build of graphql the application loads: two builds refuse each other's schemas
    server: { deps: { inline: [/graphql-http/, /graphql-ws/] } }
  }
});
