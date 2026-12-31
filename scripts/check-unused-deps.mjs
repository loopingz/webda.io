// Verify that every runtime dependency declared in `packages/*/package.json` is actually imported
// by that package's non-test production sources (or explicitly declared in `webda.ignoreUnusedDeps`).
//
//   node scripts/check-unused-deps.mjs
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_ROOT = join(import.meta.dirname, "..");

/** Packages legitimately invoked via CLI/binary resolution rather than JS import */
const KNOWN_RUNTIME_TOOL_DEPS = new Set(["typescript"]);

/**
 * Walk a directory recursively collecting non-test TS/JS source files.
 * @param dir - directory to walk
 * @param out - accumulator array
 * @returns list of file paths
 */
function walkSources(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "lib", "dist", "coverage", "reports", "test"].includes(entry.name)) continue;
      walkSources(full, out);
    } else if (
      /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) &&
      !/\.(spec|test|bench)\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extract all module specifiers imported or required in a source string.
 * @param source - file source text
 * @returns set of package names referenced
 */
export function extractReferencedPackages(source) {
  const refs = new Set();
  // Match static import/export ... from "...", side-effect import "...", dynamic import("..."), require("...")
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)["']([^"']+)["']/g,
    /(?:^|[;\n])\s*import\s+["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\.resolve\s*\(\s*["']([^"']+)["']\s*\)/g
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) {
      const spec = match[1];
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) continue;
      const parts = spec.split("/");
      const pkg = spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
      refs.add(pkg);
    }
  }
  return refs;
}

/**
 * Check a single package directory for unused runtime dependencies.
 * @param pkgDir - absolute path to the package directory
 * @returns list of violation strings
 */
export function checkPackageUnusedDeps(pkgDir) {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return [];
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  if (!deps.length) return [];

  const ignored = new Set(pkg.webda?.ignoreUnusedDeps ?? []);
  const files = [...walkSources(join(pkgDir, "src")), ...walkSources(join(pkgDir, "bin"))];
  const referenced = new Set();
  for (const file of files) {
    for (const name of extractReferencedPackages(readFileSync(file, "utf8"))) {
      referenced.add(name);
    }
  }

  const violations = [];
  for (const dep of deps) {
    if (ignored.has(dep) || KNOWN_RUNTIME_TOOL_DEPS.has(dep)) continue;
    if (dep.startsWith("@types/")) {
      // Allow @types/<foo> if either @types/<foo> or <foo> is imported in production source
      const base = dep.slice("@types/".length);
      if (referenced.has(dep) || referenced.has(base)) continue;
      violations.push(`${pkg.name}: unused type package in runtime dependencies: ${dep}`);
      continue;
    }
    if (!referenced.has(dep)) {
      violations.push(`${pkg.name}: unused runtime dependency: ${dep}`);
    }
  }
  return violations;
}

/**
 * Check all packages under `<root>/packages/*`.
 * @param root - workspace root path
 * @returns all violations found across packages
 */
export function checkWorkspaceUnusedDeps(root = DEFAULT_ROOT) {
  const packagesDir = join(root, "packages");
  const violations = [];
  for (const dir of readdirSync(packagesDir).sort()) {
    violations.push(...checkPackageUnusedDeps(join(packagesDir, dir)));
  }
  return violations;
}

if (import.meta.main) {
  const violations = checkWorkspaceUnusedDeps();
  if (violations.length) {
    console.error("Unused runtime dependencies detected:");
    for (const v of violations) console.error(`  - ${v}`);
    console.error("Remove unused dependencies from package.json (or document in webda.ignoreUnusedDeps if loaded dynamically).");
    process.exit(1);
  }
  console.log("All workspace runtime dependencies are used.");
}
