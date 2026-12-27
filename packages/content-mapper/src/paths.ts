import { realpathSync } from "node:fs";

/**
 * Find the files of a program by any of their paths.
 *
 * TypeScript names a file after the path of its configuration, and Vite after its real one. They differ under a link, and
 * on Windows for a short name (`RUNNER~1`), the case of the path or a mapped drive.
 * @param files - the names of the files in the program
 * @param realpath - gives the only name of an existing file
 * @returns a function giving the name in the program of a path, undefined when it has none
 */
export function fileFinder(
  files: Iterable<string>,
  realpath: (path: string) => string = realpathSync.native
): (path: string) => string | undefined {
  /**
   * The only name of a file
   * @param path - one of its paths
   * @returns it, or the path when it does not exist
   */
  const canonical = (path: string) => {
    try {
      return realpath(path).replace(/\\/g, "/");
    } catch {
      return path.replace(/\\/g, "/");
    }
  };
  const names = new Map<string, string>();
  for (const file of files) names.set(canonical(file), file);
  return path => names.get(canonical(path));
}
