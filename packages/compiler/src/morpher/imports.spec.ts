import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project, ts } from "ts-morph";
import { expect, suite, test } from "vitest";
import { RENAMED_FILES, replacePackages } from "./importMap.js";
import { updateImports } from "./imports.js";
import { WebdaMorpher } from "./morpher.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

suite("updateImports", () => {
  const migrate = (file: string) => new WebdaMorpher({ modules: ["updateImports"] }).update(join(FIXTURES, file));

  test("moves the relation types and UuidModel to @webda/models", () => {
    const output = readFileSync(join(FIXTURES, "imports_relations.output.ts"), "utf-8");
    expect(migrate("imports_relations.ts")).toBe(output);
    expect(migrate("imports_relations.output.ts")).toBe(output);
  });

  test("does not add a value to a type-only or namespace import", () => {
    const sourceFile = new Project({ useInMemoryFileSystem: true }).createSourceFile(
      "test.ts",
      `import { UuidModel } from "@webda/core";\nimport type { Model } from "@webda/models";\nimport * as models from "@webda/models";\n`
    );
    updateImports(sourceFile, { "@webda/core:UuidModel,ModelLink": "@webda/models" });
    expect(sourceFile.getImportDeclarations().map(d => d.getText())).toEqual([
      `import type { Model } from "@webda/models";`,
      `import * as models from "@webda/models";`,
      `import { UuidModel } from "@webda/models";`
    ]);
  });

  /**
   * Move the imports of a source
   * @param lines - the lines of the source
   * @returns the lines once migrated, without the empty ones
   */
  const move = (...lines: string[]) => {
    const sourceFile = new Project({ useInMemoryFileSystem: true }).createSourceFile("test.ts", lines.join("\n"));
    updateImports(sourceFile, replacePackages);
    return sourceFile.getFullText().split("\n").filter(Boolean);
  };

  test.each(["", ".js"])("moves the test classes, and their references, from lib/test%s", extension => {
    const from = `from "@webda/core/lib/test${extension}";`;
    expect(
      move(`import { WebdaTest, WebdaSimpleTest as Simple } ${from}`, `class A extends WebdaTest {}`, `new Simple();`)
    ).toEqual([
      `import { WebdaApplicationTest, WebdaInternalSimpleTest as Simple } from "@webda/core/lib/test/index.js";`,
      `class A extends WebdaApplicationTest {}`,
      `new Simple();`
    ]);
    // The new name is taken: the import keeps the previous one
    expect(
      move(`import { WebdaTest } ${from}`, `export class WebdaApplicationTest extends WebdaTest {}`).slice(0, 2)
    ).toEqual([
      `import { WebdaApplicationTest as WebdaTest } from "@webda/core/lib/test/index.js";`,
      `export class WebdaApplicationTest extends WebdaTest {}`
    ]);
  });

  test("moves the imports of a renamed file to the index", () => {
    const file = "@webda/postgres/lib/postgresstore";
    const index = `from "@webda/postgres";`;
    expect(move(`import PostgresStore from "${file}";`)).toEqual([`import { PostgresStore } ${index}`]);
    expect(move(`import Store, { PostgresParameters } from "${file}.js";`)).toEqual([
      `import { PostgresStore as Store, PostgresParameters } ${index}`
    ]);
    expect(move(`import type Store from "${file}";`)).toEqual([`import { type PostgresStore as Store } ${index}`]);
    expect(move(`import { GraphQLService } from "@webda/graphql/lib/graphql";`)).toEqual([
      `import { GraphQLService } from "@webda/graphql";`
    ]);
    // What the index does not export stays
    expect(move(`import { MemoryStore, Other } from "@webda/core/lib/stores/memory.js";`)).toEqual([
      `import { Other } from "@webda/core/lib/stores/memory.js";`,
      `import { MemoryStore } from "@webda/core";`
    ]);
    const all = `import * as store from "${file}";`;
    expect(move(all)).toEqual([all]);
  });

  test("only moves imports to names that the packages export", { timeout: 120000 }, () => {
    const root = resolve(import.meta.dirname, "../../..");
    const directories = new Map<string, string>();
    for (const directory of readdirSync(root)) {
      const path = join(root, directory, "package.json");
      if (existsSync(path)) directories.set(JSON.parse(readFileSync(path, "utf-8")).name, join(root, directory));
    }
    /**
     * Find a file of a package: the built one, or its source where the package is not built
     * @param name - the package name
     * @param file - its path in `lib`, without extension
     * @returns the path, undefined when there is no such file
     */
    const find = (name: string, file: string) =>
      [`lib/${file}.d.ts`, `src/${file}.ts`].map(path => join(directories.get(name)!, path)).find(existsSync);
    const project = new Project({
      compilerOptions: { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
    });
    const checker = project.getTypeChecker();
    const missing: string[] = [];
    for (const [source, target] of Object.entries(replacePackages)) {
      const [specifier, renamed] = target.split(":");
      const [, name, file = "index.js"] = /^(@webda\/[^/]+)(?:\/lib\/(.+))?$/.exec(specifier)!;
      const path = file.endsWith(".js") && find(name, file.slice(0, -3));
      if (!path) {
        missing.push(specifier);
        continue;
      }
      const symbol = project.addSourceFileAtPath(path).getSymbolOrThrow();
      const names = new Set(checker.compilerObject.getExportsOfModule(symbol.compilerSymbol).map(s => s.getName()));
      const wanted = renamed ?? source.split(":")[1] ?? "*";
      missing.push(
        ...wanted
          .split(",")
          .filter(n => !n.startsWith("*") && !names.has(n))
          .map(n => `${specifier}:${n}`)
      );
    }
    expect(missing).toEqual([]);

    // Only the files that do not exist anymore are left for the index
    const kept = Object.keys(RENAMED_FILES).filter(specifier => {
      const [name, file] = specifier.split("/lib/");
      return find(name, file) || !(find(name, `${file}.service`) ?? find(name, `${file}.model`));
    });
    expect(kept).toEqual([]);
  });
});
