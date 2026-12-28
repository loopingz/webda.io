/**
 * Folders where the user ran the CLI, so that a completion never runs the code of a folder that was only opened.
 *
 * Kept free of any Webda import: the launcher loads it before anything else.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/**
 * Get the file that tells a folder was used: outside of the folder, which could bring its own
 * @param folder - the folder
 * @param env - environment to read `XDG_STATE_HOME` from
 * @returns the file, named after the real path of the folder
 */
function getUsedMarker(folder: string, env: NodeJS.ProcessEnv): string {
  const name = createHash("sha256").update(realpathSync(folder)).digest("hex");
  // A relative folder is ignored: the current project could bring it
  const state = env.XDG_STATE_HOME;
  return join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "webda", "folders", name);
}

/**
 * Remember that the user ran the CLI in a folder
 * @param folder - the folder
 * @param env - environment to read `XDG_STATE_HOME` from
 */
export function markFolderUsed(folder: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const marker = getUsedMarker(folder, env);
    if (!existsSync(marker)) {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, "");
    }
  } catch {
    // Only the completion needs it: a read-only home does not prevent a command from running
  }
}

/**
 * Tell if the user ran the CLI in a folder
 * @param folder - the folder
 * @param env - environment to read `XDG_STATE_HOME` from
 * @returns true once a command ran there
 */
export function isFolderUsed(folder: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return existsSync(getUsedMarker(folder, env));
  } catch {
    return false;
  }
}
