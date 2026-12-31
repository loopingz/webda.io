import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Packages whose sources can be executed directly by Vitest without a prior `webdac` content-mapper pass.
 * Excludes compiler/bundler plugins (`compiler`, `content-mapper`, `eslint-plugin`, `debug-ui`) that load
 * their own runtime artifacts or run outside standard TS transforms.
 */
const EXCLUDED_FROM_SOURCE_ALIAS = new Set(["compiler", "content-mapper", "eslint-plugin", "debug-ui"]);

/**
 * Resolve a candidate TypeScript source file inside `srcDir` for a relative subpath (with or without `.js`/`.ts`).
 * @param srcDir - package `src` directory
 * @param subpath - subpath relative to `src/`
 * @returns resolved `.ts` file path, or null when no matching source file exists
 */
function resolveSrcFile(srcDir, subpath) {
  const clean = subpath.replace(/^\/+/, "").replace(/\.[cm]?js$/, "");
  const candidates = clean
    ? [resolve(srcDir, `${clean}.ts`), resolve(srcDir, `${clean}.tsx`), resolve(srcDir, clean, "index.ts")]
    : [resolve(srcDir, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Build a map of workspace pure-TypeScript packages (`npmName -> { dir, srcDir, libDir, entry }`).
 * @param root - monorepo root directory
 * @returns package metadata map
 */
export function collectSourceWorkspacePackages(root) {
  const packagesDir = join(root, "packages");
  const byName = new Map();
  const byLibDir = [];
  for (const dirName of readdirSync(packagesDir)) {
    if (dirName.startsWith(".") || EXCLUDED_FROM_SOURCE_ALIAS.has(dirName)) continue;
    const pkgDir = join(packagesDir, dirName);
    const pkgJsonPath = join(pkgDir, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    const buildScript = pkg.scripts?.build ?? "";
    // Packages built with `webdac` rely on compile-time content-mapper accessors/metadata for their models;
    // keep pure-TS packages (built with `tsc` or without content-mapper) aliased straight to `src/`.
    const isPureTs = !buildScript.includes("webdac") || dirName === "models";
    if (!isPureTs) continue;
    const srcDir = join(pkgDir, "src");
    const libDir = join(pkgDir, "lib");
    const entry = resolveSrcFile(srcDir, "");
    if (!entry) continue;
    const info = { name: pkg.name, dirName, pkgDir, srcDir, libDir, entry };
    byName.set(pkg.name, info);
    byLibDir.push(info);
  }
  return { byName, byLibDir };
}

/**
 * Vite/Vitest plugin that resolves pure-TS workspace `@webda/*` packages directly to their `src/*.ts`
 * files so editing shared packages (`@webda/workout`, `@webda/utils`, `@webda/ql`, `@webda/models`,
 * `@webda/decorators`, `@webda/serialize`, `@webda/versioning`, `@webda/cache`, `@webda/test`, etc.)
 * takes effect in tests immediately without rebuilding `lib/` first.
 *
 * Set `WEBDA_VITEST_COMPILED=1` to bypass source aliasing and test compiled `lib/` output instead.
 * @param root - monorepo root directory
 * @returns Vite plugin
 */
export function webdaWorkspaceSources(root) {
  if (process.env.WEBDA_VITEST_COMPILED === "1") {
    return { name: "webda-workspace-sources-disabled" };
  }
  const { byName, byLibDir } = collectSourceWorkspacePackages(root);
  return {
    name: "webda-workspace-sources",
    enforce: "pre",
    resolveId(source) {
      if (!source || source.startsWith("\0")) return null;
      // 1. Exact workspace package import: e.g. `@webda/workout`
      const direct = byName.get(source);
      if (direct) return direct.entry;
      // 2. Subpath workspace import: e.g. `@webda/ql/lib/...` or `@webda/versioning/coremodel`
      if (source.startsWith("@webda/")) {
        const slash = source.indexOf("/", "@webda/".length);
        if (slash !== -1) {
          const pkgName = source.slice(0, slash);
          const info = byName.get(pkgName);
          if (info) {
            const sub = source.slice(slash + 1).replace(/^lib\//, "");
            return resolveSrcFile(info.srcDir, sub);
          }
        }
      }
      // 3. Absolute or file:// import into a pure-TS package's `lib/` directory
      let file;
      if (source.startsWith("file://")) {
        try {
          file = fileURLToPath(source);
        } catch {
          return null;
        }
      } else if (source.startsWith("/")) {
        file = source;
      }
      if (file) {
        for (const info of byLibDir) {
          if (file.startsWith(info.libDir + "/")) {
            return resolveSrcFile(info.srcDir, file.slice(info.libDir.length + 1));
          }
        }
      }
      return null;
    }
  };
}
