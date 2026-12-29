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
   * @returns the class each error is about
   */
  const named = () => errors().flatMap(error => /^\S+\.ts:\d+ (?:@Expose of )?(\w+)/.exec(error)?.[1] ?? []);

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

  test("keeps what every model exposed", () => {
    const [source, expected] = ["expose.ts", "expose.output.ts"].map(name =>
      readFileSync(join(FIXTURES, name), "utf-8")
    );
    const project = projectOf({ "expose.ts": source });
    expect(run(project)).toEqual({ files: { "expose.ts": expected }, incomplete: false });
    // Twice in the same project
    expect(run(project)).toEqual({ files: { "expose.ts": expected }, incomplete: false });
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
    // Once migrated, nothing changes: told that it is finished, or not
    const again = { "expose.ts": expected };
    expect(run(projectOf(again), { acceptExposed: true })).toEqual({ files: again, incomplete: false });
    expect(errors()).toEqual([]);
    expect(run(projectOf(again))).toEqual({ files: again, incomplete: true });
    expect(named()).toEqual(["City", "Street", "Square", "Bridge", "Tunnel", "SubTask", "District", "Lane"]);
  });

  test("reports what it cannot translate and changes nothing", () => {
    const files = { "a.ts": readFileSync(join(FIXTURES, "expose_untranslatable.ts"), "utf-8") };
    // As many times as it runs
    for (let i = 1; i <= 2; i++) {
      expect(run(projectOf(files))).toEqual({ files, incomplete: true });
      expect(named()).toHaveLength(14 * i);
    }
    expect(named().slice(0, 14)).toEqual([
      "Orphan",
      "Root",
      "Shorthand",
      "Spread",
      "Computed",
      "Expression",
      "Unknown",
      "Variable",
      "Static",
      "SubRoot",
      "Reopened",
      "RootItem",
      "Lost",
      "SubCity"
    ]);
    const [last] = errors().slice(-1);
    expect(last).toMatch(/changed nothing/);
    // What would be left exposed
    expect(last.split("\n").slice(1)).toEqual([
      expect.stringMatching(/a\.ts:\d+ Closed$/),
      expect.stringMatching(/a\.ts:\d+ Base$/),
      expect.stringMatching(/a\.ts:\d+ Vault$/)
    ]);
  });

  test("asks how to hide a class without its subclasses", () => {
    const { files, incomplete } = run(
      projectOf({
        "a.ts": `import { CoreModel, Expose } from "@webda/core";
export abstract class Base extends CoreModel {}
@Expose()
export class City extends Base {}
export class Vault extends Base {}
`
      })
    );
    const todo = "TODO: decide what Webda 4 exposes of this class";
    expect(files["a.ts"]).toBe(`import { CoreModel, Restrict } from "@webda/core";
@Restrict("${todo}")
export abstract class Base extends CoreModel {}
export class City extends Base {}
@Restrict
export class Vault extends Base {}
`);
    expect(incomplete).toBe(true);
    expect(errors()).toEqual([expect.stringMatching(/a\.ts:2 Base was not reachable but its subclasses are/)]);
    // Until it is replaced, whatever is accepted
    expect(run(projectOf(files), { acceptExposed: true })).toEqual({ files, incomplete: true });
    expect(errors().slice(1)).toEqual([
      expect.stringMatching(/a\.ts:2 Base is not decided: it still has/),
      expect.stringMatching(/a\.ts:4 City is not decided because of Base \(\/a\.ts:2\)/),
      expect.stringMatching(/changed nothing/)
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
      "test.spec.ts": sources["test.spec.ts"].replaceAll("@Expose() ", "").replace(", Expose", "")
    });
    expect(warnings()).toEqual([]);
    expect(run(projectOf(migrated), { acceptExposed: true })).toEqual({ files: migrated, incomplete: false });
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
      expect.stringMatching(/changed nothing/)
    ]);
  });

  test("changes nothing in a partly migrated project until every model is decided", () => {
    const source = `import { CoreModel, Expose, Restrict } from "@webda/core";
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
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([
      expect.stringMatching(/@Expose of D is not migrated, its parent B/),
      expect.stringMatching(/E has both/),
      expect.stringMatching(/test\.ts:2 A has neither @Expose nor @Restrict/),
      expect.stringMatching(/changed nothing[^]*\n\/test\.ts:5 C$/)
    ]);
  });

  test("asks when nothing tells a Webda 3 project from a migrated one", () => {
    const source = `import { CoreModel } from "@webda/core";\nexport class A extends CoreModel {}\n`;
    expect(run(projectOf({ "a.ts": source }))).toEqual({ files: { "a.ts": source }, incomplete: true });
    expect(errors()).toEqual([
      expect.stringMatching(/a\.ts:2 A has neither @Expose nor @Restrict/),
      expect.stringMatching(/--restrict-all .* --accept-exposed/)
    ]);
    // Nothing to protect
    const other = { "a.ts": `import { Service } from "@webda/core";\nexport class A extends Service {}\n` };
    expect(run(projectOf(other))).toEqual({ files: other, incomplete: false });
    // Told one or the other
    expect(run(projectOf({ "a.ts": source }), { acceptExposed: true })).toEqual({
      files: { "a.ts": source },
      incomplete: false
    });
    expect(run(projectOf({ "a.ts": source }), { restrictAll: true })).toEqual({
      files: {
        "a.ts": `import { CoreModel, Restrict } from "@webda/core";\n@Restrict\nexport class A extends CoreModel {}\n`
      },
      incomplete: false
    });
    expect(errors().length).toBe(2);
  });

  test("never changes a migrated project again", () => {
    const files = {
      "a.ts": `import { CoreModel, Restrict } from "@webda/core";
export class A extends CoreModel {}
@Restrict
export class B extends CoreModel {}
`
    };
    for (const options of [{}, { restrictAll: true }]) {
      expect(run(projectOf(files), options)).toEqual({ files, incomplete: true });
    }
    expect(named()).toEqual(["A", "A"]);
    expect(run(projectOf(files), { acceptExposed: true })).toEqual({ files, incomplete: false });
    expect(reported("INFO")).toEqual([expect.stringMatching(/^1 model\(s\) .* taken as exposed on purpose/)]);
    // Every model was exposed: the same
    const first = run(
      projectOf({
        "a.ts": `import { CoreModel, Expose } from "@webda/core";\n@Expose()\nexport class A extends CoreModel {}\n`
      })
    );
    expect(first.incomplete).toBe(false);
    expect(run(projectOf(first.files))).toEqual({ files: first.files, incomplete: true });
    expect(run(projectOf(first.files), { acceptExposed: true })).toEqual({ files: first.files, incomplete: false });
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
@Restrict("create")
export class D extends CoreModel {}
export class SubD extends D {}
`
    };
    expect(run(projectOf(sources))).toEqual({ files: sources, incomplete: true });
    expect(named()).toEqual(["A", "SubA", "SubD"]);
    const all = run(projectOf(sources), { restrictAll: true });
    expect(all.incomplete).toBe(false);
    expect(all.files["a.ts"]).toBe(`import { CoreModel, Restrict } from "@webda/core";
@Restrict
export class A extends CoreModel {}
export class SubA extends A {}
@Restrict
export class B extends CoreModel {}
export class C extends CoreModel {}
@Restrict("create")
export class D extends CoreModel {}
@Restrict
export class SubD extends D {}
`);
    const accepted = run(projectOf(sources), { acceptExposed: true });
    expect(accepted.incomplete).toBe(false);
    expect(accepted.files["a.ts"]).toBe(
      sources["a.ts"].replace("@Expose()\n", "").replace("CoreModel, Expose,", "CoreModel,")
    );
  });

  /** A nested model that has to be settled, and a class that inherits it */
  const interrupted = `import { CoreModel, Expose, ModelParent } from "@webda/core";
const R = { create: true };
@Expose({ restrict: { delete: true } })
export class City extends CoreModel {}
@Expose({ restrict: R })
export class Drawer extends CoreModel {
  city: ModelParent<City>;
}
export class PlainDrawer extends Drawer {}
@Expose()
export class Leaf extends CoreModel {
  drawer: ModelParent<PlainDrawer>;
}
export class Vault extends CoreModel {}
`;

  test("decides on the models that depend on a reported one in a second run", () => {
    const first = run(projectOf({ "a.ts": interrupted }));
    expect(first).toEqual({ files: { "a.ts": interrupted }, incomplete: true });
    expect(errors()).toEqual([
      expect.stringMatching(/a\.ts:5 @Expose of Drawer is not migrated, restrict is not an object literal/),
      expect.stringMatching(/a\.ts:9 PlainDrawer is not decided because of Drawer \(\/a\.ts:5\)/),
      expect.stringMatching(/a\.ts:10 Leaf is not decided because of Drawer \(\/a\.ts:5\)/),
      expect.stringMatching(/changed nothing[^]*\n\/a\.ts:3 City\n\/a\.ts:14 Vault$/)
    ]);
    const second = run(projectOf({ "a.ts": interrupted.replace("restrict: R", "restrict: { create: true }") }));
    expect(second.incomplete).toBe(false);
    expect(second.files["a.ts"]).toBe(`import { CoreModel, Restrict, ModelParent } from "@webda/core";
const R = { create: true };
@Restrict("delete")
export class City extends CoreModel {}
@Restrict("create")
export class Drawer extends CoreModel {
  city: ModelParent<City>;
}
@Restrict
export class PlainDrawer extends Drawer {}
@Restrict
export class Leaf extends CoreModel {
  drawer: ModelParent<PlainDrawer>;
}
@Restrict
export class Vault extends CoreModel {}
`);
    expect(warnings().slice(-2)).toEqual([
      expect.stringMatching(/PlainDrawer is exposed, but .* as it extends Drawer/),
      expect.stringMatching(/Leaf is exposed, but .* as its parent PlainDrawer/)
    ]);
  });

  test("does not take a project whose last @Expose was replaced by hand for a migrated one", () => {
    // Replaced on the reported class only: the others still have theirs
    const byHand = interrupted
      .replace("@Expose({ restrict: R })", '@Restrict("create")')
      .replace("Expose, ModelParent", "Expose, ModelParent, Restrict");
    expect(run(projectOf({ "a.ts": byHand }))).toEqual({ files: { "a.ts": byHand }, incomplete: true });
    expect(errors()).toEqual([
      expect.stringMatching(/a\.ts:10 Leaf is not decided because of PlainDrawer/),
      expect.stringMatching(/a\.ts:9 PlainDrawer has neither .* no REST route, as it extends Drawer, which has/),
      expect.stringMatching(/a\.ts:14 Vault has neither/),
      expect.stringMatching(/changed nothing/)
    ]);
    // Then everywhere, and the import dropped
    const finished = byHand
      .replace("@Expose({ restrict: { delete: true } })", '@Restrict("delete")')
      .replace("@Expose()", "@Restrict")
      .replace("Expose, ", "");
    expect(run(projectOf({ "a.ts": finished }))).toEqual({ files: { "a.ts": finished }, incomplete: true });
    expect(named().slice(-2)).toEqual(["PlainDrawer", "Vault"]);
    // Accepted: still told
    expect(run(projectOf({ "a.ts": finished }), { acceptExposed: true }).incomplete).toBe(false);
    expect(reported("WARN")).toEqual([
      expect.stringMatching(/a\.ts:9 PlainDrawer is left exposed as you asked, .* as it extends Drawer/)
    ]);
  });

  test("restricts a subclass without route in a project holding both decorators from the start", () => {
    const { files, incomplete } = run(
      projectOf({
        "a.ts": `import { CoreModel, Expose, ModelParent, Restrict } from "@webda/core";
@Restrict
export class Vault extends CoreModel {}
@Expose()
export class City extends CoreModel {}
@Expose({ restrict: { create: true } })
export class Drawer extends CoreModel {
  city: ModelParent<City>;
}
export class PlainDrawer extends Drawer {}
`
      })
    );
    expect(incomplete).toBe(false);
    expect(files["a.ts"]).toContain('@Restrict("create")\nexport class Drawer');
    expect(files["a.ts"]).toContain("@Restrict\nexport class PlainDrawer");
  });

  test("adds no route silently, whatever the project holds", { timeout: 600000 }, () => {
    /*
     * One project out of `EXPOSE_STRIDE`: 1 runs them all, in some minutes. The daily run of the CI takes twice as
     * many as a pull request.
     * City <- Drawer (nested) <- SubDrawer (extends it) <- Leaf (nested under SubDrawer): each one as Webda 3 had it,
     * then at most one of them changed by hand
     */
    const NAMES = ["City", "Drawer", "SubDrawer", "Leaf"] as const;
    const BODIES = {
      City: "extends CoreModel {}",
      Drawer: "extends CoreModel { city: ModelParent<City>; }",
      SubDrawer: "extends Drawer {}",
      Leaf: "extends CoreModel { drawer: ModelParent<SubDrawer>; }"
    };
    const WEBDA3 = ["", "@Expose()", "@Expose({ restrict: R })", "@Expose({ root: true })"];
    const BY_HAND = ["", "@Restrict", '@Restrict("create")'];
    /**
     * The REST routes of Webda 3, from its rules: a model is a root without parent, or by its option; the others are
     * listed under their parent, except when the class they extend has one
     */
    const webda3Routes = ([city, drawer, sub, leaf]: string[]): boolean[] => {
      const isRoot = (decorator: string) => decorator.includes("root");
      const cityRoute = city !== "";
      const drawerRoute = drawer !== "" && (isRoot(drawer) || cityRoute);
      const subRoute = isRoot(sub || drawer);
      const leafRoute = leaf !== "" && (isRoot(leaf) || subRoute);
      return [cityRoute, drawerRoute, subRoute, leafRoute];
    };
    const cases: { before: string[]; decorators: string[]; decided?: number }[] = [];
    for (let i = 0; i < WEBDA3.length ** NAMES.length; i++) {
      const before = NAMES.map((_name, n) => WEBDA3[Math.floor(i / WEBDA3.length ** n) % WEBDA3.length]);
      cases.push({ before, decorators: before });
      NAMES.forEach((_name, n) =>
        BY_HAND.filter(decorator => decorator !== before[n]).forEach(decorator =>
          // Written by a person on this class: what it exposes is their decision
          cases.push({
            before,
            decorators: before.with(n, decorator),
            decided: decorator.includes("(") ? n : undefined
          })
        )
      );
    }
    const stride = Number(process.env.EXPOSE_STRIDE || 193);
    const silent: string[] = [];
    let settled = 0;
    const sampled = cases.filter((_case, index) => index % stride === 0);
    for (const { before, decorators, decided } of sampled) {
      const routes = webda3Routes(before);
      let source = `import { CoreModel, Expose, ModelParent, Restrict } from "@webda/core";
const R = { create: true };
${NAMES.map((name, n) => `${decorators[n]}\nexport class ${name} ${BODIES[name]}`).join("\n")}
`;
      // As it is, once the options are readable, then told what to do of the others
      for (const options of [{}, {}, { restrictAll: true }]) {
        // A logger keeps its last messages only
        logger.close();
        logger = new MemoryLogger(useWorkerOutput());
        const { files, incomplete } = run(projectOf({ "a.ts": source }), options);
        source = files["a.ts"];
        const messages = errors().join("\n");
        const hidden = (name: string): boolean =>
          new RegExp(`@Restrict\\nexport class ${name} `).test(source) || (name === "SubDrawer" && hidden("Drawer"));
        NAMES.forEach((name, n) => {
          if (routes[n] || hidden(name) || n === decided) return;
          if (!incomplete || !new RegExp(`a\\.ts:\\d+ (@Expose of )?${name}\\b`).test(messages)) {
            silent.push(`${name} in ${JSON.stringify(decorators)}, webda 3: ${JSON.stringify(before)}\n${source}`);
          }
        });
        if (!incomplete) settled++;
        source = source.replaceAll("restrict: R", "restrict: { create: true }");
      }
    }
    expect(silent).toEqual([]);
    // The runs that report everything would prove nothing
    expect(settled).toBeGreaterThan(sampled.length / 3);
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
    expect(names().filter(name => name)).toEqual(["B", "SubB", "D", "B", "SubB", "D"]);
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
    expect(errors()).toEqual([
      expect.stringMatching(/@Expose of A is not migrated, it is not imported from @webda/),
      expect.stringMatching(/changed nothing[^]*\n\/a\.ts:7 C$/)
    ]);
    expect(files["a.ts"]).toBe(source);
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
      expect(message).toMatch(
        /get and query fields, .* subscriptions and the relation fields of the other types to it/
      );
      expect(message).toMatch(/adds REST routes that Webda 3 did not have/);
    }
    expect(sub).toMatch(/a\.ts:8 SubDrawer .* as it extends Drawer, which has a ModelParent/);
    // Only what Webda 3 left open
    expect(sub).toMatch(/its update mutations, .*operations by id \(get, update, patch, query, its actions\)/);
    expect(plain).toMatch(/its create, update, delete mutations, /);
    expect(sub).toMatch(/its objects through the operations of Drawer/);
    expect(sub).toMatch(/replace it with @Restrict\("create", "delete"\)/);
    expect(plain).toMatch(/PlainDrawer .* remove the @Restrict/);
    expect(leaf).toMatch(/Leaf .* as its parent SubDrawer had none/);
    expect(leaf).not.toMatch(/through the operations of/);
    expect(summarizeExpose(project)).toMatch(/^3 exposed model\(s\) without a REST route/);
    // Migrated: nothing left to tell
    const migrated = projectOf(files);
    expect(run(migrated, { acceptExposed: true })).toEqual({ files, incomplete: false });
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
    expect(files["a.ts"]).toContain("@Expose({ root: isRoot() })\nexport class SubDrawer");
    expect(errors()).toEqual([
      expect.stringMatching(/@Expose of RootDrawer is not migrated, root/),
      expect.stringMatching(/@Expose of SubDrawer is not migrated, root/),
      expect.stringMatching(/Leaf is not decided because of RootDrawer/),
      expect.stringMatching(/SubLeaf is not decided because of SubDrawer/),
      expect.stringMatching(/changed nothing[^]*\n\/a\.ts:20 Vault$/)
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
    expect(files).toEqual(sources);
    expect(errors()).toEqual([
      expect.stringMatching(/a\.ts:3 @Expose of A is not migrated, what it extends \(Base\) cannot be resolved/),
      expect.stringMatching(/a\.ts:5 @Expose of B is not migrated, what it extends \(A\) cannot be resolved/),
      expect.stringMatching(/a\.ts:7 Leaf is not decided because of A/),
      expect.stringMatching(/changed nothing/)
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
    expect(named()).toEqual(["C"]);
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
`
    };
    const { files, incomplete } = run(projectOf(sources));
    expect(incomplete).toBe(false);
    expect(files["a.ts"]).toBe(
      sources["a.ts"]
        .replace("@Expose()", "@Restrict")
        .replace("Expose, ModelParent, Restrict", "ModelParent, Restrict")
    );
    expect(warnings()).toEqual([expect.stringMatching(/Shelf is exposed, but Webda 3 gave it no REST route/)]);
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

  test("tells the ModelParent it cannot follow", () => {
    const nested = (type: string, header = "", name = "Drawer") =>
      `import { CoreModel, Expose, type ModelParent } from "@webda/core";\n${header}` +
      `@Expose()\nexport class ${name} extends CoreModel {\n  parent: ${type};\n}\n`;
    // Not a relation to a parent
    expect(transform(nested("Set<string>"))).toContain(`"@webda/core";\nexport class Drawer`);
    expect(errors()).toEqual([]);
    // A parent that no file declares, is not a class, is not given, or comes from another package
    for (const [type, header] of [
      ["ModelParent<Missing>", ""],
      ["ModelParent<string>", ""],
      ["ModelParent", ""],
      ["ModelParent<Foreign>", `import { Foreign } from "foreign";\n`]
    ]) {
      const source = nested(type, header);
      const before = errors().length;
      const { files, incomplete } = run(
        projectOf(
          { "test.ts": source },
          {
            "/node_modules/@webda/core/index.d.ts": CORE,
            "/node_modules/foreign/index.d.ts": "export declare class Foreign {}"
          }
        )
      );
      expect(files["test.ts"], type).toBe(source);
      expect(incomplete, type).toBe(true);
      expect(errors()[before], type).toMatch(
        /@Expose of Drawer is not migrated, it cannot be told whether Webda 3 gave/
      );
    }
  });

  test("does not decide on a subclass of a model whose route cannot be told", () => {
    const source = `import { CoreModel, Expose, type ModelParent } from "@webda/core";
@Expose()
export class Drawer extends CoreModel {
  vault: ModelParent<Missing>;
}
export class SmallDrawer extends Drawer {}
`;
    expect(transform(source)).toBe(source);
    expect(errors()).toEqual([
      expect.stringMatching(/@Expose of Drawer is not migrated, it cannot be told/),
      expect.stringMatching(/SmallDrawer is not decided because of Drawer/),
      expect.stringContaining("The expose module changed nothing")
    ]);
  });

  test("gives no route to a model nested under one that is not registered", () => {
    const output = transform(`import { CoreModel, Expose, type ModelParent } from "@webda/core";
@Expose()
class Vault extends CoreModel {}
@Expose({ restrict: { create: true, update: true, delete: true } })
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
`);
    expect(output).toContain("@Restrict\nexport class Drawer");
    // No mutation was left to lose
    expect(warnings()).toEqual([expect.stringContaining("its get and query fields, its subscriptions")]);
  });

  test.each([
    ["options kept in a variable", "@Expose(options)"],
    ["a root option kept in a variable", "@Expose({ root })"],
    ["a computed root option", "@Expose({ root: isRoot() })"],
    ["a root option set to false", "@Expose({ root: false })"],
    ["a spread", "@Expose({ ...options })"],
    ["a static Expose", ""]
  ])("does not decide on a model nested under one with %s", (_, decorator) => {
    const source = `import { CoreModel, Expose, type ModelParent } from "@webda/core";
${decorator}
export class Vault extends CoreModel {
  ${decorator ? "" : "static Expose = {};"}
}
@Expose()
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
`;
    expect(transform(source)).toBe(source);
    expect(named()).toEqual(expect.arrayContaining(["Vault", "Drawer"]));
  });

  test("reads the @Expose inherited from a class without name", () => {
    const files = transformAll({
      "base.ts": `import { CoreModel, Expose } from "@webda/core";
@Expose({ restrict: { delete: true } })
export default class extends CoreModel {}
`,
      "test.ts": `import Base from "./base";\nexport class City extends Base {}\n`
    });
    expect(files["base.ts"]).toContain(`@Restrict("delete")\nexport default class`);
    expect(files["test.ts"]).toBe(`import Base from "./base";\nexport class City extends Base {}\n`);
    expect(errors()).toEqual([]);
  });

  test("keeps the restrictions that a person wrote with a constant or left to decide", () => {
    const written = `import { CoreModel, Expose, Restrict } from "@webda/core";
const DELETE = "delete";
@Restrict(DELETE, "create")
export class Vault extends CoreModel {}
@Expose()
export class City extends CoreModel {}
`;
    expect(transform(written)).toContain(`@Restrict(DELETE, "create")\nexport class Vault`);
    expect(errors()).toEqual([]);
    // Its parent is not decided either
    const pending = `import { CoreModel, Expose, Restrict } from "@webda/core";
@Expose(options)
export class Base extends CoreModel {}
@Restrict("TODO: decide what Webda 4 exposes of this class")
export class Child extends Base {}
`;
    expect(transform(pending)).toBe(pending);
    expect(named()).toEqual(["Base", "Child"]);
  });

  test("leaves a model a person restricted out of what depends on an undecided one", () => {
    const source = `import { CoreModel, Expose, Restrict, type ModelParent } from "@webda/core";
@Expose(options)
export class Vault extends CoreModel {}
@Restrict("get")
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
`;
    expect(transform(source)).toBe(source);
    expect(named()).toEqual(["Vault"]);
  });

  test("waits for the parent that nothing tells about", () => {
    const source = `import { CoreModel, Expose, Restrict, type ModelParent } from "@webda/core";
export const kept = Restrict;
export class Vault extends CoreModel {}
@Expose()
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
`;
    expect(transform(source)).toBe(source);
    expect(errors()).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Vault has neither @Expose nor @Restrict"),
        expect.stringContaining("Drawer is not decided because of Vault")
      ])
    );
  });

  test("warns when it cannot tell the route of a model accepted as exposed", () => {
    const source = `import { CoreModel, Restrict, type ModelParent } from "@webda/core";
@Restrict
export class Secret extends CoreModel {}
export class Drawer extends CoreModel {
  vault: ModelParent<Missing>;
}
`;
    const { files, incomplete } = run(projectOf({ "test.ts": source }), { acceptExposed: true });
    expect(files["test.ts"]).toBe(source);
    expect(incomplete).toBe(false);
    expect(warnings()).toEqual([expect.stringMatching(/Drawer is left exposed .* or none, it cannot be told$/)]);
  });

  test("reports and counts a model once, whatever the files added later", () => {
    const nested = (
      vault: string,
      drawer: string
    ) => `import { CoreModel, Expose, type ModelParent } from "@webda/core";
export class ${vault} extends CoreModel {}
@Expose()
export class ${drawer} extends CoreModel {
  vault: ModelParent<${vault}>;
}
`;
    const project = projectOf({});
    migrateExpose(project.createSourceFile("a.ts", nested("Vault", "Drawer")));
    expect(warnings()).toHaveLength(1);
    expect(summarizeExpose(project)).toMatch(/^1 exposed model/);
    // Not migrated yet when the second file is read
    const first = project.createSourceFile("b.ts", nested("Safe", "Tray"));
    const second = project.createSourceFile("c.ts", nested("Box", "Lid"));
    migrateExpose(first);
    project.createSourceFile("d.ts", `import { Expose } from "@webda/core";\nexport const kept = Expose;\n`);
    migrateExpose(project.getSourceFileOrThrow("d.ts"));
    migrateExpose(second);
    expect(warnings().map(warning => /\d+ (\w+) is exposed/.exec(warning)?.[1])).toEqual(["Drawer", "Tray", "Lid"]);
    expect(summarizeExpose(project)).toMatch(/^3 exposed model/);
  });
});
