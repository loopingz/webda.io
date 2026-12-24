import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { migrateExpose } from "./expose.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

suite("migrateExpose", () => {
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
   * Run the module on a project
   * @param sources - content of the files, by name
   * @returns the migrated contents
   */
  function transformAll(sources: Record<string, string>): Record<string, string> {
    const project = new Project({ useInMemoryFileSystem: true });
    const files = Object.entries(sources).map(([name, source]) => project.createSourceFile(name, source));
    files.forEach(migrateExpose);
    return Object.fromEntries(files.map(file => [file.getBaseName(), file.getFullText()]));
  }

  /**
   * Run the module on a source
   * @param source - content of the file
   * @returns the migrated content
   */
  const transform = (source: string): string => transformAll({ "test.ts": source })["test.ts"];

  /**
   * Run the module on a fixture and on its output
   * @param name - name of the fixture
   */
  function checkFixture(name: string) {
    const expected = readFileSync(join(FIXTURES, `${name}.output.ts`), "utf-8");
    for (const file of [`${name}.ts`, `${name}.output.ts`]) {
      const sourceFile = new Project().addSourceFileAtPath(join(FIXTURES, file));
      migrateExpose(sourceFile);
      expect(sourceFile.getFullText(), file).toBe(expected);
      // Twice in the same project
      migrateExpose(sourceFile);
      expect(sourceFile.getFullText(), file).toBe(expected);
    }
  }

  test("keeps what every model exposed", () => {
    checkFixture("expose");
    expect(warnings()).toEqual([expect.stringMatching(/expose\.ts:\d+ Drawer is exposed and its parent was not/)]);
  });

  test("reports what it cannot translate and leaves it in place", () => {
    checkFixture("expose_untranslatable");
    const reported = warnings()
      .filter(warning => /expose_untranslatable\.ts:\d+ /.test(warning))
      .map(warning => warning.replace(/^.*\.ts:\d+ (@Expose of )?/, "").replace(/( is not migrated)?[.,:] .*$/, ""));
    expect(reported).toEqual([
      "Root",
      "Shorthand",
      "Spread",
      "Computed",
      "Expression",
      "Unknown",
      "Variable",
      "Static",
      "Reopened",
      "Base was not exposed but its subclasses are"
    ]);
  });

  test.each([
    ["{ create: true, update: true, delete: true }", '"create", "update", "patch", "delete"'],
    ["{ create: true, delete: true }", '"create", "delete"'],
    [
      "{ create: true, get: true, update: true, delete: true, query: true }",
      '"create", "get", "update", "patch", "delete", "query"'
    ],
    ["{ delete: true }", '"delete"'],
    ["{ update: true }", '"update", "patch"'],
    ["{ 'get': true, query: false }", '"get"']
  ])("translates restrict: %s", (restrict, list) => {
    expect(
      transform(`import { CoreModel, Expose } from "@webda/core";
@Expose({ restrict: ${restrict} })
export class A extends CoreModel {}
`)
    ).toBe(`import { CoreModel, Restrict } from "@webda/core";
@Restrict(${list})
export class A extends CoreModel {}
`);
    expect(warnings()).toEqual([]);
  });

  test("decides on the whole project before changing a file", () => {
    const sources = {
      "base.ts": `import { CoreModel, Expose } from "@webda/core";
@Expose({ restrict: { delete: true } })
export class Base extends CoreModel {}
`,
      "child.ts": `import { Base as Parent } from "./base";
export class Child extends Parent {}
`,
      "vault.ts": `import { CoreModel } from "@webda/core";
export class Vault extends CoreModel {}
export default class extends CoreModel {}
`,
      "mixin.ts": `import type { CoreModel } from "@webda/core";
import * as core from "@webda/core";
import { Vault } from "./vault";
export class Mixed extends Mixin(core.CoreModel) {}
export class SmallVault extends Vault {}
/** @WebdaModel */
export class Tagged {}
`,
      // The models of a test are not registered
      "test.spec.ts": `import { CoreModel, Expose } from "@webda/core";
import { Vault } from "./vault";
class Hidden extends CoreModel {}
export class Hidden2 extends CoreModel {}
@Expose() export class Shown extends CoreModel {}
@Expose() export class ShownVault extends Vault {}
`
    };
    const migrated = transformAll(sources);
    expect(migrated).toEqual({
      "base.ts": `import { CoreModel, Restrict } from "@webda/core";
@Restrict("delete")
export class Base extends CoreModel {}
`,
      "child.ts": sources["child.ts"],
      "vault.ts": `import { CoreModel, Restrict } from "@webda/core";
@Restrict
export class Vault extends CoreModel {}
@Restrict
export default class extends CoreModel {}
`,
      "mixin.ts": `import type { CoreModel } from "@webda/core";
import * as core from "@webda/core";
import { Vault } from "./vault";
import { Restrict } from "@webda/core";

@Restrict
export class Mixed extends Mixin(core.CoreModel) {}
export class SmallVault extends Vault {}
/** @WebdaModel */
@Restrict
export class Tagged {}
`,
      "test.spec.ts": sources["test.spec.ts"].replace("@Expose() export class Shown ", "export class Shown ")
    });
    // The parent is restricted: reported, and left in place
    expect(warnings()).toEqual([expect.stringMatching(/@Expose of ShownVault is not migrated, its parent Vault/)]);
    expect(transformAll(migrated)).toEqual(migrated);
  });

  test("changes nothing while a run would not tell the next one what is migrated", () => {
    const source = `import { CoreModel, Expose } from "@webda/core";
@Expose()
export class A extends CoreModel {}
@Expose({ root: true })
export class B extends CoreModel {}
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([
      expect.stringMatching(/@Expose of B is not migrated, root has no equivalent/),
      expect.stringMatching(/No @Expose is removed/)
    ]);
  });

  test("leaves the models without decorator alone once migrated", () => {
    // Undecorated: exposed in Webda 4, whether it was migrated or added since
    const migrated = `import { CoreModel, Restrict } from "@webda/core";
export class A extends CoreModel {}
@Restrict
export class B extends CoreModel {}
`;
    expect(transform(migrated)).toBe(migrated);
    expect(warnings()).toEqual([]);
    // Partly migrated
    expect(
      transform(`import { CoreModel, Expose, Restrict } from "@webda/core";
export class A extends CoreModel {}
@Restrict
export class B extends CoreModel {}
@Expose({ restrict: { get: true } })
export class C extends CoreModel {}
@Expose()
export class D extends B {}
@Expose()
@Restrict("get")
export class E extends CoreModel {}
`)
    ).toBe(`import { CoreModel, Expose, Restrict } from "@webda/core";
export class A extends CoreModel {}
@Restrict
export class B extends CoreModel {}
@Restrict("get")
export class C extends CoreModel {}
@Expose()
export class D extends B {}
@Expose()
@Restrict("get")
export class E extends CoreModel {}
`);
    expect(warnings()).toEqual([
      expect.stringMatching(/@Expose of D is not migrated, its parent B/),
      expect.stringMatching(/E has both/),
      expect.stringMatching(/both @Expose and @Restrict/)
    ]);
  });

  test("reports a project that exposes its models without saying so", () => {
    const source = `import { CoreModel } from "@webda/core";\nexport class A extends CoreModel {}\n`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([expect.stringMatching(/No @Expose in the project/)]);
  });

  test("handles the files added after the first run", () => {
    const project = new Project({ useInMemoryFileSystem: true });
    const source = `import { CoreModel, Expose } from "@webda/core";\n@Expose()\nexport class A extends CoreModel {}\n`;
    const first = project.createSourceFile("a.ts", source);
    migrateExpose(first);
    const second = project.createSourceFile("b.ts", source);
    migrateExpose(second);
    expect(second.getFullText()).toBe(first.getFullText());
    expect(second.getFullText()).not.toContain("Expose");
    // Nothing imports Expose anymore, what the first run read still counts
    const third = project.createSourceFile(
      "c.ts",
      `import { CoreModel } from "@webda/core";
import { A } from "./a";
export class B extends A {}
export class C extends CoreModel {}
`
    );
    migrateExpose(third);
    expect(third.getFullText()).toContain(
      'import { A } from "./a";\nexport class B extends A {}\n@Restrict\nexport class C'
    );
  });

  test("handles the imports", () => {
    expect(
      transform(`import { Expose } from "@webda/core";
import { CoreModel, Expose as Public } from "@webda/core";
@Expose
export class A extends CoreModel {}
@Other()
@Public()
export class B extends CoreModel {}
`)
    ).toBe(`import { CoreModel } from "@webda/core";
export class A extends CoreModel {}
@Other()
export class B extends CoreModel {}
`);
    // The name is taken, and Expose is still used
    expect(
      transform(`import { CoreModel, Expose } from "@webda/core";
import { Restrict } from "other";
export const kept = Expose;
@Restrict()
@Expose({ restrict: { get: true } })
export class A extends CoreModel {}
`)
    ).toBe(`import { CoreModel, Expose, Restrict as WebdaRestrict } from "@webda/core";
import { Restrict } from "other";
export const kept = Expose;
@Restrict()
@WebdaRestrict("get")
export class A extends CoreModel {}
`);
    expect(
      transform(`import { CoreModel, Expose } from "@webda/core";
import { Restrict } from "other";
@Restrict()
@Expose({ restrict: { get: true } })
export class A extends CoreModel {}
`)
    ).toContain(`import { CoreModel, Restrict as WebdaRestrict } from "@webda/core";`);
  });

  test("keeps the comments and the other decorators", () => {
    expect(
      transform(`import { Bean, CoreModel, Expose } from "@webda/core";
/** Doc */
@Expose() // public
export class A extends CoreModel {}
@Expose() @Bean
/** Later doc */
class B extends CoreModel {}
/** Hidden */
@Bean
/* here */ export class C extends CoreModel {}
`)
    ).toBe(`import { Bean, CoreModel, Restrict } from "@webda/core";
/** Doc */
// public
export class A extends CoreModel {}
@Bean
/** Later doc */
class B extends CoreModel {}
/** Hidden */
@Restrict
@Bean
/* here */ export class C extends CoreModel {}
`);
  });

  test("reports a decorator that is there twice", () => {
    const source = `import { CoreModel, Expose } from "@webda/core";
@Expose()
@Expose({ restrict: { get: true } })
export class A extends CoreModel {}
`;
    expect(transform(source)).toBe(source);
    expect(warnings()[0]).toMatch(/it is there twice/);
  });

  test("ignores the decorators of other packages", () => {
    const source = `import { Expose } from "class-transformer";\n@Expose()\nexport class A {}\n`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([]);
  });
});
