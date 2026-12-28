import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkModuleContent,
  checkModuleImport,
  findDeclaredModules,
  findPackageFolder,
  getImportablePackages,
  mergeModuleSources,
  ModuleConflictError,
  moduleDependsOn,
  type ModuleSource
} from "./modules.js";

@suite
class ModulesTest {
  roots: string[] = [];

  afterEach() {
    this.roots.forEach(root => rmSync(root, { recursive: true, force: true }));
    this.roots = [];
  }

  /**
   * Create a folder with files
   * @param files - the files by relative path: an object is written as JSON
   * @returns the real folder
   */
  tree(files: Record<string, any>): string {
    // native: on Windows the JS realpath keeps 8.3 short names
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-modules-")));
    this.roots.push(root);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content));
    }
    return root;
  }

  /**
   * Summary of the modules found
   * @param root - the tree
   * @param appPath - the application folder in the tree
   * @param dev - whether the development dependencies are admitted
   * @returns one line per module
   */
  declared(root: string, appPath: string = "app", dev: boolean = false): string[] {
    return findDeclaredModules(join(root, appPath), { dev }).modules.map(
      ({ name, version, via, section, dev: development, folder }) =>
        `${name}@${version} ${via.join(">")} ${section}${development ? " dev" : ""} ${folder.substring(root.length + 1).replace(/\\/g, "/")}`
    );
  }

  @test
  declaredModules() {
    const root = this.tree({
      "app/package.json": {
        name: "app",
        dependencies: { direct: "*", plain: "*", "@scope/linked": "*", app: "*", absent: "*" },
        optionalDependencies: { optional: "*", direct: "*" },
        peerDependencies: { peer: "*" },
        devDependencies: { tool: "*", direct: "*" },
        bundledDependencies: ["direct"],
        webda: { overrides: ["A/Type", 12] }
      },
      // A package depending on itself
      "app/node_modules/app/package.json": { name: "app" },
      "app/node_modules/direct/package.json": {
        name: "direct",
        version: "1.2.3",
        dependencies: { nested: "*", hoisted: "*" },
        devDependencies: { "dev-of-module": "*" }
      },
      "app/node_modules/direct/webda.module.json": {},
      // Nested in the module that declares it, and depending back on it
      "app/node_modules/direct/node_modules/nested/package.json": {
        name: "nested",
        version: "2.0.0",
        dependencies: { direct: "*" }
      },
      "app/node_modules/direct/node_modules/nested/webda.module.json": {},
      // Hoisted above the application, where it does not see the packages of the application
      "node_modules/hoisted/package.json": { peerDependencies: { direct: "*" } },
      "node_modules/hoisted/webda.module.json": {},
      "node_modules/dev-of-module/package.json": { name: "dev-of-module" },
      "node_modules/dev-of-module/webda.module.json": {},
      // Not a module: the module it depends on is not admitted
      "app/node_modules/plain/package.json": { name: "plain", dependencies: { behind: "*" } },
      "app/node_modules/plain/node_modules/behind/package.json": { name: "behind" },
      "app/node_modules/plain/node_modules/behind/webda.module.json": {},
      // Installed but declared by nobody
      "app/node_modules/undeclared/package.json": { name: "undeclared" },
      "app/node_modules/undeclared/webda.module.json": {},
      "packages/linked/package.json": {
        name: "@scope/linked",
        version: "3.0.0",
        optionalDependencies: { direct: "*" }
      },
      "packages/linked/webda.module.json": {},
      "app/node_modules/optional/package.json": "[]",
      "app/node_modules/optional/webda.module.json": {},
      "app/node_modules/peer/package.json": { name: "peer", version: "1.0.0" },
      "app/node_modules/peer/webda.module.json": {},
      "app/node_modules/tool/package.json": { name: "tool", version: "1.0.0", dependencies: { "tool-module": "*" } },
      "app/node_modules/tool/webda.module.json": {},
      "app/node_modules/tool-module/package.json": { name: "tool-module", version: "1.0.0" },
      "app/node_modules/tool-module/webda.module.json": {},
      "app/node_modules/@scope/.keep": ""
    });
    // A workspace package is a link, and the dependencies of a link are looked up from its real folder
    symlinkSync(join(root, "packages/linked"), join(root, "app/node_modules/@scope/linked"), "junction");
    mkdirSync(join(root, "packages/linked/node_modules"), { recursive: true });
    symlinkSync(join(root, "app/node_modules/direct"), join(root, "packages/linked/node_modules/direct"), "junction");
    const production = [
      "@scope/linked@3.0.0 app>@scope/linked dependencies packages/linked",
      "direct@1.2.3 app>direct dependencies app/node_modules/direct",
      "optional@ app>optional optionalDependencies app/node_modules/optional",
      "peer@1.0.0 app>peer peerDependencies app/node_modules/peer",
      "hoisted@ app>direct>hoisted dependencies node_modules/hoisted",
      "nested@2.0.0 app>direct>nested dependencies app/node_modules/direct/node_modules/nested"
    ];
    assert.deepStrictEqual(this.declared(root), production);
    assert.deepStrictEqual(this.declared(root, "app", true), [
      ...production,
      "tool@1.0.0 app>tool devDependencies dev app/node_modules/tool",
      "tool-module@1.0.0 app>tool>tool-module dependencies dev app/node_modules/tool-module"
    ]);
    // A folder of the application without package.json belongs to the package around it
    mkdirSync(join(root, "app/test/fixture"), { recursive: true });
    assert.deepStrictEqual(this.declared(root, "app/test/fixture"), production);
    const result = findDeclaredModules(join(root, "app/test/fixture"));
    assert.deepStrictEqual(result.application, { name: "app", folder: join(root, "app"), overrides: ["A/Type"] });

    const { modules } = findDeclaredModules(join(root, "app"));
    const folder = (name: string) => modules.find(module => module.name === name)!.folder;
    assert.ok(moduleDependsOn(modules, folder("direct"), folder("nested")));
    assert.ok(moduleDependsOn(modules, folder("@scope/linked"), folder("nested")));
    // direct and nested depend on each other
    assert.ok(moduleDependsOn(modules, folder("nested"), folder("direct")));
    assert.ok(moduleDependsOn(modules, folder("direct"), folder("hoisted")));
    assert.ok(!moduleDependsOn(modules, folder("hoisted"), folder("direct")));
    assert.ok(!moduleDependsOn(modules, folder("nested"), folder("peer")));
    assert.ok(!moduleDependsOn(modules, folder("direct"), folder("peer")));
    assert.ok(!moduleDependsOn(modules, "/unknown", folder("peer")));

    assert.strictEqual(
      findPackageFolder("hoisted", join(root, "app/node_modules/direct")),
      join(root, "node_modules/hoisted")
    );
    assert.strictEqual(findPackageFolder("webda-not-installed", join(root, "app")), undefined);
  }

  @test
  copiesOfOnePackage() {
    const base = (version: string) => ({ name: "base", version });
    const root = this.tree({
      "app/package.json": { name: "app", dependencies: { base: "*", same: "*", older: "*" } },
      "app/node_modules/base/package.json": base("2.0.0"),
      "app/node_modules/base/webda.module.json": {},
      "app/node_modules/same/package.json": { name: "same", version: "1.0.0", dependencies: { base: "*" } },
      "app/node_modules/same/webda.module.json": {},
      "app/node_modules/same/node_modules/base/package.json": base("2.0.0"),
      "app/node_modules/same/node_modules/base/webda.module.json": {},
      "app/node_modules/older/package.json": { name: "older", version: "1.0.0", dependencies: { base: "*" } },
      "app/node_modules/older/webda.module.json": {},
      "app/node_modules/older/node_modules/base/package.json": base("1.0.0"),
      "app/node_modules/older/node_modules/base/webda.module.json": {}
    });
    // The same version is one module, another version is not
    assert.deepStrictEqual(this.declared(root), [
      "base@2.0.0 app>base dependencies app/node_modules/base",
      "older@1.0.0 app>older dependencies app/node_modules/older",
      "same@1.0.0 app>same dependencies app/node_modules/same",
      "base@1.0.0 app>older>base dependencies app/node_modules/older/node_modules/base"
    ]);
    const { modules } = findDeclaredModules(join(root, "app"));
    const [first, , same, old] = modules.map(module => module.folder);
    assert.ok(moduleDependsOn(modules, same, first));
    const module = { moddas: { "Base/Service": { Import: "lib/base:Service" } } };
    assert.throws(
      () =>
        mergeModuleSources([
          { name: "base", folder: first, module },
          { name: "base", folder: old, via: modules[3].via, module }
        ]),
      (err: any) =>
        err.message ===
        `The modda 'Base/Service' is declared by two packages named 'base', reached through '${first}' and ` +
          "'app > older > base': keep a single version of the package in the application and its modules"
    );
  }

  @test
  importablePackages() {
    const root = this.tree({
      "package.json": {
        name: "app",
        dependencies: { a: "*" },
        peerDependencies: { b: "*" },
        devDependencies: { c: "*" }
      }
    });
    assert.deepStrictEqual([...getImportablePackages(root)], ["a", "b", "app"]);
    assert.deepStrictEqual([...getImportablePackages(root, true)], ["a", "b", "c", "app"]);
    assert.ok(!getImportablePackages(undefined).has(""));
  }

  @test
  applicationWithoutManifest() {
    const root = this.tree({
      "named/package.json": { dependencies: "invalid", devDependencies: { mod: "*" }, webda: { overrides: "A/Type" } },
      "named/node_modules/mod/package.json": "not json",
      "named/node_modules/mod/webda.module.json": {}
    });
    assert.deepStrictEqual(findDeclaredModules(join(root, "missing")), {
      application: { name: "the application", folder: undefined, overrides: [] },
      modules: []
    });
    // No package.json up to the root of the file system, unless the temporary folder is inside a package
    assert.deepStrictEqual(findDeclaredModules(this.tree({ "app/webda.config.json": {} })).modules, []);
    assert.deepStrictEqual(this.declared(root, "named"), []);
    // Without name nor version, the declared name
    assert.deepStrictEqual(this.declared(root, "named", true), [
      "mod@ the application>mod devDependencies dev named/node_modules/mod"
    ]);
  }

  @test
  mergeOwnedSections() {
    const source = (name: string, module: Record<string, any>, application?: boolean): ModuleSource => ({
      name,
      folder: application ? undefined : `/${name}`,
      application,
      module
    });
    const a = source("a", {
      moddas: { "A/Service": { Import: "a" } },
      models: { "A/Model": { Import: "a" } },
      beans: { "A/Bean": { Import: "a" } },
      flows: "invalid"
    });
    const b = source("b", { moddas: { "B/Service": { Import: "b" } }, behaviors: { "B/Behavior": {} } });
    const app = source("app", { beans: { "App/Bean": { Import: "app" } }, deployers: { "App/Deployer": {} } }, true);
    const merged = mergeModuleSources([app, a, b, source("empty", undefined)]);
    assert.deepStrictEqual(merged.module, {
      moddas: { "A/Service": { Import: "a" }, "B/Service": { Import: "b" } },
      deployers: { "App/Deployer": {} },
      models: { "A/Model": { Import: "a" } },
      // Only the beans of the application
      beans: { "App/Bean": { Import: "app" } },
      behaviors: { "B/Behavior": {} },
      flows: {},
      schemas: {},
      capabilities: {}
    });
    assert.deepStrictEqual(merged.owners.moddas, { "A/Service": "a", "B/Service": "b" });
    assert.deepStrictEqual(merged.overrides, []);

    // Two packages
    const conflict = source("c", { moddas: { "A/Service": { Import: "c" } } });
    assert.throws(
      () => mergeModuleSources([a, conflict]),
      (err: any) =>
        err instanceof ModuleConflictError &&
        err.section === "moddas" &&
        err.type === "A/Service" &&
        err.packages.join() === "a,c" &&
        err.message ===
          "The modda 'A/Service' is declared by the packages 'a' and 'c': a package cannot redefine what another " +
            "package declares. Remove one of them from the dependencies"
    );
    // Even when one depends on the other
    assert.throws(() => mergeModuleSources([a, conflict], { dependsOn: () => true }), ModuleConflictError);

    // The application, only with a declaration, whatever the order
    const replacing = source("app", { moddas: { "A/Service": { Import: "app" } } }, true);
    for (const sources of [
      [replacing, a],
      [a, replacing]
    ]) {
      assert.throws(
        () => mergeModuleSources(sources, { overrides: ["A/Other"] }),
        /add 'A\/Service' to "webda.overrides" in its package.json/
      );
      const overridden = mergeModuleSources(sources, { overrides: ["A/Service"] });
      assert.deepStrictEqual(overridden.module.moddas, { "A/Service": { Import: "app" } });
      assert.deepStrictEqual(overridden.owners.moddas, { "A/Service": "app" });
      assert.deepStrictEqual(overridden.overrides, [{ section: "moddas", name: "A/Service", from: "a" }]);
    }
  }

  @test
  mergeSharedSections() {
    const source = (name: string, schema: any, capability?: string, application?: boolean): ModuleSource => ({
      name,
      folder: application ? undefined : name,
      application,
      module: { schemas: { Shared: schema }, ...(capability ? { capabilities: { cap: capability } } : {}) }
    });
    const base = source("base", { type: "string" }, "Base/Service");
    const dependent = source("dependent", { type: "number" }, "Dependent/Service");
    const dependsOn = (from: string, to: string) => from === "dependent" && to === "base";
    // The schema of the package the other depends on, the capability of the depending one
    for (const sources of [
      [base, dependent],
      [dependent, base]
    ]) {
      const merged = mergeModuleSources(sources, { dependsOn });
      assert.deepStrictEqual(merged.module.schemas, { Shared: { type: "string" } });
      assert.deepStrictEqual(merged.owners.schemas, { Shared: "base" });
      assert.deepStrictEqual(merged.module.capabilities, { cap: "Dependent/Service" });
      assert.deepStrictEqual(merged.owners.capabilities, { cap: "dependent" });
    }
    // Unrelated packages have to agree on a capability
    assert.throws(
      () => mergeModuleSources([source("base", { type: "string" }, "A"), source("other", { type: "string" }, "B")]),
      /The capability 'cap' is declared by the packages 'base' and 'other'/
    );
    const same = mergeModuleSources([base, source("other", { type: "string" }, "Base/Service")]);
    assert.deepStrictEqual(same.owners.schemas, { Shared: "base" });

    // The application decides over its modules
    const app = source("app", { type: "boolean" }, "App/Service", true);
    for (const sources of [
      [app, base],
      [base, app]
    ]) {
      let merged = mergeModuleSources(sources);
      assert.deepStrictEqual(merged.module.schemas, { Shared: { type: "boolean" } });
      assert.deepStrictEqual(merged.ignored, [{ name: "Shared", from: ["base"], owner: "app", identical: false }]);
      assert.deepStrictEqual(merged.module.capabilities, { cap: "App/Service" });
      merged = mergeModuleSources(sources, { overrides: ["Shared"] });
      assert.deepStrictEqual(merged.module.schemas, { Shared: { type: "boolean" } });
      assert.deepStrictEqual(merged.overrides, [{ section: "schemas", name: "Shared", from: "base" }]);
    }
  }

  /**
   * Every order of a list
   * @param items - the list
   * @returns the permutations
   */
  permutations<T>(items: T[]): T[][] {
    return items.length < 2
      ? [items]
      : items.flatMap((item, i) => this.permutations(items.filter((_, j) => i !== j)).map(rest => [item, ...rest]));
  }

  @test
  schemasInAnyOrder() {
    const source = (name: string, content: string): ModuleSource => ({
      name,
      folder: name,
      module: { schemas: { "Core/File": { type: "string", const: content } } }
    });
    const onCore = (_: string, to: string) => to === "core";
    // Two packages written with other versions of core, sorted before and after it: core decides
    for (const names of [
      ["a", "b"],
      ["x", "y"],
      ["a", "x"]
    ]) {
      const sources = [source("core", "core"), ...names.map(name => source(name, name))];
      for (const order of this.permutations(sources)) {
        const merged = mergeModuleSources(order, { dependsOn: onCore });
        assert.deepStrictEqual(merged.module.schemas["Core/File"].const, "core");
        assert.deepStrictEqual(merged.ignored, [{ name: "Core/File", from: names, owner: "core", identical: false }]);
      }
    }
    // The package declaring the type decides without any dependency between them, for its operations too
    const owner: ModuleSource = {
      name: "owner",
      folder: "owner",
      module: {
        models: { "Core/User": {} },
        schemas: { "Core/User": { title: "owner" }, "Core/User.login.input": { title: "owner" } }
      }
    };
    const copy: ModuleSource = {
      name: "copy",
      folder: "copy",
      module: { schemas: { "Core/User": { title: "copy" }, "Core/User.login.input": { title: "copy" } } }
    };
    for (const order of this.permutations([owner, copy, { ...copy, name: "z", folder: "z" }])) {
      assert.deepStrictEqual(mergeModuleSources(order).owners.schemas, {
        "Core/User": "owner",
        "Core/User.login.input": "owner"
      });
    }
    // Nobody owns it: the first package by name, with a single entry for the others
    const reordered = source("c", "a");
    reordered.module.schemas["Core/File"] = { const: "a", type: "string" };
    for (const order of this.permutations([source("a", "a"), source("b", "b"), reordered, source("d", "d")])) {
      for (const dependsOn of [() => false, () => true]) {
        const merged = mergeModuleSources(order, { dependsOn });
        assert.deepStrictEqual(merged.owners.schemas, { "Core/File": "a" });
        assert.deepStrictEqual(merged.ignored, [
          { name: "Core/File", from: ["b", "d"], owner: "a", identical: false },
          { name: "Core/File", from: ["c"], owner: "a", identical: true }
        ]);
      }
    }
    // A capability: the packages depending on core decide, and have to agree
    const capability = (name: string, type: string): ModuleSource => ({
      name,
      folder: name,
      module: { capabilities: { cap: type } }
    });
    for (const order of this.permutations([capability("a", "A"), capability("core", "Core"), capability("b", "A")])) {
      assert.deepStrictEqual(mergeModuleSources(order, { dependsOn: onCore }).owners.capabilities, { cap: "a" });
    }
    for (const order of this.permutations([capability("a", "A"), capability("core", "Core"), capability("b", "B")])) {
      assert.throws(
        () => mergeModuleSources(order, { dependsOn: onCore }),
        /declared by the packages 'a' and 'b'.*Choose its service type in "webda.capabilities" in the package.json/
      );
    }
  }

  @test
  schemaAnnotations() {
    const identical = (a: any, b: any) =>
      mergeModuleSources(
        [a, b].map((schema, i) => ({ name: `${i}`, folder: `${i}`, module: { schemas: { "Free/Type": schema } } }))
      ).ignored[0].identical;
    const schema = (text: string, extra: any = {}) => ({
      description: text,
      title: text,
      examples: [text],
      $comment: text,
      type: "object",
      properties: { title: { type: "string", description: text }, list: { items: [{ title: text }, true] } },
      definitions: { description: { type: "number", title: text } },
      ...extra
    });
    assert.ok(identical(schema("a"), schema("b")));
    // A property named like an annotation, and values containing one, are not annotations
    assert.ok(!identical(schema("a"), schema("a", { properties: { list: { items: [{}, true] } } })));
    assert.ok(!identical(schema("a"), schema("a", { definitions: {} })));
    for (const keyword of ["const", "default"]) {
      assert.ok(!identical({ [keyword]: { title: "a" } }, { [keyword]: { title: "b" } }), keyword);
    }
    assert.ok(!identical({ enum: [{ title: "a" }] }, { enum: [{ title: "b" }] }));
    assert.ok(identical({ properties: null }, { properties: null }));
  }

  @test
  schemasOfCore() {
    const make = (name: string, module: Record<string, any>): ModuleSource => ({
      name,
      folder: name,
      application: name === "app",
      module
    });
    const file = (content: string) => ({
      schemas: { "Webda/File": { const: content }, "Other/File": { const: content } }
    });
    const core = make("@webda/core", { ...file("core"), models: { "Webda/User": {} } });
    core.module.schemas["Webda/User"] = {};
    // A type core does not declare in a section is its own, also for the application
    for (const order of this.permutations([core, make("@acme/a", file("a")), make("app", file("app"))])) {
      assert.deepStrictEqual(mergeModuleSources(order).owners.schemas, {
        "Webda/File": "@webda/core",
        "Webda/User": "@webda/core",
        "Other/File": "app"
      });
    }
    for (const order of this.permutations([core, make("@acme/a", { flows: { "Webda/File": {} }, ...file("a") })])) {
      assert.throws(
        () => mergeModuleSources(order),
        /The name 'Webda\/File' is declared by the packages '@acme\/a' \(flow\) and '@webda\/core' \(schema\)/
      );
    }
  }

  @test
  ownerOfEachName() {
    const [TYPE, UNDER] = ["Webda/Lock", "Webda/Lock.open"];
    const INPUT = `${UNDER}.input`;
    const [CORE, PACKAGE, APP] = ["@webda/core", "@acme/a", "app"];
    const make = (name: string, declared: string[], written: string[]): ModuleSource => ({
      name,
      folder: name,
      application: name === APP,
      module: {
        behaviors: Object.fromEntries(declared.map(type => [type, { from: name }])),
        schemas: Object.fromEntries(written.map(type => [type, { const: name }]))
      }
    });
    const REFUSED = "refused";
    // What the second package has, and the owner of the type and of the schema under it for each override
    type Expected = { none: string; type: string; under: string };
    const all = (value: string): Expected => ({ none: value, type: value, under: value });
    const cases: [owner: string, second: string, declared: string[], written: string[], Expected][] = [];
    for (const owner of [CORE, PACKAGE]) {
      const kept = `${owner} ${owner}`;
      for (const second of [CORE, PACKAGE, "@acme/z"].filter(name => name !== owner)) {
        cases.push(
          [owner, second, [TYPE], [TYPE, INPUT], all(REFUSED)],
          [owner, second, [UNDER], [INPUT], all(REFUSED)],
          [owner, second, [TYPE, UNDER], [INPUT], all(REFUSED)],
          // A name core writes in its namespace is its own: the other package cannot declare it
          [owner, second, [], [TYPE, INPUT], all(second === CORE ? REFUSED : kept)],
          [owner, second, [], [INPUT], all(kept)]
        );
      }
      cases.push(
        [owner, APP, [TYPE], [TYPE, INPUT], { none: REFUSED, type: "app app", under: REFUSED }],
        [owner, APP, [TYPE, UNDER], [TYPE, INPUT], { none: REFUSED, type: "app app", under: REFUSED }],
        [owner, APP, [UNDER], [INPUT], { none: REFUSED, type: REFUSED, under: `${owner} app` }],
        [owner, APP, [], [INPUT], { none: kept, type: `${owner} app`, under: `${owner} app` }],
        [owner, APP, [], [], all(kept)],
        // The schema under a replaced type is not the one of the package any more
        [owner, APP, [TYPE], [], { none: REFUSED, type: "app undefined", under: REFUSED }]
      );
    }
    const overrides: Record<keyof Expected, string[]> = { none: [], type: [TYPE], under: [UNDER] };
    for (const [owner, second, declared, written, expected] of cases) {
      // The owner declares the type alone, or with the name under it
      for (const own of [[TYPE], [TYPE, UNDER]]) {
        for (const [override, names] of Object.entries(overrides) as [keyof Expected, string[]][]) {
          const sources = [
            make(owner, own, [TYPE, INPUT]),
            make(second, declared, written),
            make("@acme/0", [], [INPUT])
          ];
          for (const order of this.permutations(sources)) {
            const label = JSON.stringify([owner, own, second, declared, written, override, order.map(s => s.name)]);
            let result: string;
            try {
              const { owners, module } = mergeModuleSources(order, { overrides: names });
              result = `${owners.behaviors[TYPE]} ${owners.schemas[INPUT]}`;
              // What is under a type is never left to the package whose type is replaced
              if (owners.behaviors[TYPE] === APP) {
                assert.ok([undefined, APP].includes(owners.behaviors[UNDER]), label);
              }
              assert.strictEqual(module.schemas[INPUT]?.const, owners.schemas[INPUT], label);
            } catch (err) {
              if (!(err instanceof ModuleConflictError)) throw err;
              result = REFUSED;
            }
            assert.strictEqual(result, expected[override], label);
          }
        }
      }
    }
    // Another package cannot declare a name under the type the application replaces
    for (const order of this.permutations([
      make(CORE, [TYPE], []),
      make(APP, [TYPE], []),
      make(PACKAGE, [UNDER], [])
    ])) {
      assert.throws(
        () => mergeModuleSources(order, { overrides: [TYPE] }),
        /'Webda\/Lock.open' of the package '@acme\/a' is under the behavior 'Webda\/Lock' of the package 'app'/
      );
    }
    // No type declared: a name in the namespace of core belongs to core when it writes it
    for (const name of [TYPE, UNDER]) {
      for (const [second, declared, override, expected] of [
        [PACKAGE, [], false, CORE],
        [PACKAGE, [], true, CORE],
        [PACKAGE, [name], false, REFUSED],
        [PACKAGE, [name], true, REFUSED],
        [APP, [], false, CORE],
        [APP, [], true, APP],
        [APP, [name], false, REFUSED],
        [APP, [name], true, APP]
      ] as [string, string[], boolean, string][]) {
        for (const order of this.permutations([make(CORE, [], [name]), make(second, declared, [name])])) {
          const merge = () => mergeModuleSources(order, { overrides: override ? [name] : [] });
          if (expected === REFUSED) {
            assert.throws(merge, ModuleConflictError, `${name} ${second} ${override}`);
          } else {
            assert.strictEqual(merge().owners.schemas[name], expected, `${name} ${second} ${declared} ${override}`);
          }
        }
      }
    }
  }

  @test
  oneOwnerPerType() {
    const T = "Own/Type";
    const sections = ["moddas", "deployers", "models", "behaviors", "flows"];
    const make = (name: string, module: Record<string, any>): ModuleSource => ({
      name,
      folder: name,
      application: name === "app",
      module
    });
    const merge = (sources: ModuleSource[], overrides: string[] = []) => {
      // With and without a dependency of the other package on the owner, or the contrary
      const results = [() => false, (from: string) => from === "other", (from: string) => from === "owner"].flatMap(
        dependsOn => this.permutations(sources).map(order => mergeModuleSources(order, { overrides, dependsOn }))
      );
      results.forEach(result => assert.deepStrictEqual(result, results[0]));
      return results[0];
    };
    const refused = (sources: ModuleSource[], message: RegExp, overrides?: string[]) =>
      this.permutations(sources).forEach(order =>
        assert.throws(() => mergeModuleSources(order, { overrides, dependsOn: from => from === "other" }), message)
      );
    const schemas = (title: string) => ({
      [T]: { const: title },
      [`${T}.act.input`]: { const: title },
      "Type.act.input": { const: title }
    });

    for (const owner of ["owner", "app"]) {
      for (const section of owner === "app" ? [...sections, "beans"] : sections) {
        const bystander = make(owner === "app" ? "owner" : "app", { moddas: { "By/Stander": {} } });
        const declaring = make(owner, { [section]: { [T]: { from: owner } }, schemas: schemas(owner) });
        const silent = make(owner, { [section]: { [T]: { from: owner } } });

        // A schema of another package never counts, whether the owner writes it or not
        for (const other of ["other", ...(owner === "app" ? [] : ["app"])]) {
          const rest = other === "app" ? [] : [bystander];
          const copy = make(other, { schemas: schemas(other) });
          let merged = merge([declaring, copy, ...rest]);
          assert.deepStrictEqual(merged.module.schemas, schemas(owner), `${owner} ${section} ${other}`);
          const ignored = Object.keys(schemas(other)).map(name => ({ name, from: [other], owner, identical: false }));
          assert.deepStrictEqual(merged.ignored, ignored);
          merged = merge([silent, copy, ...rest]);
          assert.deepStrictEqual(merged.module.schemas, {}, `${owner} ${section} ${other}`);
          assert.deepStrictEqual(merged.ignored, ignored);
          merged = merge([declaring, make(other, { schemas: schemas(owner) }), ...rest]);
          assert.deepStrictEqual(
            merged.ignored,
            ignored.map(entry => ({ ...entry, identical: true }))
          );
        }

        // The name, or a name under it, in any section of another package
        for (const claimed of sections) {
          const claim = make("other", { [claimed]: { [T]: { from: "other" } } });
          refused([declaring, claim, bystander], new RegExp(`'${T}' is declared by the packages .*'${owner}'`));
          refused([declaring, claim, bystander], /'other'/);
          refused(
            [declaring, make("other", { [claimed]: { [`${T}.act`]: {} } }), bystander],
            new RegExp(`'${T}.act' of the package 'other' is under the [a-z]+ '${T}' of the package '${owner}'`)
          );
          if (owner === "app") {
            const merged = merge([declaring, claim, bystander], [T]);
            assert.deepStrictEqual(merged.module[section][T], { from: "app" });
            assert.deepStrictEqual(merged.owners[section][T], "app");
            // Nothing of the package is left, in no section
            assert.ok(claimed === section || !(T in merged.module[claimed]));
            assert.deepStrictEqual(merged.overrides, [{ section: claimed, name: T, from: "other" }]);
          } else {
            const inside = make("app", { [claimed]: { [`${T}.act`]: { from: "app" } }, schemas: schemas("app") });
            refused([declaring, inside], /add 'Own\/Type.act' to "webda.overrides"/);
            // The application owns what is under the name it replaces, and nothing else
            const merged = merge([declaring, inside], [`${T}.act`]);
            assert.deepStrictEqual(merged.module[claimed][`${T}.act`], { from: "app" });
            assert.deepStrictEqual(merged.owners.schemas, {
              [T]: "owner",
              [`${T}.act.input`]: "app",
              "Type.act.input": "app"
            });
          }
        }
      }
    }
    // One package can use a name in several sections
    assert.deepStrictEqual(
      merge([make("owner", { moddas: { [T]: {} }, behaviors: { [T]: {}, [`${T}.act`]: {} } })]).overrides,
      []
    );
    // Identical to the schema of the definition of the owner
    const title = { title: "owner" };
    for (const definition of [
      { models: { [T]: { Schemas: { Input: title } } } },
      { moddas: { [T]: { Schema: title } } }
    ]) {
      const merged = merge([make("owner", definition), make("other", { schemas: { [T]: { title: "owner" } } })]);
      assert.deepStrictEqual(merged.ignored, [{ name: T, from: ["other"], owner: "owner", identical: true }]);
      assert.deepStrictEqual(merged.module.schemas, {});
    }
    // Two types of one short name: the application decides the operations of its own
    const operation = (name: string) =>
      make(name, { moddas: { [`${name}/Type`]: {} }, schemas: { "Type.act.input": { const: name } } });
    assert.deepStrictEqual(merge([operation("app"), operation("owner")]).owners.schemas, { "Type.act.input": "app" });
    for (const order of this.permutations([operation("other"), operation("owner")])) {
      assert.throws(() => mergeModuleSources(order), /'other' and 'owner'.*Both have a type of this name: rename one/);
    }
    // Nobody owns the type
    const free = (name: string) => make(name, { schemas: { "Free/Type": { const: name } } });
    assert.deepStrictEqual(merge([free("other"), make("owner", {})]).owners.schemas, { "Free/Type": "other" });
    assert.deepStrictEqual(merge([free("app"), free("other"), free("owner")]).owners.schemas, { "Free/Type": "app" });
  }

  @test
  manifestsOfOtherTools() {
    const root = this.tree({
      "app/package.json": {
        name: "app",
        dependencies: { bom: "*", ".": "*", "..": "*", "../stash/hidden": "*", "@scope/../../hidden": "*" }
      },
      "app/node_modules/bom/package.json": '\uFEFF{"name":"bom","version":"1.0.0","dependencies":{"next":"*"}}',
      "app/node_modules/bom/webda.module.json": {},
      "app/node_modules/next/package.json": { name: "next", version: "1.0.0" },
      "app/node_modules/next/webda.module.json": {},
      "app/node_modules/webda.module.json": {},
      "app/node_modules/package.json": { name: "folder" },
      "app/stash/hidden/package.json": { name: "hidden" },
      "app/stash/hidden/webda.module.json": {}
    });
    assert.deepStrictEqual(
      findDeclaredModules(join(root, "app")).modules.map(module => module.name),
      ["bom", "next"]
    );
    assert.deepStrictEqual([...getImportablePackages(join(root, "app"))], ["bom", "app"]);
  }

  @test
  moduleImports() {
    const dependencies = new Set(["dep", "@scope/dep"]);
    for (const accepted of [
      "lib/service:Service",
      "lib/service",
      "lib\\service:Service",
      "node_modules/dep/lib/params:Params",
      "node_modules/@scope/dep/lib/params:Params"
    ]) {
      assert.strictEqual(checkModuleImport(accepted, dependencies), undefined, accepted);
    }
    for (const [refused, reason] of [
      [undefined, "is not a path"],
      ["", "is not a path"],
      [12, "is not a path"],
      ["/etc/service:Service", "is not relative to the package"],
      ["C:\\service:Service", "is not relative to the package"],
      ["\\\\host\\share\\service", "is not relative to the package"],
      ["file:///service.js", "is not relative to the package"],
      ["data:text/javascript,1", "is not relative to the package"],
      ["../other/lib/service:Service", "leaves the package folder"],
      ["lib/../../service", "leaves the package folder"],
      ["lib\\..\\..\\service", "leaves the package folder"],
      ["node_modules/other/lib/x:X", "is a file of 'other', which the package does not declare as a dependency"],
      [
        "node_modules/@scope/other/x",
        "is a file of '@scope/other', which the package does not declare as a dependency"
      ],
      ["Node_Modules/other/x", "is a file of 'other', which the package does not declare as a dependency"],
      ["node_modules/./other/x", "is a file of '.', which the package does not declare as a dependency"],
      ["lib/node_modules/dep/x", "is a file of 'dep', which the package does not declare as a dependency"],
      ["node_modules", "is a file of '', which the package does not declare as a dependency"]
    ] as [any, string][]) {
      assert.strictEqual(checkModuleImport(refused, dependencies), reason, String(refused));
    }
  }

  @test
  moduleContent() {
    const dependencies = new Set(["dep"]);
    // A name every object inherits is a name like another
    const inherited = { moddas: { constructor: { Import: "lib/a:A" } } };
    assert.deepStrictEqual(checkModuleContent(inherited, dependencies), []);
    assert.deepStrictEqual(Object.keys(mergeModuleSources([{ name: "a", module: inherited }]).module.moddas), [
      "constructor"
    ]);
    assert.deepStrictEqual(
      checkModuleContent(JSON.parse('{"moddas":{"__proto__":{"Import":"lib/a:A"}}}'), dependencies),
      ["moddas '__proto__' is not a valid name"]
    );
    assert.deepStrictEqual(checkModuleContent(null, dependencies), ["is not an object"]);
    assert.deepStrictEqual(checkModuleContent([], dependencies), ["is not an object"]);
    assert.deepStrictEqual(checkModuleContent("module", dependencies), ["is not an object"]);
    assert.deepStrictEqual(
      checkModuleContent(
        {
          moddas: {
            "A/Service": { Import: "lib/a:A", Configuration: "node_modules/dep/lib/params:Params" },
            "A/Other": { Import: "lib/a:Other", Configuration: null },
            "A/Empty": { Import: "lib/a:Empty", Configuration: "" }
          },
          models: { "A/Model": { Import: "lib/model:Model" } },
          behaviors: { "A/Behavior": {}, "A/Imported": { Import: "lib/behavior:Behavior" } },
          flows: { "A.Run": { id: "A.Run" } },
          schemas: { "A/Schema": { type: "object" } },
          capabilities: { cap: "A/Service" }
        },
        dependencies
      ),
      []
    );
    assert.deepStrictEqual(
      checkModuleContent(
        {
          moddas: [],
          models: { "A/Model": "lib/model:Model", "A/Missing": {} },
          deployers: { "A/Deployer": { Import: "lib/d:D", Configuration: "../other/params" } },
          beans: null,
          behaviors: { "A/Behavior": { Import: "/behavior" } },
          flows: { "A.Run": [] },
          schemas: { "A/Schema": true },
          capabilities: { cap: { type: "A/Service" } }
        },
        dependencies
      ),
      [
        "'moddas' is not an object",
        "deployers 'A/Deployer': Configuration '../other/params' leaves the package folder",
        "models 'A/Model' is not an object",
        "models 'A/Missing': Import 'undefined' is not a path",
        "'beans' is not an object",
        "behaviors 'A/Behavior': Import '/behavior' is not relative to the package",
        "flows 'A.Run' is not an object",
        "schemas 'A/Schema' is not an object",
        "capabilities 'cap' is not a service type"
      ]
    );
  }
}
