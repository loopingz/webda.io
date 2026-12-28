import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { suite, test, expect } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { WebdaMorpher } from "./morpher.js";
import { dirname, join, resolve } from "node:path";

suite(import.meta.dirname, () => {
  const morpher = new WebdaMorpher();
  const dir = resolve(import.meta.dirname + "/../../test/4.0");
  // Models and services imported by the modelFiles and serviceFiles fixtures
  morpher.project.addSourceFilesAtPaths([join(dir, "../models/*.ts"), join(dir, "../services/*.ts")]);
  // Typings the getUuid fixture relies on
  morpher.project.addSourceFileAtPath(join(dir, "../types/webda.d.ts"));
  // Typings the coreHooks fixture relies on
  morpher.project.addSourceFileAtPath(join(dir, "../types/core.d.ts"));
  // Typings the modelStore fixture relies on
  morpher.project.addSourceFileAtPath(join(dir, "../types/coremodel.d.ts"));
  readdirSync(dir)
    .filter(f => !f.includes(".output."))
    // `expose` decides on the whole project, the fixtures of this one are unrelated: see expose.spec.ts
    .filter(f => !f.startsWith("expose"))
    .forEach(file => {
      test(file, async () => {
        const output = morpher.update(join(dir, file));
        const outputName = join(dir, file.replace(/\.((m|c)?(j|t)s)/, ".output.$1"));
        if (existsSync(outputName) && !process.env.UPDATE_SNAPSHOT) {
          expect(output).toEqual(readFileSync(outputName, "utf-8"));
        } else {
          writeFileSync(outputName, output);
        }
      });
    });

  test("check() in pretend and write modes and namespace import merge", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-check-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }));
      const srcFile = join(tmp, "src", "sample.ts");
      writeFileSync(
        srcFile,
        `import "@webda/ql";\nimport { WebdaQL, FileStore } from "@webda/core";\nexport const x = [WebdaQL, FileStore];\n`
      );

      // 1. Pretend mode does not modify file on disk
      const pretendMorpher = new WebdaMorpher({
        project: { tsConfigFilePath: join(tmp, "tsconfig.json") },
        pretend: true
      });
      await pretendMorpher.check();
      expect(readFileSync(srcFile, "utf-8")).toContain('from "@webda/core"');

      // 2. Write mode saves modified file and handles save errors gracefully
      const writeMorpher = new WebdaMorpher({
        project: { tsConfigFilePath: join(tmp, "tsconfig.json") },
        pretend: false
      });
      await writeMorpher.check();
      expect(writeMorpher.incomplete).toBe(false);
      const updated = readFileSync(srcFile, "utf-8");
      expect(updated).toContain("* as WebdaQL");
      expect(updated).toContain('from "@webda/fs"');

      // 3. Save error branch
      writeFileSync(srcFile, `import { FileStore } from "@webda/core";\nexport const y = FileStore;\n`);
      const errMorpher = new WebdaMorpher({
        project: { tsConfigFilePath: join(tmp, "tsconfig.json") },
        pretend: false
      });
      const sf = errMorpher.project.getSourceFiles()[0];
      sf.save = async () => {
        throw new Error("disk full");
      };
      const logger = new MemoryLogger(useWorkerOutput());
      await errMorpher.check();
      logger.close();
      // The command exits with an error, whatever the module, and names the file
      expect(errMorpher.incomplete).toBe(true);
      const errors = logger.getLogs().filter(l => l.log?.level === "ERROR");
      expect(errors.map(l => l.log!.args.slice(0, 2))).toEqual([["Error saving", sf.getFilePath()]]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("check() saves only the files of the application", async () => {
    const root = mkdtempSync(join(tmpdir(), "morpher-outside-"));
    try {
      const app = join(root, "app");
      const source = `import { FileStore } from "@webda/core";\nexport const y = FileStore;\n`;
      const files = [
        join(app, "src", "a.ts"),
        join(root, "shared", "b.ts"),
        join(root, "linked", "c.ts"),
        join(app, "node_modules", "dep", "d.ts")
      ];
      for (const file of files) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, source);
      }
      symlinkSync(join(root, "linked"), join(app, "src", "linked"), "junction");
      const tsConfigFilePath = join(app, "tsconfig.json");
      writeFileSync(
        tsConfigFilePath,
        JSON.stringify({ files: ["src/a.ts", "src/linked/c.ts", "../shared/b.ts", "node_modules/dep/d.ts"] })
      );
      const logger = new MemoryLogger(useWorkerOutput());
      await new WebdaMorpher({ project: { tsConfigFilePath }, modules: ["updateImports"] }).check();
      logger.close();
      expect(files.map(file => readFileSync(file, "utf-8") === source)).toEqual([false, true, true, true]);
      const warning = logger
        .getLogs()
        .filter(l => l.log?.level === "WARN")
        .map(l => l.log!.args.join(" "))
        .find(message => message.startsWith("Outside the application"));
      expect(warning).toContain("shared/b.ts");
      expect(warning).toContain("c.ts");
      expect(warning).toContain("d.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("check() saves the files added to a project without tsconfig", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-no-tsconfig-"));
    try {
      const file = join(tmp, "a.ts");
      writeFileSync(file, "export const a = 1;\n");
      const morpher = new WebdaMorpher({ modules: ["updateImports"] });
      morpher.project.addSourceFileAtPath(file);
      morpher.modules = { updateImports: sourceFile => sourceFile.addStatements("export const b = 2;") };
      await morpher.check();
      expect(readFileSync(file, "utf-8")).toContain("const b");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("check() leaves up-to-date files alone and only runs the selected modules", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-modules-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }));
      const srcFile = join(tmp, "src", "sample.ts");
      const source = `import { FileStore } from "@webda/core";\nexport const y = FileStore;\n`;
      writeFileSync(srcFile, source);

      // Only the capabilities module is enabled: the import migration is skipped, nothing changes
      const morpher = new WebdaMorpher({
        project: { tsConfigFilePath: join(tmp, "tsconfig.json") },
        modules: ["capabilities"]
      });
      let saved = 0;
      const sf = morpher.project.getSourceFiles()[0];
      const save = sf.save.bind(sf);
      sf.save = async () => {
        saved++;
        return save();
      };
      expect(await morpher.check()).toEqual([]);
      expect(saved).toBe(0);
      expect(readFileSync(srcFile, "utf-8")).toBe(source);

      // With every module the import is migrated
      await new WebdaMorpher({ project: { tsConfigFilePath: join(tmp, "tsconfig.json") } }).check();
      expect(readFileSync(srcFile, "utf-8")).toContain('from "@webda/fs"');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("check() runs a module on every file before the next module", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-order-"));
    try {
      writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
      writeFileSync(join(tmp, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(tmp, "b.ts"), "export const b = 1;\n");
      const morpher = new WebdaMorpher({ project: { tsConfigFilePath: join(tmp, "tsconfig.json") }, pretend: true });
      const calls: string[] = [];
      morpher.modules = Object.fromEntries(
        ["updateImports", "capabilities"].map(name => [name, file => calls.push(`${name} ${file.getBaseName()}`)])
      );
      await morpher.check();
      expect(calls).toEqual(["updateImports a.ts", "updateImports b.ts", "capabilities a.ts", "capabilities b.ts"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("tells an incomplete migration, and takes the option of the expose module", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-expose-"));
    try {
      const core = join(tmp, "node_modules", "@webda", "core");
      mkdirSync(core, { recursive: true });
      writeFileSync(join(core, "index.d.ts"), "export declare class CoreModel {}\n");
      const options = { project: { tsConfigFilePath: join(tmp, "tsconfig.json") }, modules: ["expose"] };
      writeFileSync(options.project.tsConfigFilePath, JSON.stringify({ include: ["*.ts"] }));
      const file = join(tmp, "city.ts");
      const source = `import { CoreModel } from "@webda/core";\nexport class City extends CoreModel {}\n`;
      writeFileSync(file, source);

      const morpher = new WebdaMorpher(options);
      expect(morpher.incomplete).toBe(false);
      await morpher.check();
      expect(morpher.incomplete).toBe(true);
      expect(readFileSync(file, "utf-8")).toBe(source);

      const told = new WebdaMorpher({ ...options, restrictAll: true });
      await told.check();
      expect(told.incomplete).toBe(false);
      expect(readFileSync(file, "utf-8")).toContain("@Restrict\nexport class City");

      // The models that lose what was served without a route: counted at the end, not a failure
      writeFileSync(
        join(core, "index.d.ts"),
        "export declare class CoreModel {}\nexport type ModelParent<T> = T;\nexport declare const Expose: any;\n"
      );
      writeFileSync(
        file,
        `import { CoreModel, Expose, ModelParent } from "@webda/core";
export class Vault extends CoreModel {}
@Expose()
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
`
      );
      const counted = new WebdaMorpher(options);
      const logger = new MemoryLogger(useWorkerOutput());
      await counted.check();
      logger.close();
      expect(counted.incomplete).toBe(false);
      const logs = logger.getLogs().flatMap(l => (l.log ? [`${l.log.level} ${l.log.args.join(" ")}`] : []));
      expect(logs.at(-1)).toMatch(/^WARN 1 exposed model\(s\) without a REST route in Webda 3 are now restricted/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("check() does not write a file a module rewrote with the same content", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "morpher-same-"));
    try {
      const file = join(tmp, "a.ts");
      writeFileSync(file, "export const a = 1;\n");
      writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
      const morpher = new WebdaMorpher({ project: { tsConfigFilePath: join(tmp, "tsconfig.json") } });
      const saved: string[] = [];
      morpher.modules = {
        same: sourceFile => {
          sourceFile.replaceWithText(sourceFile.getFullText());
          sourceFile.save = async () => void saved.push(sourceFile.getBaseName());
        }
      };
      (morpher as any).options.modules = ["same"];
      await morpher.check();
      expect(saved).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
