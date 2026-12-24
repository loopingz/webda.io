import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { type ExposeOptions, isExposeIncomplete, migrateExpose, summarizeExpose } from "./expose.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

/** What the module reads of the types of the framework */
const CORE = `export declare class CoreModel {}
export declare class User extends CoreModel {}
export type ModelParent<T> = { model: T };
export declare const Expose: any;
export declare const Restrict: any;
export declare const Action: any;
export declare const Bean: any;
export declare class Service {}
`;

suite("migrateExpose", () => {
  let logger: MemoryLogger;

  beforeEach(() => {
    logger = new MemoryLogger(useWorkerOutput());
  });

  afterEach(() => {
    logger.close();
  });

  const reported = (...levels: string[]) =>
    logger
      .getLogs()
      .filter(l => levels.includes(l.log!.level))
      .map(l => l.log!.args.join(" "));
  const warnings = () => reported("WARN", "ERROR");
  const errors = () => reported("ERROR");

  /**
   * A project with the types of the framework
   * @param sources - content of the files, by name
   * @param types - content of the other declaration files, by path
   * @returns the project
   */
  function projectOf(
    sources: Record<string, string>,
    types: Record<string, string> = { "/node_modules/@webda/core/index.d.ts": CORE }
  ): Project {
    const project = new Project({ useInMemoryFileSystem: true });
    for (const [path, source] of Object.entries(types)) {
      project.getFileSystem().writeFileSync(path, source);
    }
    Object.entries(sources).forEach(([name, source]) => project.createSourceFile(name, source));
    return project;
  }

  /**
   * Run the module on a project
   * @param project - the project
   * @param options - the options of the module
   * @returns the migrated contents, by name, and whether something is left to settle
   */
  function run(project: Project, options?: ExposeOptions): { files: Record<string, string>; incomplete: boolean } {
    const sources = project.getSourceFiles().filter(file => !file.isDeclarationFile());
    sources.forEach(file => migrateExpose(file, options));
    return {
      files: Object.fromEntries(sources.map(file => [file.getBaseName(), file.getFullText()])),
      incomplete: isExposeIncomplete(project)
    };
  }

  /**
   * Run the module on a project
   * @param sources - content of the files, by name
   * @returns the migrated contents
   */
  function transformAll(sources: Record<string, string>): Record<string, string> {
    return run(projectOf(sources)).files;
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
      const project = projectOf({ [file]: readFileSync(join(FIXTURES, file), "utf-8") });
      const sourceFile = project.getSourceFileOrThrow(file);
      migrateExpose(sourceFile);
      expect(sourceFile.getFullText(), file).toBe(expected);
      // Twice in the same project
      migrateExpose(sourceFile);
      expect(sourceFile.getFullText(), file).toBe(expected);
    }
  }

  test("keeps what every model exposed", () => {
    checkFixture("expose");
    expect(errors()).toEqual([]);
    expect(warnings()).toEqual(
      [
        "Drawer",
        "Folder",
        "Sheet",
        "SmallDrawer",
        "Annex",
        "Badge",
        "Chicken",
        "Egg",
        "SubDistrict",
        "PlainDistrict",
        "Alley"
      ].map(name =>
        expect.stringMatching(new RegExp(`/expose\\.ts:\\d+ ${name} is exposed, but Webda 3 gave it no REST route`))
      )
    );
  });

  test("reports what it cannot translate and leaves it in place", () => {
    checkFixture("expose_untranslatable");
    const names = errors()
      .filter(warning => /expose_untranslatable\.ts:\d+ /.test(warning))
      .map(warning =>
        warning
          .replace(/^.*\.ts:\d+ (@Expose of )?/, "")
          .replace(/( is not migrated)?[.,:] .*$/, "")
          .replace(/ was not .*$/, "")
      );
    expect(names).toEqual([
      "Orphan extends Missing",
      "Root",
      "Shorthand",
      "Spread",
      "Computed",
      "Expression",
      "Unknown",
      "Variable",
      "Static",
      "Reopened",
      "Base",
      "Lost",
      "SubCity"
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
      expect.stringMatching(/test\.ts:2 A has neither @Expose nor @Restrict/)
    ]);
  });

  test("asks when nothing tells a Webda 3 project from a migrated one", () => {
    const source = `import { CoreModel } from "@webda/core";\nexport class A extends CoreModel {}\n`;
    expect(run(projectOf({ "a.ts": source }))).toEqual({ files: { "a.ts": source }, incomplete: true });
    expect(errors()).toEqual([expect.stringMatching(/neither @Expose nor @Restrict.*--restrict-all/)]);
    // Nothing to protect
    const other = { "a.ts": `import { Service } from "@webda/core";\nexport class A extends Service {}\n` };
    expect(run(projectOf(other))).toEqual({ files: other, incomplete: false });
    // Told to
    const restricted = run(projectOf({ "a.ts": source }), { restrictAll: true });
    expect(restricted).toEqual({
      files: {
        "a.ts": `import { CoreModel, Restrict } from "@webda/core";\n@Restrict\nexport class A extends CoreModel {}\n`
      },
      incomplete: false
    });
    expect(errors().length).toBe(1);
  });

  test("never restricts a migrated project again", () => {
    const migrated = {
      "a.ts": `import { CoreModel, Restrict } from "@webda/core";
export class A extends CoreModel {}
@Restrict
export class B extends CoreModel {}
`
    };
    for (const options of [{}, { restrictAll: true }]) {
      expect(run(projectOf(migrated), options)).toEqual({ files: migrated, incomplete: false });
    }
    expect(reported("INFO")).toHaveLength(2);
    expect(reported("INFO")[0]).toMatch(/already migrated/);
    // Every model was exposed: nothing is left to tell it was migrated, the second run asks and changes nothing
    const first = run(
      projectOf({
        "a.ts": `import { CoreModel, Expose } from "@webda/core";\n@Expose()\nexport class A extends CoreModel {}\n`
      })
    );
    expect(first.incomplete).toBe(false);
    expect(run(projectOf(first.files))).toEqual({ files: first.files, incomplete: true });
  });

  test("settles a partly migrated project only when told to", () => {
    const sources = {
      "a.ts": `import { CoreModel, Expose, Restrict } from "@webda/core";
export class A extends CoreModel {}
export class SubA extends A {}
@Restrict
export class B extends CoreModel {}
@Expose()
export class C extends CoreModel {}
`
    };
    const first = run(projectOf(sources));
    expect(first.incomplete).toBe(true);
    expect(first.files["a.ts"]).toBe(`import { CoreModel, Restrict } from "@webda/core";
export class A extends CoreModel {}
export class SubA extends A {}
@Restrict
export class B extends CoreModel {}
export class C extends CoreModel {}
`);
    expect(errors().map(error => /:\d+ (\w+) has neither/.exec(error)?.[1])).toEqual(["A", "SubA"]);
    const all = run(projectOf(sources), { restrictAll: true });
    expect(all.incomplete).toBe(false);
    expect(all.files["a.ts"]).toContain("@Restrict\nexport class A extends");
    expect(all.files["a.ts"]).toContain("}\nexport class SubA");
  });

  test("restricts the models whatever the project imports of the framework", () => {
    const { files, incomplete } = run(
      projectOf(
        {
          "a.ts": `import * as core from "@webda/core";
@core.Expose({ restrict: { create: true } })
export class A extends core.CoreModel {}
@core.Expose
export class B extends core.CoreModel {}
export class C extends core.CoreModel {}
`,
          "b.ts": `import { Expose } from "@webda/core/lib/models/coremodel";
import { CoreModel as CM } from "@webda/core";
@Expose({ restrict: { get: true } })
export class D extends CM {}
export class E extends CM {}
const Base = mixin(CM);
export class F extends Base {}
function mixin<T extends new (...args: any[]) => object>(base: T) {
  return class extends base {};
}
`,
          // The compiler registers what this file exports
          "c.test.ts": `import { CoreModel } from "@webda/core";
export class G extends CoreModel {}
`
        },
        {
          "/node_modules/@webda/core/index.d.ts": CORE,
          "/node_modules/@webda/core/lib/models/coremodel.d.ts": CORE
        }
      )
    );
    expect(files).toEqual({
      "a.ts": `import * as core from "@webda/core";
import { Restrict } from "@webda/core";

@Restrict("create")
export class A extends core.CoreModel {}
export class B extends core.CoreModel {}
@Restrict
export class C extends core.CoreModel {}
`,
      "b.ts": `import { CoreModel as CM, Restrict } from "@webda/core";
@Restrict("get")
export class D extends CM {}
@Restrict
export class E extends CM {}
const Base = mixin(CM);
@Restrict
export class F extends Base {}
function mixin<T extends new (...args: any[]) => object>(base: T) {
  return class extends base {};
}
`,
      "c.test.ts": `import { CoreModel, Restrict } from "@webda/core";
@Restrict
export class G extends CoreModel {}
`
    });
    expect(incomplete).toBe(false);
    expect(warnings()).toEqual([]);
  });

  test("refuses to run without the types of the framework", () => {
    for (const source of [
      `import { CoreModel as CM, Expose } from "@webda/core";
@Expose()
export class A extends CM {}
export class B extends CM {}
`,
      `import { Expose } from "@webda/core/lib/models/coremodel";\n@Expose()\nexport class A {}\n`
    ]) {
      expect(run(projectOf({ "a.ts": source }, {}))).toEqual({ files: { "a.ts": source }, incomplete: true });
    }
    expect(errors()).toEqual(
      Array(2).fill(expect.stringMatching(/a\.ts: the types of @webda\/core cannot be resolved/))
    );
  });

  test("reports the classes whose base cannot be resolved, on every run", () => {
    const sources = {
      "a.ts": `import { CoreModel, Expose } from "@webda/core";
import { Base, OtherModel } from "missing";
import { Typed } from "typed";
@Expose()
export class A extends CoreModel {}
export class B extends Base {}
export class SubB extends B {}
export class C extends OtherModel {}
export class D extends Typed {}
class Internal extends Base {}
/** @WebdaModda */
export class Bean extends Base {}
/** @WebdaIgnore */
export class Ignored extends Base {}
export class Plain {}
export class Failure extends Error {}
`
    };
    const types = {
      "/node_modules/@webda/core/index.d.ts": CORE,
      "/node_modules/typed/index.d.ts": `import { Lost } from "nowhere";\nexport declare class Typed extends Lost {}\n`
    };
    const first = run(projectOf(sources, types));
    const names = () => errors().map(error => /a\.ts:\d+ (\w+) extends/.exec(error)?.[1]);
    expect(names()).toEqual(["B", "SubB", "D"]);
    expect(first.incomplete).toBe(true);
    expect(first.files["a.ts"]).toContain("@Restrict\nexport class C extends OtherModel");
    const second = run(projectOf(first.files, types));
    expect(second).toEqual({ files: first.files, incomplete: true });
    expect(names()).toEqual(["B", "SubB", "D", "B", "SubB", "D"]);
  });

  test("does not take the @Expose of another package for the one of the framework", () => {
    const source = `import { CoreModel, Expose as E } from "@webda/core";
import { Expose } from "./reexport";
@Expose()
export class A extends CoreModel {}
@E()
export class B extends CoreModel {}
export class C extends CoreModel {}
`;
    const { files, incomplete } = run(projectOf({ "a.ts": source }));
    expect(incomplete).toBe(true);
    expect(errors()).toEqual([expect.stringMatching(/@Expose of A is not migrated, it is not imported from @webda/)]);
    expect(files["a.ts"]).toContain("@Expose()\nexport class A");
    expect(files["a.ts"]).toContain("@Restrict\nexport class C");
  });

  test("tells what a model exposed without a route loses, and counts them", () => {
    const project = projectOf({
      "a.ts": `import { CoreModel, Expose, ModelParent } from "@webda/core";
@Expose()
export class City extends CoreModel {}
@Expose()
export class Drawer extends CoreModel {
  city: ModelParent<City>;
}
@Expose({ restrict: { create: true, delete: true } })
export class SubDrawer extends Drawer {}
export class PlainDrawer extends Drawer {}
@Expose()
export class Leaf extends CoreModel {
  drawer: ModelParent<SubDrawer>;
}
`
    });
    const { files, incomplete } = run(project);
    expect(files["a.ts"]).toBe(`import { CoreModel, Restrict, ModelParent } from "@webda/core";
export class City extends CoreModel {}
export class Drawer extends CoreModel {
  city: ModelParent<City>;
}
@Restrict
export class SubDrawer extends Drawer {}
@Restrict
export class PlainDrawer extends Drawer {}
@Restrict
export class Leaf extends CoreModel {
  drawer: ModelParent<SubDrawer>;
}
`);
    // Nothing is more exposed than it was: told, not failed
    expect(incomplete).toBe(false);
    const [sub, plain, leaf] = reported("WARN");
    for (const message of [sub, plain, leaf]) {
      expect(message).toMatch(/GraphQL get and query fields, mutations and subscriptions .* operations by id/);
      expect(message).toMatch(/adds REST routes that Webda 3 did not have/);
    }
    expect(sub).toMatch(/a\.ts:8 SubDrawer .* as it extends Drawer, which has a ModelParent/);
    expect(sub).toMatch(/its objects through the operations of Drawer/);
    expect(sub).toMatch(/replace it with @Restrict\("create", "delete"\)/);
    expect(plain).toMatch(/PlainDrawer .* remove the @Restrict/);
    expect(leaf).toMatch(/Leaf .* as its parent SubDrawer had none/);
    expect(leaf).not.toMatch(/through the operations of/);
    expect(summarizeExpose(project)).toMatch(/^3 exposed model\(s\) without a REST route/);
    // Migrated: nothing left to tell
    const migrated = projectOf(files);
    expect(run(migrated).files).toEqual(files);
    expect(summarizeExpose(migrated)).toBeUndefined();
    expect(summarizeExpose(new Project({ useInMemoryFileSystem: true }))).toBeUndefined();
  });

  test("cannot tell the route of a subclass whose root option is not readable", () => {
    const { files, incomplete } = run(
      projectOf({
        "a.ts": `import { CoreModel, Expose, ModelParent } from "@webda/core";
@Expose()
export class City extends CoreModel {}
@Expose()
export class Drawer extends CoreModel {
  city: ModelParent<City>;
}
@Expose({ root: true })
export class RootDrawer extends Drawer {}
@Expose({ root: isRoot() })
export class SubDrawer extends Drawer {}
@Expose()
export class Leaf extends CoreModel {
  drawer: ModelParent<RootDrawer>;
}
@Expose()
export class SubLeaf extends CoreModel {
  drawer: ModelParent<SubDrawer>;
}
export class Vault extends CoreModel {}
`
      })
    );
    expect(incomplete).toBe(true);
    expect(files["a.ts"]).toContain("@Expose({ root: true })\nexport class RootDrawer");
    expect(files["a.ts"]).toContain("@Expose({ root: isRoot() })\nexport class SubDrawer");
    expect(files["a.ts"]).toContain("}\nexport class Leaf");
    expect(files["a.ts"]).toContain("@Expose()\nexport class SubLeaf");
    expect(errors()).toEqual([
      expect.stringMatching(/@Expose of RootDrawer is not migrated, root/),
      expect.stringMatching(/@Expose of SubDrawer is not migrated, root/),
      expect.stringMatching(/@Expose of SubLeaf is not migrated, it cannot be told whether/)
    ]);
  });

  test("leaves the @Expose of a class whose base cannot be resolved", () => {
    const sources = {
      "a.ts": `import { CoreModel, Expose, ModelParent, Restrict } from "@webda/core";
import { Base } from "missing";
@Expose()
export class A extends Base {}
@Expose({ restrict: { create: true } })
export class B extends A {}
@Expose()
export class Leaf extends CoreModel {
  a: ModelParent<A>;
}
@Restrict
export class C extends Base {}
@Expose()
export class D extends CoreModel {}
`
    };
    const { files, incomplete } = run(projectOf(sources));
    expect(incomplete).toBe(true);
    expect(files["a.ts"]).toBe(sources["a.ts"].replace("@Expose()\nexport class D", "export class D"));
    expect(errors()).toEqual([
      expect.stringMatching(/a\.ts:3 @Expose of A is not migrated, what it extends \(Base\) cannot be resolved/),
      expect.stringMatching(/a\.ts:5 @Expose of B is not migrated, what it extends \(A\) cannot be resolved/),
      expect.stringMatching(/a\.ts:7 @Expose of Leaf is not migrated, it cannot be told whether/)
    ]);
  });

  test("does not take the @Restrict of another package for the one of the framework", () => {
    const { incomplete } = run(
      projectOf({
        "a.ts": `import { CoreModel, Expose, Restrict as Keep } from "@webda/core";
import { Restrict } from "other";
@Keep
export class A extends CoreModel {}
@Expose()
export class B extends CoreModel {}
@Restrict()
export class C extends CoreModel {}
`
      })
    );
    expect(incomplete).toBe(true);
    expect(errors()).toEqual([expect.stringMatching(/a\.ts:7 C has neither @Expose nor @Restrict/)]);
  });

  test("leaves a nested model alone once a person decided", () => {
    const sources = {
      "a.ts": `import { CoreModel, Expose, ModelParent, Restrict } from "@webda/core";
@Restrict
export class Vault extends CoreModel {}
@Restrict("create")
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
@Expose()
export class Shelf extends CoreModel {
  vault: ModelParent<Vault>;
}
@Expose({ root: true })
export class Root extends CoreModel {}
`
    };
    const { files } = run(projectOf(sources));
    expect(files["a.ts"]).toBe(sources["a.ts"].replace("@Expose()", "@Restrict"));
    expect(warnings()).toEqual([
      expect.stringMatching(/Shelf is exposed, but Webda 3 gave it no REST route/),
      expect.stringMatching(/@Expose of Root is not migrated, root has no equivalent/)
    ]);
  });

  test("handles the files added after the first run", () => {
    const project = projectOf({});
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
