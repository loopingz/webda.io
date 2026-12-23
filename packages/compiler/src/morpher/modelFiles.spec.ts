import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { renameModelFiles } from "./modelFiles.js";
import { WebdaMorpher } from "./morpher.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

suite("renameModelFiles", () => {
  let logger: MemoryLogger;
  let tmp: string;

  beforeEach(() => {
    logger = new MemoryLogger(useWorkerOutput());
    tmp = mkdtempSync(join(tmpdir(), "morpher-modelfiles-"));
  });

  afterEach(() => {
    logger.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const warnings = () =>
    logger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => l.log!.args.join(" "));

  /**
   * Run the module on every file of an in-memory project
   * @param files - path to content
   * @returns path to content once migrated
   */
  function transform(files: Record<string, string>): Record<string, string> {
    const project = new Project({ useInMemoryFileSystem: true });
    for (const path in files) {
      project.createSourceFile(path, files[path]);
    }
    project.getSourceFiles().forEach(renameModelFiles);
    return Object.fromEntries(project.getSourceFiles().map(f => [f.getFilePath().substring(1), f.getFullText()]));
  }

  /**
   * Write files in the temporary application
   * @param files - path to content
   */
  function writeApp(files: Record<string, string>) {
    for (const path in files) {
      mkdirSync(dirname(join(tmp, path)), { recursive: true });
      writeFileSync(join(tmp, path), files[path]);
    }
  }

  /**
   * Run the module through the morpher on the temporary application
   * @param pretend - do not write
   * @param app - directory of the application
   */
  async function run(pretend: boolean = false, app: string = ".") {
    await new WebdaMorpher({
      project: { tsConfigFilePath: join(tmp, app, "tsconfig.json") },
      modules: ["modelFiles"],
      pretend
    }).check();
  }

  /**
   * Content of every file of the temporary application
   * @returns path to content
   */
  function readApp(): Record<string, string> {
    return Object.fromEntries(
      readdirSync(tmp, { recursive: true, withFileTypes: true })
        .filter(f => f.isFile())
        .map(f => join(f.parentPath, f.name))
        .sort()
        .map(f => [f.substring(tmp.length + 1).replace(/\\/g, "/"), readFileSync(f, "utf-8")])
    );
  }

  test("turns the input fixture into the output fixture", () => {
    const project = new Project();
    project.addSourceFilesAtPaths(join(FIXTURES, "../models/*.ts"));
    const sourceFile = project.addSourceFileAtPath(join(FIXTURES, "modelFiles.ts"));
    renameModelFiles(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(FIXTURES, "modelFiles.output.ts"), "utf-8"));
  });

  test("leaves the output fixture unchanged", () => {
    const output = readFileSync(join(FIXTURES, "modelFiles.output.ts"), "utf-8");
    const project = new Project();
    project.addSourceFilesAtPaths(join(FIXTURES, "../models/*.ts"));
    const sourceFile = project.addSourceFileAtPath(join(FIXTURES, "modelFiles.output.ts"));
    renameModelFiles(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
  });

  test("renames the files declaring a model and nothing else", () => {
    const result = transform({
      "src/task.ts": `import { CoreModel } from "@webda/core";\nexport class Task extends CoreModel {}\n`,
      "src/subtask.ts": `import { Task } from "./task";\nexport class SubTask extends Task {}\n`,
      "src/tagged.ts": `import { mixin } from "./mixin";\n/** @WebdaModel */\nexport class Tagged extends mixin(Object) {}\n`,
      "src/listed.ts": `import * as models from "@webda/models";\nclass Listed extends models.Model {}\nexport { Listed };\n`,
      "src/byDefault.ts": `import { OwnerModel } from "@webda/core";\nclass ByDefault extends OwnerModel {}\nexport default ByDefault;\n`,
      "src/mixin.ts": `export const mixin = (base: any) => base;\n`,
      "src/service.ts": `import { Service } from "@webda/core";\nexport class MyService extends Service {}\n`,
      "src/plain.ts": `export class CoreModel {}\nexport class Plain extends CoreModel {}\n`,
      "src/private.ts": `import { CoreModel } from "@webda/core";\nclass Hidden extends CoreModel {}\nexport const hidden = new Hidden();\n`,
      "src/ignored.ts": `import { CoreModel } from "@webda/core";\n/** @WebdaIgnore */\nexport class Ignored extends CoreModel {}\n`,
      "src/task.spec.ts": `import { Task } from "./task";\nexport class SpecTask extends Task {}\n`,
      "src/done.model.ts": `import { Model } from "@webda/models";\nexport class Done extends Model {}\n`
    });
    expect(Object.keys(result).sort()).toEqual(
      [
        "src/byDefault.model.ts",
        "src/done.model.ts",
        "src/ignored.ts",
        "src/listed.model.ts",
        "src/mixin.ts",
        "src/plain.ts",
        "src/private.ts",
        "src/service.ts",
        "src/subtask.model.ts",
        "src/tagged.model.ts",
        "src/task.model.ts",
        "src/task.spec.ts"
      ].sort()
    );
    expect(result["src/subtask.model.ts"]).toContain(`from "./task.model"`);
    expect(result["src/task.spec.ts"]).toContain(`from "./task.model"`);
    expect(warnings()).toEqual([]);
  });

  test("keeps the written form of the specifiers", () => {
    const result = transform({
      "src/models/task.ts": `import { CoreModel } from "@webda/core";\nexport class Task extends CoreModel {}\n`,
      "src/a.ts": `import { Task } from './models/task.js';\nexport const a = Task;\n`,
      "src/b.ts": `import { Task } from "./models/task.ts";\nexport const b = Task;\n`,
      "src/c.ts": `import Task = require("./models/task");\nexport const c = Task;\n`,
      "src/d.ts": `export const d = "./models/task";\nexport const e = require("./models/task");\n`,
      "src/f.ts": `declare module "./models/task" {\n  interface Task {\n    extra: string;\n  }\n}\nexport {};\n`
    });
    expect(result["src/a.ts"]).toContain(`from './models/task.model.js'`);
    expect(result["src/b.ts"]).toContain(`from "./models/task.model.ts"`);
    expect(result["src/c.ts"]).toContain(`require("./models/task.model")`);
    expect(result["src/d.ts"]).toBe(
      `export const d = "./models/task";\nexport const e = require("./models/task.model");\n`
    );
    expect(result["src/f.ts"]).toContain(`declare module "./models/task.model"`);
  });

  test("reports what it cannot rename", () => {
    const model = `import { CoreModel } from "@webda/core";\nexport class Task extends CoreModel {}\n`;
    const files = {
      "src/models/index.ts": model,
      "src/task.ts": model,
      "src/task.model.ts": `export const taken = true;\n`,
      "src/view.tsx": model,
      "src/user.ts": `import { Task } from "./models";\nimport { Task as Other } from "./task";\nexport const u = [Task, Other];\n`
    };
    expect(transform(files)).toEqual(files);
    expect(warnings().filter(w => w.includes("src/models/index.ts"))).toHaveLength(1);
    expect(warnings().filter(w => w.includes("src/task.ts"))).toHaveLength(1);
    expect(warnings().filter(w => w.includes("src/view.tsx"))).toHaveLength(1);
    expect(warnings()).toHaveLength(3);
  });

  const APP = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { rootDir: "src", outDir: "lib" },
      include: ["src/**/*"],
      exclude: ["**/*.spec.ts"]
    }),
    "lib/task.d.ts": `export declare class Task {}\n`,
    "src/aaa.ts": `import { Task } from "./task.js";\nexport const first = Task;\n`,
    "src/task.ts": `import { CoreModel } from "@webda/core";\nexport class Task extends CoreModel {}\n`,
    "src/task.spec.ts": `import { Task } from "./task";\nexport class SpecTask extends Task {}\n`,
    "test/zzz.ts": `import { Task } from "../src/task";\nexport const last = Task;\n`
  };

  test("writes the renames, including the importers the tsconfig excludes", async () => {
    writeApp(APP);
    await run();
    const result = readApp();
    expect(existsSync(join(tmp, "src", "task.ts"))).toBe(false);
    expect(result).toEqual({
      "tsconfig.json": APP["tsconfig.json"],
      "lib/task.d.ts": APP["lib/task.d.ts"],
      "src/aaa.ts": `import { Task } from "./task.model.js";\nexport const first = Task;\n`,
      "src/task.model.ts": APP["src/task.ts"],
      "src/task.spec.ts": `import { Task } from "./task.model";\nexport class SpecTask extends Task {}\n`,
      "test/zzz.ts": `import { Task } from "../src/task.model";\nexport const last = Task;\n`
    });

    await run();
    expect(readApp()).toEqual(result);
  });

  test("pretend mode writes nothing", async () => {
    writeApp(APP);
    await run(true);
    expect(readApp()).toEqual(APP);
  });

  const MODEL = `import { CoreModel } from "@webda/core";\nexport class Shared extends CoreModel {}\n`;

  test("leaves a model outside the application alone when an excluded file imports it", async () => {
    const files = {
      "app/tsconfig.json": APP["tsconfig.json"],
      "app/src/index.ts": `export const app = true;\n`,
      "app/src/x.spec.ts": `import { Shared } from "../../other/src/other";\nexport const x = Shared;\n`,
      "other/src/other.ts": MODEL
    };
    writeApp(files);
    await run(false, "app");
    expect(readApp()).toEqual(files);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("other/src/other.ts");
  });

  test("leaves a model outside the application alone when the application imports it", async () => {
    const files = {
      "app/tsconfig.json": APP["tsconfig.json"],
      "app/src/a.ts": `import { Shared } from "../../shared/src/shared";\nimport { plain } from "../../shared/src/plain";\nexport const a = [Shared, plain];\n`,
      "shared/src/plain.ts": `export const plain = true;\n`,
      "shared/src/shared.ts": MODEL,
      "shared/src/user.ts": `import { Shared } from "./shared";\nexport const user = Shared;\n`
    };
    writeApp(files);
    await run(false, "app");
    expect(readApp()).toEqual(files);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("shared/src/shared.ts");
  });

  test("updates a dynamic import written as a template literal", async () => {
    writeApp({
      "tsconfig.json": APP["tsconfig.json"],
      "src/lazy.ts": "export const lazy = () => import(`./task`);\nexport const text = `./task`;\n",
      "src/task.ts": APP["src/task.ts"]
    });
    await run();
    expect(readApp()).toEqual({
      "tsconfig.json": APP["tsconfig.json"],
      "src/lazy.ts": "export const lazy = () => import(`./task.model`);\nexport const text = `./task`;\n",
      "src/task.model.ts": APP["src/task.ts"]
    });
  });
});
