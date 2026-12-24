import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { suite, test, expect } from "vitest";
import { WebdaMorpher } from "./morpher.js";
import { join, resolve } from "node:path";

suite(import.meta.dirname, () => {
  const morpher = new WebdaMorpher();
  const dir = resolve(import.meta.dirname + "/../../test/4.0");
  readdirSync(dir)
    .filter(f => !f.includes(".output."))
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
      await errMorpher.check();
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
      expect(morpher.incomplete).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
