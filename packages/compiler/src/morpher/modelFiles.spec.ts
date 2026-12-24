import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { renameModelFiles, renameServiceFiles } from "./modelFiles.js";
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

  test("finds the models through the ways to import and export them", () => {
    const model = (name: string) => `export declare class ${name} {}`;
    const { "node_modules/@webda/core/index.d.ts": _index, ...files } = transform({
      "node_modules/@webda/core/index.d.ts": `${model("CoreModel")}\n${model("Service")}\nexport default class {}`,
      "barrel.ts": `export { CoreModel, Service, default as Anonymous } from "@webda/core";`,
      // Not the name of a model: the default import tells nothing
      "named.ts": `import Base from "@webda/core";\nexport class Named extends Base {}`,
      "default.ts": `import CoreModel from "@webda/core/lib/models";\nexport class Default extends CoreModel {}`,
      "reexported.ts": `import { CoreModel } from "./barrel";\nexport class Reexported extends CoreModel {}`,
      "service.ts": `import { Service } from "./barrel";\nexport class Mailer extends Service {}`,
      "anonymous.ts": `import { Anonymous } from "./barrel";\nexport class Other extends Anonymous {}`,
      "later.ts": `import { CoreModel } from "@webda/core";\nclass Later extends CoreModel {}\nexport { Later };`,
      "renamed.ts": `import { CoreModel } from "@webda/core";\nclass Local extends CoreModel {}\nexport { Local as Renamed };`,
      "type.ts": `import { CoreModel } from "@webda/core";\nclass Local extends CoreModel {}\nexport type { Local };`,
      "private.ts": `import { CoreModel } from "@webda/core";\nclass Local extends CoreModel {}\nconst x = 1;\nexport { x };`,
      "elsewhere.ts": `import { CoreModel } from "@webda/core";\nclass Local extends CoreModel {}\nexport { x } from "./x";`,
      "loop.ts": `export class A extends B {}\nexport class B extends A {}`
    });
    expect(Object.keys(files).sort()).toEqual([
      "anonymous.ts",
      "barrel.ts",
      "default.model.ts",
      "elsewhere.ts",
      "later.model.ts",
      "loop.ts",
      "named.ts",
      "private.ts",
      "reexported.model.ts",
      "renamed.model.ts",
      "service.ts",
      "type.model.ts"
    ]);
    expect(warnings()).toEqual([]);
  });

  test("ignores an import from outside the application that does not exist", async () => {
    const user = `import { Gone } from "../../shared/gone";\nexport const user = Gone;\n`;
    writeApp({ "app/tsconfig.json": JSON.stringify({ include: ["src/**/*"] }), "app/src/user.ts": user });
    await run(false, "app");
    expect(readFileSync(join(tmp, "app/src/user.ts"), "utf-8")).toBe(user);
    expect(warnings()).toEqual([]);
  });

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

