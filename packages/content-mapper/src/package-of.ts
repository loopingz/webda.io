import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Cache of directory to owning package name. */
const packageNameCache = new Map<string, string | undefined>();

/**
 * Name of the npm package that owns a file.
 *
 * Walks up to the nearest `package.json`, matching `getPackageFromType`.
 * @param fileName - file to attribute
 * @returns the package name, when one is found
 */
export function packageOf(fileName: string): string | undefined {
  let folder = dirname(fileName);
  while (folder.length > 2) {
    if (packageNameCache.has(folder)) return packageNameCache.get(folder);
    const manifest = join(folder, "package.json");
    if (existsSync(manifest)) {
      let name: string | undefined;
      try {
        name = JSON.parse(readFileSync(manifest, "utf8")).name;
      } catch {
        name = undefined;
      }
      packageNameCache.set(folder, name);
      return name;
    }
    const parent = dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return undefined;
}
