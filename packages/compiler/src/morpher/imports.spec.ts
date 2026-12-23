import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { expect, suite, test } from "vitest";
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
});
