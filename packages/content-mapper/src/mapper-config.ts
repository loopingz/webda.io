/**
 * Hides the `contentMappers` registration from the analysis sessions.
 *
 * The generators read the *authored* text of `.model.ts` / `.service.ts` files
 * through a second TypeScript program. That program is opened on the same
 * tsconfig as the build, which registers this very package as the content mapper
 * of those extensions. Since TypeScript 7.1.2 a file claimed by a content mapper
 * that is not allowed to run (the analysis session never passes
 * `runExternalCode`, it would recurse) is loaded as an empty file instead of
 * degrading to plain TypeScript, and every generator silently produces nothing.
 *
 * The session therefore sees the project through a filesystem layer where the
 * `contentMappers` key of the tsconfig, and of every config it extends as the
 * key is inherited, is renamed to a key TypeScript ignores.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";

/** Top-level tsconfig key TypeScript does not know, so it is ignored */
const IGNORED_KEY = "webdaIgnoredContentMappers";

/**
 * Resolve one `extends` entry the way TypeScript does: a path relative to the
 * extending config, or a package specifier.
 * @param specifier - value found in `extends`
 * @param from - config file that extends it
 * @returns the absolute path, or undefined when it cannot be found
 */
function resolveExtends(specifier: string, from: string): string | undefined {
  const candidates = [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`];
  if (specifier.startsWith(".") || isAbsolute(specifier)) {
    return candidates.map(c => resolve(dirname(from), c)).find(c => existsSync(c) && !existsSync(`${c}/tsconfig.json`));
  }
  const require = createRequire(from);
  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch {
      // Try the next form
    }
  }
  return undefined;
}

/**
 * Build the filesystem layer entries that hide `contentMappers` from a project.
 * @param configFile - absolute tsconfig path
 * @returns `[fileName, content]` entries for every config of the `extends` chain that registers content mappers
 */
export function hideContentMappers(configFile: string): [string, string][] {
  const entries: [string, string][] = [];
  const visited = new Set<string>();
  /**
   * Hide the content mappers of one config, then of the configs it extends
   * @param file - absolute config path
   */
  const visit = function visit(file: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      return;
    }
    // A key is the only place where the quoted name is followed by a colon
    const hidden = content.replace(/"contentMappers"(\s*:)/g, `"${IGNORED_KEY}"$1`);
    if (hidden !== content) {
      // TypeScript file names always use "/", even on Windows
      entries.push([file.replace(/\\/g, "/"), hidden]);
    }
    const extended = /"extends"\s*:\s*(\[[^\]]*\]|"(?:[^"\\]|\\.)*")/.exec(content);
    for (const [, specifier] of extended?.[1].matchAll(/"((?:[^"\\]|\\.)*)"/g) ?? []) {
      const target = resolveExtends(specifier, file);
      if (target) visit(target);
    }
  };
  visit(configFile);
  return entries;
}
