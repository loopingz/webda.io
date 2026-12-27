import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { webdaContentMapper } from "./vite.ts";

const here = dirname(fileURLToPath(import.meta.url));
const vitest = join(here, "..", "node_modules", "vitest");

describe("the cache of Vitest", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-cache-")));
    const models = "node_modules/@webda/models";
    write("package.json", `{ "type": "module" }`);
    write(`${models}/package.json`, `{ "name": "@webda/models", "type": "module", "main": "index.js" }`);
    write(
      `${models}/index.js`,
      `export const WEBDA_STORAGE = Symbol.for("webda.storage");\nexport class Model { [WEBDA_STORAGE] = {}; }\n`
    );
    write(
      `${models}/index.d.ts`,
      `export declare const WEBDA_STORAGE: unique symbol;\nexport declare class Model { [WEBDA_STORAGE]: any; }\n`
    );
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "nodenext", types: [] },
        include: ["src"],
        exclude: ["src/*.spec.ts"]
      })
    );
    write(
      "vitest.config.mjs",
      `import { webdaContentMapper } from "@webda/content-mapper/vite";\nexport default { plugins: [webdaContentMapper()] };\n`
    );
    symlinkSync(vitest, join(dir, "node_modules", "vitest"), "junction");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Write a file of the project
   * @param file - its path
   * @param text - its content
   */
  function write(file: string, text: string) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }

  /**
   * Run the test of the project, with its cache in the project
   * @returns whether the model has the marker, or the output of a failure
   */
  function run(): string {
    const { VITEST: _vitest, ...env } = process.env;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(vitest, "vitest.mjs"), "run", "--root", dir, "--reporter=default"],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...env,
          NO_COLOR: "1",
          FORCE_COLOR: "0",
          VITEST_FS_MODULE_CACHE: "true",
          VITEST_FS_MODULE_CACHE_PATH: join(dir, "cache")
        }
      }
    );
    if (status) return stdout + stderr;
    return readFileSync(join(dir, "result.txt"), "utf8");
  }

  it("does not give the code of another version of the plugin", () => {
    write(
      "src/task.model.ts",
      `import { Model } from "@webda/models";\nexport class Task extends Model {\n  due: Date;\n}\n`
    );
    write(
      "src/task.spec.ts",
      `import { writeFileSync } from "node:fs";
import { it } from "vitest";
import { Task } from "./task.model.js";
it("shows the code", () => {
  const { get } = Object.getOwnPropertyDescriptor(Task.prototype, "due")!;
  writeFileSync("result.txt", String(get!.toString().includes("marker")));
});
`
    );
    // A copy of the package, that this test can change
    const copy = join(dir, "node_modules/@webda/content-mapper");
    mkdirSync(copy, { recursive: true });
    cpSync(join(here, "../lib"), join(copy, "lib"), { recursive: true });
    cpSync(join(here, "../package.json"), join(copy, "package.json"));
    // Not its whole node_modules: on Windows a relative link in there is not followed through a junction
    mkdirSync(join(copy, "node_modules"));
    symlinkSync(
      realpathSync(join(here, "../node_modules/typescript")),
      join(copy, "node_modules/typescript"),
      "junction"
    );
    expect(run()).toBe("false");

    // Another version, that generates something else
    const plugin = join(copy, "lib/vite.js");
    const text = readFileSync(plugin, "utf8");
    const changed = text.replace(
      "code: outcome.text",
      `code: outcome.text.replace(/(get due\\(\\)[^{]*{)/, "$1 'marker';")`
    );
    expect(changed).not.toBe(text);
    writeFileSync(plugin, changed);
    expect(run()).toBe("true");
  }, 60_000);

  const STAMP = `export class Stamp {
  /** @WebdaAutoSetter */
  constructor(public value: string) {}
}
`;

  it("does not give the code made for other types", () => {
    write("src/stamp.ts", STAMP.replace("/** @WebdaAutoSetter */", ""));
    write("src/base.ts", `import { Model } from "@webda/models";\nexport class Base {}\nexport const base = Model;\n`);
    write(
      "src/task.model.ts",
      `import { Model } from "@webda/models";
import { Base } from "./base.js";
import { Stamp } from "./stamp.js";
export class Task extends Model { at: Stamp; }
export class Note extends Base { at: Date; }
`
    );
    write(
      "src/task.spec.ts",
      `import { writeFileSync } from "node:fs";
import { it } from "vitest";
import { Note, Task } from "./task.model.js";
it("shows the types", () => {
  const values = [new Task(), new Note()].map((value: any) => {
    value.at = "2020-01-01";
    return value.at.constructor.name;
  });
  writeFileSync("result.txt", values.join());
});
`
    );
    mkdirSync(join(dir, "node_modules/@webda"), { recursive: true });
    symlinkSync(join(here, ".."), join(dir, "node_modules/@webda/content-mapper"), "junction");
    expect(run()).toBe("String,String");
    write("src/stamp.ts", STAMP);
    expect(run()).toBe("Stamp,String");
    write("src/base.ts", `import { Model } from "@webda/models";\nexport class Base extends Model {}\n`);
    expect(run()).toBe("Stamp,Date");
  }, 60_000);

  it("has a key for what the code of a file depends on", () => {
    write("src/stamp.ts", STAMP.replace("/** @WebdaAutoSetter */", ""));
    const task = `import { Model } from "@webda/models";
import { Stamp } from "./stamp.js";
export class Task extends Model { at: Stamp; }
`;
    write("src/task.model.ts", task);
    write("src/task.spec.ts", "");
    const plugin: any = webdaContentMapper();
    plugin.configResolved({ root: dir });
    let generator: (file: { id: string }) => string;
    plugin.configureVitest({ defineCacheKeyGenerator: (defined: any) => (generator = defined) });
    const keys = () =>
      ["src/task.model.ts", "src/task.spec.ts", "src/style.css"].map(file => generator({ id: join(dir, file) }));
    try {
      const first = keys();
      // The files of the program depend on each other
      expect(generator!({ id: join(dir, "src/stamp.ts") })).toBe(first[0]);
      expect(first[1]).toMatch(/^[0-9a-f]{64}$/);
      expect(first[2]).toBe(first[1]);
      expect(first[0]).toMatch(new RegExp(`^${first[1]}[0-9a-f]{64}$`));
      const id = join(dir, "src/task.model.ts");
      expect(plugin.transform(task, id)).toBeUndefined();
      expect(plugin.transform(task, join(dir, "src/task.spec.ts"))).toBeUndefined();
      // Another process has the same keys
      plugin.buildEnd();
      expect(keys()).toEqual(first);

      write("src/stamp.ts", STAMP);
      plugin.watchChange();
      const second = keys();
      expect(second[0]).not.toBe(first[0]);
      expect(second.slice(1)).toEqual(first.slice(1));
      expect(plugin.transform(task, id).code).toContain("new Stamp");

      const config = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
      config.compilerOptions.experimentalDecorators = true;
      write("tsconfig.json", JSON.stringify(config));
      plugin.watchChange();
      expect(keys()[0]).not.toBe(second[0]);
    } finally {
      plugin.buildEnd();
    }
  });

  it("knows the files of a project opened through a link", () => {
    write(
      "src/task.model.ts",
      `import { Model } from "@webda/models";\nexport class Task extends Model { at: Date; }\n`
    );
    const link = `${dir}-link`;
    symlinkSync(dir, link, "junction");
    const plugin: any = webdaContentMapper();
    plugin.configResolved({ root: link });
    let generator: (file: { id: string }) => string;
    plugin.configureVitest({ defineCacheKeyGenerator: (defined: any) => (generator = defined) });
    try {
      for (const folder of [dir, link]) {
        const id = join(folder, "src/task.model.ts");
        expect(generator!({ id }), folder).toHaveLength(128);
        const { code, map } = plugin.transform(readFileSync(id, "utf8"), id);
        expect(code).toContain("get at(): Date");
        expect(map.sources).toEqual([id]);
      }
    } finally {
      plugin.buildEnd();
      unlinkSync(link);
    }
  });

  it("works with a Vitest that has no such key", () => {
    expect(() => webdaContentMapper().configureVitest({})).not.toThrow();
  });
});