suite("renameServiceFiles", () => {
  let logger: MemoryLogger;

  beforeEach(() => {
    logger = new MemoryLogger(useWorkerOutput());
  });

  afterEach(() => {
    logger.close();
  });

  const warnings = () =>
    logger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => l.log!.args.join(" "));

  /**
   * Run modules on every file of an in-memory project
   * @param files - path to content
   * @param modules - modules to run on each file
   * @returns path to content once migrated
   */
  function transform(files: Record<string, string>, modules = [renameServiceFiles]): Record<string, string> {
    const project = new Project({ useInMemoryFileSystem: true });
    for (const path in files) {
      project.createSourceFile(path, files[path]);
    }
    project.getSourceFiles().forEach(sourceFile => modules.forEach(module => module(sourceFile)));
    return Object.fromEntries(project.getSourceFiles().map(f => [f.getFilePath().substring(1), f.getFullText()]));
  }

  test.each(["serviceFiles.ts", "serviceFiles.output.ts"])("turns %s into the output fixture", file => {
    const project = new Project();
    project.addSourceFilesAtPaths(join(FIXTURES, "../services/*.ts"));
    const sourceFile = project.addSourceFileAtPath(join(FIXTURES, file));
    renameServiceFiles(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(FIXTURES, "serviceFiles.output.ts"), "utf-8"));
  });

  const FILES = {
    "src/bean.ts": `import { Bean, Service } from "@webda/core";\n@Bean\nexport class MyBean extends Service {}\n`,
    "src/called.ts": `import { Bean, Service } from "@webda/core";\n@Bean()\nexport class Called extends Service {}\n`,
    "src/modda.ts": `import { MyBean } from "./bean";\n/** @WebdaModda */\nexport class MyModda extends MyBean {}\n`,
    "src/deployer.ts": `/** @WebdaDeployer */\nexport class MyDeployer extends Object {}\n`,
    "src/plain.ts": `import { Service } from "@webda/core";\nexport class Plain extends Service {}\n`,
    "src/private.ts": `import { Bean, Service } from "@webda/core";\n@Bean\nclass Hidden extends Service {}\nexport const name = Hidden.name;\n`,
    "src/ignored.ts": `import { Service } from "@webda/core";\n/**\n * @WebdaModda\n * @WebdaIgnore\n */\nexport class Ignored extends Service {}\n`,
    "src/done.service.ts": `import { Bean, Service } from "@webda/core";\n@Bean\nexport class Done extends Service {}\n`,
    "src/task.ts": `import { CoreModel } from "@webda/core";\nimport { MyModda } from "./modda.js";\nexport class Task extends CoreModel {}\nexport const modda = MyModda;\n`,
    "src/both.ts": `import { Bean, CoreModel, Service } from "@webda/core";\nexport class Both extends CoreModel {}\n@Bean\nexport class BothService extends Service {}\n`
  };

  test("renames the files declaring a service and nothing else", () => {
    const result = transform(FILES);
    expect(Object.keys(result).sort()).toEqual([
      "src/bean.service.ts",
      "src/both.ts",
      "src/called.service.ts",
      "src/deployer.service.ts",
      "src/done.service.ts",
      "src/ignored.ts",
      "src/modda.service.ts",
      "src/plain.ts",
      "src/private.ts",
      "src/task.ts"
    ]);
    expect(result["src/modda.service.ts"]).toContain(`from "./bean.service"`);
    expect(result["src/task.ts"]).toContain(`from "./modda.service.js"`);
    expect(warnings()).toEqual([]);
    expect(transform(result)).toEqual(result);
  });

  test("works along with the models", () => {
    const result = transform(FILES, [renameModelFiles, renameServiceFiles]);
    expect(Object.keys(result)).toContain("src/both.model.ts");
    expect(result["src/task.model.ts"]).toContain(`from "./modda.service.js"`);
    expect(transform(result, [renameModelFiles, renameServiceFiles])).toEqual(result);
  });

  test("reports what it cannot rename", () => {
    const service = `import { Bean, Service } from "@webda/core";\n@Bean\nexport class MyService extends Service {}\n`;
    const files = {
      "src/services/index.ts": service,
      "src/mailer.ts": service,
      "src/mailer.service.ts": `export const taken = true;\n`,
      "src/view.tsx": service
    };
    expect(transform(files)).toEqual(files);
    expect(warnings().sort()).toEqual([
      expect.stringMatching(/src\/mailer\.ts declares a service: cannot rename it/),
      expect.stringMatching(/src\/services\/index\.ts declares a service: move it to its own '\.service\.ts' file/),
      expect.stringMatching(/src\/view\.tsx declares a service: only a '\.ts' file can be renamed to '\.service\.ts'/)
    ]);
  });

  test("leaves a service outside the application alone", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-servicefiles-"));
    try {
      const service = `import { Bean, Service } from "@webda/core";\n@Bean\nexport class Shared extends Service {}\n`;
      const user = `import { Shared } from "../../shared/src/shared";\nexport const user = Shared;\n`;
      mkdirSync(join(tmp, "app/src"), { recursive: true });
      mkdirSync(join(tmp, "shared/src"), { recursive: true });
      writeFileSync(join(tmp, "app/tsconfig.json"), JSON.stringify({ include: ["src/**/*"] }));
      writeFileSync(join(tmp, "app/src/user.ts"), user);
      writeFileSync(join(tmp, "shared/src/shared.ts"), service);
      await new WebdaMorpher({
        project: { tsConfigFilePath: join(tmp, "app/tsconfig.json") },
        modules: ["serviceFiles"]
      }).check();
      expect(readFileSync(join(tmp, "app/src/user.ts"), "utf-8")).toBe(user);
      expect(readFileSync(join(tmp, "shared/src/shared.ts"), "utf-8")).toBe(service);
      expect(warnings()).toEqual([expect.stringContaining("declares a service outside the application")]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
