import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Tell if a file is in a folder once the symbolic links are resolved
 *
 * @param folder - the folder
 * @param file - the file, that can be missing with its folders
 * @returns false if the file, or a link on its way, leads out of the folder or to nothing
 */
export function isInside(folder: string, file: string): boolean {
  let path = resolve(file);
  while (path !== dirname(path) && !lstatSync(path, { throwIfNoEntry: false })) {
    path = dirname(path);
  }
  let real: string;
  try {
    real = relative(realpathSync(folder), realpathSync(path));
  } catch {
    // A link to a missing file: writing to it would create the file it names
    return false;
  }
  return real !== ".." && !real.startsWith(`..${sep}`) && !isAbsolute(real);
}

/**
 * Check a generated file before it is written
 *
 * @param folder - the application folder
 * @param file - the file to write
 * @returns the file
 * @throws Error if the file is out of the application once the symbolic links are resolved
 */
export function requireInside(folder: string, file: string): string {
  if (!isInside(folder, file)) {
    throw new Error(`${file} leads out of ${folder}: it is not written`);
  }
  return file;
}
