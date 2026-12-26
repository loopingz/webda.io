import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { WebdaMorpher } from "./morpher.js";

suite("project", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "morpher-project-"))).replaceAll("\\", "/");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /**
   * Write the files of an application
   * @param files - the content by path
   */
  const write = (files: Record<string, string | object>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
    }
  };

  /**
   * Migrate the application
   * @param modules - the modules to run
   * @returns the warnings, with paths relative to the application
   */
  const migrate = async (modules: string[] = ["updateImports"]) => {
    const logger = new MemoryLogger(useWorkerOutput());
    await new WebdaMorpher({ project: { tsConfigFilePath: join(root, "tsconfig.json") }, modules }).check();
    logger.close();
    return logger
      .getLogs()
      .flatMap(l => (l.log?.level === "WARN" ? [l.log.args.join(" ").replaceAll(`${root}/`, "")] : []));
  };

  test("migrates the excluded tests, and names the other excluded files", async () => {
    const source = `import { suite } from "@testdeck/mocha";\n`;
    write({
      "tsconfig.json": {
        compilerOptions: { outDir: "./lib" },
        include: ["src/**/*", "lib/**/*"],
        exclude: ["src/**/*.spec.ts", "src/old/**/*", "lib"]
      },
      "src/a.ts": source,
      "src/a.spec.ts": source,
      "src/old/b.ts": source,
      "src/old/b.d.ts": source,
      "other/c.spec.ts": source,
      "lib/a.spec.ts": source
    });
    expect(await migrate()).toEqual(["Excluded by tsconfig.json, not migrated:\n  src/old/b.ts"]);
    const migrated = ["src/a.ts", "src/a.spec.ts", "src/old/b.ts", "other/c.spec.ts", "lib/a.spec.ts"].filter(path =>
      readFileSync(join(root, path), "utf-8").includes("@webda/test")
    );
    expect(migrated).toEqual(["src/a.ts", "src/a.spec.ts"]);
  });

  test("names the packages to add and the deep imports without file", async () => {
    write({
      "tsconfig.json": { compilerOptions: { module: "nodenext" }, include: ["src/**/*"] },
      "package.json": {
        name: "@webda/app",
        type: "module",
        dependencies: { "@webda/core": "4" },
        devDependencies: { "@webda/test": "4" }
      },
      "node_modules/@webda/core/package.json": { name: "@webda/core", type: "module" },
      "node_modules/@webda/core/lib/kept.js": "export const kept = 1;",
      "node_modules/@webda/core/lib/kept.d.ts": "export declare const kept = 1;",
      "src/a.ts": `import { suite } from "@testdeck/mocha";
import { DeepPartial, FileStore } from "@webda/core";
import { WebdaTest } from "@webda/core/lib/test.js";
import { kept } from "@webda/core/lib/kept.js";
export * from "@webda/core/lib/gone.js";
import "@webda/app";
`,
      "src/b.ts": `export const gone = import("@webda/core/lib/gone.js");\n`
    });
    expect(await migrate()).toEqual([
      "@webda/core/lib/gone.js does not resolve, import from the index of the package: src/a.ts, src/b.ts",
      "Add the packages now imported to package.json: @webda/fs, @webda/utils"
    ]);
    // Only the module that moves the imports reports them
    expect(await migrate(["capabilities"])).toEqual([]);
    // Nothing to compare with
    rmSync(join(root, "package.json"));
    expect(await migrate()).toHaveLength(1);
  });

  test("names the hooks of the moved test classes", async () => {
    write({
      "tsconfig.json": { include: ["src/**/*"] },
      "src/base.ts": `import { WebdaTest } from "@webda/core/lib/test";
export class Base extends WebdaTest {}
export class NoHook extends Base { async beforeEach() {} }
`,
      "src/a.ts": `import { WebdaSimpleTest as Simple } from "@webda/core/lib/test.js";
import { Base } from "./base";
export class Both extends Simple { async before() {} async after() {} }
export class Indirect extends Base { async before() {} }
export class Other { async before() {} }
export default class extends Simple { after() {} }
`
    });
    const warn = (name: string, renames: string) =>
      `src/a.ts: ${name} has hooks that Webda 4 does not call, rename ${renames}, super calls included`;
    expect(await migrate()).toEqual([
      warn("Both", "before() to beforeEach() and after() to afterEach()"),
      warn("Indirect", "before() to beforeEach()"),
      warn("an anonymous class", "after() to afterEach()")
    ]);
  });

  test("migrates a project without tsconfig", async () => {
    const morpher = new WebdaMorpher({ project: { useInMemoryFileSystem: true }, modules: ["updateImports"] });
    const file = morpher.project.createSourceFile("a.ts", `import { suite } from "@testdeck/mocha";\n`);
    await morpher.check();
    expect(file.getFullText()).toBe(`import { suite } from "@webda/test";\n`);
    expect(file.isSaved()).toBe(true);
  });
});
