import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { fileFinder } from "./paths.ts";

describe("fileFinder", () => {
  /**
   * What Windows answers: the long names, the case of the disk and backslashes
   * @param path - any spelling of a path
   * @returns its only name
   */
  function realpath(path: string): string {
    const name = win32
      .resolve(path)
      .toLowerCase()
      .replace("runner~1", "runneradmin")
      .replace("j:\\", "c:\\users\\runneradmin\\");
    const known = ["C:\\Users\\runneradmin\\app\\src\\Task.model.ts", "C:\\Users\\runneradmin\\app\\src\\base.ts"];
    const found = known.find(file => file.toLowerCase() === name);
    if (!found) throw new Error(`ENOENT: ${path}`);
    return found;
  }

  it.each(["C:/Users/RUNNER~1/app/src/", "c:/users/runneradmin/app/src/", "C:/Users/runneradmin/app/src/"])(
    "finds a file of the program on Windows: %s",
    folder => {
      const program = [`${folder}Task.model.ts`, `${folder}base.ts`, "bundled:///lib.d.ts"];
      const find = fileFinder(program, realpath);
      for (const id of [
        "C:/Users/runneradmin/app/src/Task.model.ts",
        "C:/Users/RUNNER~1/app/src/Task.model.ts",
        "C:\\Users\\runneradmin\\app\\src\\Task.model.ts",
        "c:/Users/runneradmin/app/src/Task.model.ts",
        "c:\\users\\runner~1\\app\\src\\task.model.ts",
        "J:/app/src/Task.model.ts"
      ]) {
        expect(find(id), id).toBe(`${folder}Task.model.ts`);
      }
      expect(find("C:\\Users\\runneradmin\\app\\src\\base.ts")).toBe(`${folder}base.ts`);
      expect(find("C:/Users/runneradmin/app/src/task.spec.ts")).toBeUndefined();
      expect(find("bundled:///lib.d.ts")).toBe("bundled:///lib.d.ts");
    }
  );

  it("finds a file through a link", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-paths-")));
    try {
      mkdirSync(join(dir, "real"));
      writeFileSync(join(dir, "real/a.ts"), "");
      symlinkSync(join(dir, "real"), join(dir, "link"), "junction");
      const name = join(dir, "link/a.ts").replaceAll("\\", "/");
      const find = fileFinder([name]);
      expect(find(join(dir, "real/a.ts"))).toBe(name);
      expect(find(join(dir, "link/a.ts"))).toBe(name);
      expect(find(join(dir, "real/b.ts"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
