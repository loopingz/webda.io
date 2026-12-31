import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClassDeclaration, MethodDeclaration } from "typescript/ast";
import * as is from "typescript/ast/is";
import { openSession, type Session } from "./context.ts";
import {
  buildBehaviorActions,
  buildModelAliases,
  buildCapabilities,
  buildModelActions,
  buildModelPrimaryKey,
  buildModelPrimaryKeySeparator,
  buildModelShared,
  buildCommands,
  buildOperations,
  generateWebdaModule,
  getPlural,
  sortObject
} from "./module.ts";
import { backfillModelRelations, buildRelations, polymorphicTargetTypes } from "./module-discovery.ts";
import { actionNameOption, namespaceOf } from "./schema/project.ts";
import { handle } from "./schema/worker.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const fixture = join(here, "..", "test", "module-fixture");

/**
 * Find a class in an open session.
 * @param session - the session
 * @param file - file name suffix
 * @param name - class name
 * @returns the declaration
 */
function classOf(session: Session, file: string, name: string): ClassDeclaration {
  const sf = session.ctx.sourceFiles.find(f => f.fileName.endsWith(file));
  const cls = sf?.statements.find((s): s is ClassDeclaration => is.isClassDeclaration(s) && s.name?.text === name);
  if (!cls) throw new Error(`${name} not found in ${file}`);
  return cls;
}

describe("module helpers", () => {
  it("pluralises like @webda/compiler", () => {
    expect(
      ["Key", "City", "Knife", "Leaf", "Criterion", "Analysis", "Woman", "Box", "Hero", "Bus", "User"].map(getPlural)
    ).toEqual([
      "Keys",
      "Cities",
      "Knives",
      "Leaves",
      "Criteria",
      "Analyses",
      "Women",
      "Boxes",
      "Heroes",
      "Buses",
      "Users"
    ]);
  });

  it("sorts like JSONUtils.sortObject: code-unit order, falsy values dropped", () => {
    const sorted = sortObject({ b: 1, a: 2, B: 3, c: 0 }, v => (v ? v * 10 : 0));
    expect(Object.keys(sorted)).toEqual(["B", "a", "b"]);
    expect(sorted).toEqual({ B: 30, a: 20, b: 10 });
  });

  it("resolves namespaceOf from scoped package.json, parent folders, or returns undefined", () => {
    expect(namespaceOf(join(repo, "packages", "models", "src"))).toBe("Webda");
    expect(namespaceOf("/")).toBeUndefined();
  });
});

describe("module metadata on a fixture", () => {
  let session: Session;
  beforeAll(() => {
    session = openSession(join(fixture, "tsconfig.json"), fixture);
  });
  afterAll(() => session?.dispose());

  it("keeps model REST paths, methods and OpenAPI overrides alongside renamed handlers", () => {
    const actions = buildModelActions(session.ctx, classOf(session, "actions.ts", "RestActions"));
    expect(actions.assign).toEqual({
      rest: { method: "post", path: "{uuid}/assign{?notify?}", body: "assignment" },
      methods: ["POST"],
      openapi: { post: { summary: "Assign" } },
      handler: "assignAction"
    });
    expect(
      buildBehaviorActions(session.ctx, classOf(session, "actions.ts", "RestActions"), "Fixture/Rest").assignAction
    ).toMatchObject({ methods: ["POST"], openapi: { post: { summary: "Assign" } } });
  });

  it("extracts @Command and @BuildCommand definitions", () => {
    const commands = buildCommands(session.ctx, classOf(session, "commands.service.ts", "Tooling"));
    expect(Object.keys(commands)).toEqual(["greet", "build", "nameless-phase", "pack", "mend", "dev", "not-dev"]);
    expect(commands.greet).toEqual({
      description: "Say hello",
      method: "greet",
      requires: ["router", "store"],
      phase: "initialized",
      args: {
        name: { type: "string", required: true, alias: "n", description: "Name to greet" },
        times: { type: "number", default: 2 },
        loud: { type: "boolean" },
        polite: { type: "boolean", default: false, deprecated: "" },
        tag: { type: "string", default: "a" }
      }
    });
    // `phase` is pinned on @BuildCommand, and ignored when not a known value.
    expect(commands.build).toEqual({ description: "Build it", method: "build", args: {}, phase: "resolved" });
    expect(commands["nameless-phase"]).toEqual({ description: "", method: "other", args: {} });
    expect(commands.pack).toEqual({ description: "Package it", method: "pack", args: {}, phase: "packaging" });
    expect(commands.mend).toEqual({ description: "Repair it", method: "mend", args: {}, phase: "repair" });
    // `debug` is only written when true
    expect(commands.dev).toEqual({ description: "Develop it", method: "dev", args: {}, debug: true });
    expect(commands["not-dev"]).toEqual({ description: "Not in debug", method: "notDev", args: {} });
    // Key order of an argument follows the TypeScript 6 assignment order.
    expect(Object.keys(commands.greet.args.name)).toEqual(["type", "required", "alias", "description"]);
    expect(Object.keys(commands.greet)).toEqual(["description", "method", "args", "requires", "phase"]);
  });

  it("records the access rules of the operations of a service, and those it cannot read", () => {
    expect(buildOperations(session.ctx, classOf(session, "operations.service.ts", "Operations"))).toEqual({
      bare: {},
      empty: {},
      open: {},
      literals: {
        permission: "role = 'hr'",
        hidden: true,
        maxMfaAge: "10m",
        featureFlag: true,
        rest: false,
        graphql: false,
        grpc: false,
        mcp: false
      },
      constants: { permission: "role = 'admin'", maxMfaAge: 600 },
      template: { permission: "role = 'admin' OR role = 'hr'" },
      computed: { unreadable: ["permission", "hidden"] },
      shorthand: { unreadable: ["permission"] },
      spread: { unreadable: ["...OPTIONS"] },
      variable: { unreadable: ["OPTIONS"] },
      inherited: { permission: "role = 'base'" }
    });
    expect(buildOperations(session.ctx, classOf(session, "commands.service.ts", "Tooling"))).toEqual({});
  });

  it("collects @WebdaCapability from heritage clauses, sorted and first token only", () => {
    expect(buildCapabilities(session.ctx, classOf(session, "commands.service.ts", "Tooling"))).toEqual([
      "cache",
      "request-filter"
    ]);
    expect(buildCapabilities(session.ctx, classOf(session, "commands.service.ts", "Base"))).toEqual([]);
  });

  it("extracts Behavior actions, inherited ones included", () => {
    const audited = buildBehaviorActions(session.ctx, classOf(session, "behaviors.ts", "Audited"), "Webda/Audited");
    expect(audited).toEqual({
      read: { description: "Read", summary: "S", rest: { route: "{id}", method: "GET" } },
      write: {},
      bare: {}
    });
    const named = buildBehaviorActions(session.ctx, classOf(session, "behaviors.ts", "Named"), "Custom/Named");
    expect(Object.keys(named)).toEqual(["own", "flagged", "selfFlagged", "read", "write", "bare"]);
    expect(named.own).toEqual({ maxMfaAge: "5m" });
    expect(named.flagged).toEqual({ featureFlag: "named-flag" });
    expect(named.selfFlagged).toEqual({ featureFlag: true });
  });

  it("records @Shared methods with their source and allowlisted imports", () => {
    const { methods, errors } = buildModelShared(session.ctx, classOf(session, "shared.ts", "Invoice"), {
      modelName: "Fixture/Invoice",
      sharedImports: ["./helpers.js"]
    });
    expect(errors).toEqual([]);
    expect(Object.keys(methods)).toEqual([
      "isOverdue",
      "total",
      "minimum",
      "label",
      "withType",
      "toProxy",
      "sortByDue",
      "shorthand"
    ]);
    expect(methods.isOverdue).toEqual({
      source:
        "isOverdue(now: Date = new Date()): boolean {\n" +
        '    const late = this.status === "open" && this.due.getTime() < now.getTime();\n' +
        "    return late && this.total() > Math.max(0, Invoice.minimum());\n" +
        "  }"
    });
    expect(methods.minimum).toEqual({ static: true, source: "static minimum(): number {\n    return 0;\n  }" });
    expect(methods.label.imports).toEqual({ "./helpers.js": ["formatDate"] });
    expect(methods.withType.imports).toEqual({ "./helpers.js": ["Money"] });
    expect(methods.sortByDue.static).toBe(true);
    expect(methods.toProxy.imports).toBeUndefined();
    // The decorator is stripped, the JSDoc with it
    expect(methods.isOverdue.source.startsWith("isOverdue(")).toBe(true);
  });

  it("fails an impure @Shared method with the offending identifier and module", () => {
    const { methods, errors } = buildModelShared(session.ctx, classOf(session, "shared.ts", "Impure"), {
      modelName: "Fixture/Impure",
      sharedImports: ["./helpers.js"]
    });
    expect(Object.keys(methods)).toHaveLength(7);
    expect(errors).toEqual([
      `Fixture/Impure.usesContext is @Shared but references 'useContext' from "./decorators.js"`,
      "Fixture/Impure.usesLocal is @Shared but references 'helper' declared in src/shared.ts",
      "Fixture/Impure.usesLocal is @Shared but references 'RATE' declared in src/shared.ts",
      "Fixture/Impure.usesSave is @Shared but references 'this.save()' which is not @Shared",
      "Fixture/Impure.usesAction is @Shared but references 'this.action()' which is not @Shared",
      "Fixture/Impure.usesUnknownStatic is @Shared but references 'Impure.nope()' which is not @Shared",
      "Fixture/Impure.usesSuper is @Shared but references 'super'",
      "Fixture/Impure.usesUnresolved is @Shared but references 'notDeclaredAnywhere' which cannot be resolved"
    ]);
    // A module outside the allowlist is named
    const strict = buildModelShared(session.ctx, classOf(session, "shared.ts", "Invoice"), {
      modelName: "Fixture/Invoice",
      sharedImports: []
    });
    expect(strict.errors).toEqual([
      `Fixture/Invoice.label is @Shared but references 'formatDate' from "./helpers.js"`,
      `Fixture/Invoice.withType is @Shared but references 'Money' from "./helpers.js"`
    ]);
  });

  it("accepts default, renamed and namespace imports, accessors, parameter properties and labels", () => {
    const { methods, errors } = buildModelShared(session.ctx, classOf(session, "shared-edge.ts", "Edges"), {
      modelName: "Fixture/Edges",
      sharedImports: ["./helpers.js", "./default.js"]
    });
    expect(Object.keys(methods)).toEqual(["imports", "members", "locals", "impure"]);
    // A qualified type name (`helpers.Money`) is the namespace import
    expect(methods.imports.imports).toEqual({
      "./default.js": ["default as fixtureDefault"],
      "./helpers.js": ["* as helpers", "formatDate as fmt"]
    });
    // No return type annotation, and a parameter decorator is not a reference
    expect(methods.imports.source.startsWith("imports(money: helpers.Money) {")).toBe(true);
    expect(methods.members.imports).toBeUndefined();
    // Only `impure` fails: getter, setter, parameter property, a local type,
    // `undefined` and labels are all allowed
    expect(errors).toEqual([
      "Fixture/Edges.impure is @Shared but references 'this.missing' which is not declared on the model",
      `Fixture/Edges.impure is @Shared but references 'Day' from "an unknown module"`,
      // Named like a standard library file, but not shipped by typescript
      "Fixture/Edges.impure is @Shared but references 'FIXTURE_GLOBAL' declared in src/globals/lib.fixture.d.ts",
      `Fixture/Edges.impure is @Shared but references 'process' from "@types/node"`
    ]);
  });

  it("rejects index-signature members and reads anonymous classes", () => {
    expect(
      buildModelShared(session.ctx, classOf(session, "shared-edge.ts", "Indexed"), {
        modelName: "Fixture/Indexed",
        sharedImports: []
      }).errors
    ).toEqual([
      "Fixture/Indexed.dynamic is @Shared but references 'this.anything' which is neither an attribute nor a @Shared method"
    ]);
    const sf = session.ctx.sourceFiles.find(f => f.fileName.endsWith("shared-edge.ts"))!;
    const anonymous = sf.statements.find((s): s is ClassDeclaration => is.isClassDeclaration(s) && !s.name)!;
    expect(buildModelShared(session.ctx, anonymous, { modelName: "Fixture/Default", sharedImports: [] })).toEqual({
      methods: { anonymous: { source: "anonymous(): number {\n    return 1;\n  }" } },
      errors: []
    });
  });

  it("keys model actions by the @Action name option and records the method as handler", () => {
    expect(buildModelActions(session.ctx, classOf(session, "actions.ts", "Jobs"))).toEqual({
      status: { description: "Report", handler: "statusAction" },
      run: {},
      same: {},
      lookup: { global: true, handler: "find" },
      payout: { maxMfaAge: "10m" },
      purge: { global: true, maxMfaAge: 600 },
      computedAge: {},
      report: { featureFlag: "beta-reports" },
      rebuild: { global: true, featureFlag: true },
      computedFlag: {}
    });
  });

  it("reads the @Action/@Operation name option only when it is a non-empty string literal", () => {
    const cls = classOf(session, "actions.ts", "ActionNames");
    const names = Object.fromEntries(
      cls.members
        .filter((m): m is MethodDeclaration => is.isMethodDeclaration(m))
        .map(m => [(m.name as { text: string }).text, actionNameOption(m)])
    );
    expect(names).toEqual({
      named: "named",
      operation: "viaOperation",
      noArgument: undefined,
      notAnObject: undefined,
      noName: undefined,
      computedName: undefined,
      emptyName: undefined,
      otherDecorators: undefined,
      undecorated: undefined,
      modifierOnly: undefined
    });
  });

  it("rejects static and global Behavior actions", () => {
    expect(() =>
      buildBehaviorActions(session.ctx, classOf(session, "behaviors.ts", "WithStatic"), "Webda/WithStatic")
    ).toThrow(/static @Action methods are not allowed \(method "forbidden"\)/);
    expect(() =>
      buildBehaviorActions(session.ctx, classOf(session, "behaviors.ts", "WithGlobal"), "Webda/WithGlobal")
    ).toThrow(/global: true \}\) is not allowed/);
  });

  it("assembles behaviours into the module and reports errors instead of throwing", () => {
    const { module, errors, namingViolations } = generateWebdaModule(session.ctx, {
      appPath: fixture,
      rootDir: join(fixture, "src"),
      outDir: join(fixture, "lib"),
      namespace: "Fixture"
    });
    expect(Object.keys(module)).toEqual([
      "$schema",
      "beans",
      "deployers",
      "moddas",
      "models",
      "schemas",
      "behaviors",
      "capabilities"
    ]);
    expect(module.capabilities).toBeUndefined();
    expect(Object.keys(module.behaviors)).toEqual(["Fixture/Audited", "Custom/Named"]);
    expect(module.behaviors["Custom/Named"]).toEqual({
      Identifier: "Custom/Named",
      Import: "lib/behaviors:Named",
      ActionsAccess: true,
      Actions: {
        own: { maxMfaAge: "5m" },
        flagged: { featureFlag: "named-flag" },
        selfFlagged: { featureFlag: true },
        read: { description: "Read", summary: "S", rest: { route: "{id}", method: "GET" } },
        write: {},
        bare: {}
      }
    });
    expect(errors).toHaveLength(2);
    // Nothing here extends @webda/core or @webda/models.
    expect(namingViolations).toEqual([]);
  });
});

describe("module operations", () => {
  it("refuses the permissionQuery option, which nothing checks", () => {
    const dir = join(here, "..", "test", "permission-query-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { errors } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Work"
      });
      expect(errors.filter(error => error.includes("permissionQuery"))).toEqual(
        [
          "Tasks.literal",
          "Tasks.spread",
          "Tasks.variable",
          "Tasks.cast",
          "Tasks.optional",
          "Tasks.optionalSpread",
          "Tasks.imported",
          "Tasks.quoted",
          "Tasks.declared",
          "Task.run",
          "default.anonymous"
        ].map(name => `Operation ${name}: permissionQuery is not supported and nothing checks it, use permission`)
      );
    } finally {
      session.dispose();
    }
  });
});

describe("module with a duplicated name", () => {
  it("reports both classes instead of letting the last one win silently", () => {
    const dir = join(here, "..", "test", "duplicate-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { errors } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Dup"
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(
        /^Dup\/Twice is declared twice: First in .*first\.model\.ts and Second in .*second\.model\.ts; rename one$/
      );
    } finally {
      session.dispose();
    }
  });
});

describe("module model aliases", () => {
  it("warns about the `_` and `__` attributes that do not state their visibility", () => {
    const dir = join(here, "..", "test", "visibility-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { module, errors, warnings } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Vis"
      });
      expect(errors).toEqual([]);
      expect(warnings.map(warning => warning.replace(/^.*account\.model\.ts: /, "")).sort()).toEqual([
        "Account.__password is sent to clients, the `__` prefix does not make it server-only. " +
          "Add @serverOnly to its JSDoc (`webdac code` does it)",
        "Account._lastLogin is accepted from clients, the `_` prefix does not make it read-only. " +
          "Add @readOnly to its JSDoc or make it readonly (`webdac code` does it)",
        "Credential.__hash is sent to clients, the `__` prefix does not make it server-only. " +
          "Add @serverOnly to its JSDoc (`webdac code` does it)"
      ]);
      expect(warnings.every(warning => /account\.model\.ts: /.test(warning))).toBe(true);
      // The stated ones are recorded for the runtime, in the model and in the behavior it holds. So are the `private`
      // and `protected` attributes: `toJSON()` stores them, and no client reads or writes them
      const schemas = module.models["Vis/Account"].Schemas as any;
      expect(schemas.ServerOnly).toEqual({
        properties: {
          __private: { serverOnly: true },
          __stated: { serverOnly: true },
          _protected: { serverOnly: true },
          credential: { $ref: "#/definitions/Credential" }
        },
        definitions: { Credential: { properties: { __salt: { serverOnly: true } } } }
      });
      for (const name of ["__private", "_protected"]) {
        expect(schemas.Stored.properties[name]).toEqual({ serverOnly: true, type: "string" });
        expect(schemas.Stored.required).toContain(name);
        expect(schemas.Output.properties[name]).toBeUndefined();
        expect(schemas.Input.properties[name]).toBeUndefined();
      }
      // The declarations of a package give no type to a `private` member, attribute or method: only the `protected`
      // attribute of the parent class is known
      const vault = module.models["Vis/Vault"].Schemas as any;
      expect(Object.keys(vault.Stored.properties)).toEqual(["kept", "label"]);
      expect(vault.ServerOnly).toEqual({ properties: { kept: { serverOnly: true } } });
      expect(Object.keys(vault.Output.properties)).toEqual(["label"]);
    } finally {
      session.dispose();
    }
  });

  it("records the @createdAt and @updatedAt attributes and reports the Webda 3 dates left without", () => {
    const dir = join(here, "..", "test", "timestamps-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { module, errors, warnings } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Ts"
      });
      expect(module.models["Ts/Post"].Timestamps).toEqual({ createdAt: "_creationDate", updatedAt: "modified" });
      // Inherited
      expect(module.models["Ts/Article"].Timestamps).toEqual({ createdAt: "_creationDate", updatedAt: "modified" });
      expect(module.models["Ts/Legacy"].Timestamps).toBeUndefined();
      // A client does not set them, and reads them
      const schemas: any = module.models["Ts/Post"].Schemas;
      expect(Object.keys(schemas.Input.properties)).toEqual(["title"]);
      expect(Object.keys(schemas.Output.properties).sort()).toEqual(["_creationDate", "modified", "title"]);
      // Stating one is stating its visibility: no `_` warning for Post._creationDate
      expect(warnings.map(warning => warning.replace(/^.*post\.model\.ts: /, "")).sort()).toEqual([
        "Legacy._creationDate is no longer set by Webda. Add @createdAt to its JSDoc to have it set on creation",
        "Legacy._lastUpdate is no longer set by Webda. Add @updatedAt to its JSDoc to have it set on every write",
        "Legacy.creationDate is no longer set by Webda. Add @createdAt to its JSDoc to have it set on creation",
        "Legacy.lastUpdate is no longer set by Webda. Add @updatedAt to its JSDoc to have it set on every write"
      ]);
      expect(errors.sort()).toEqual([
        "Ts/Broken: @createdAt is on first and second, a model has one",
        "Ts/Broken: @updatedAt is on counter, which is not a Date"
      ]);
      expect(module.models["Ts/Broken"].Timestamps).toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  it("reports the methods of a model that only Webda 3 called", () => {
    const dir = join(here, "..", "test", "hooks-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { warnings } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Hooks"
      });
      const hooks = warnings.filter(warning => warning.includes("hook of Webda 3"));
      expect(hooks.every(warning => /note\.model\.ts: /.test(warning))).toBe(true);
      expect(hooks.map(warning => warning.replace(/^.*note\.model\.ts: /, "")).sort()).toEqual([
        "Child._onDeleted() is a hook of Webda 3 that is never called. Use a listener of Deleted",
        "Note._onSave() is a hook of Webda 3 that is never called. " +
          "Use a listener of Create, or prepareCreate(context) when a client creates the object",
        "Note.attributePermission() is a hook of Webda 3 that is never called. " +
          "Use getProtectedAttributes(context) for the writes and toDTO() for the reads",
        "Note.checkAct() is a hook of Webda 3 that is never called. Use canAct()",
        "Note.validate() is a hook of Webda 3 that is never called. " +
          "Use the schema, canAct(), or a listener of Create, Update and Patch that throws"
      ]);
    } finally {
      session.dispose();
    }
  });

  it("collects every @WebdaAlias, completes the namespace and refuses an alias naming another model", () => {
    const dir = join(here, "..", "test", "alias-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { module, errors } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Garden"
      });
      expect(module.models["Garden/Plant"].Aliases).toEqual(["Garden/Flora", "Legacy/Greenery"]);
      // No tag, no key: committed modules stay byte-identical
      expect(module.models["Garden/Tree"]).not.toHaveProperty("Aliases");
      expect(module.models["Garden/Shrub"].Aliases).toEqual(["Garden/Tree"]);
      expect(errors.filter(error => error.includes("@WebdaAlias"))).toEqual([
        "Garden/Shrub: @WebdaAlias Garden/Tree is the identifier of another model"
      ]);
      expect(buildModelAliases(classOf(session, "garden.model.ts", "Tree"), "Garden")).toEqual([]);
    } finally {
      session.dispose();
    }
  });
});

describe("module action access", () => {
  it("records the access options of the actions, and refuses the ones it cannot read", () => {
    const dir = join(here, "..", "test", "actions-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { module, errors } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Work"
      });
      const closed = {
        hidden: true,
        permission: "userId = 'admin'",
        rest: false,
        graphql: false,
        grpc: false,
        mcp: false
      };
      expect(module.models["Work/Task"].Actions).toEqual({
        closed,
        bare: {},
        empty: {},
        open: {
          global: true,
          hidden: false,
          permission: "userId = 'bob'",
          grpc: { streaming: "server" },
          graphql: { query: "t" }
        }
      });
      expect(module.behaviors["Work/Approval"].Actions).toEqual({
        closed,
        open: { rest: { route: "." }, mcp: { readOnly: true } },
        unreadable: {}
      });
      // Tells them from the ones of a module built before the options were recorded
      expect(module.models["Work/Task"].ActionsAccess).toBe(true);
      expect(module.models["Work/Plain"]).not.toHaveProperty("ActionsAccess");
      expect(module.behaviors["Work/Approval"].ActionsAccess).toBe(true);
      expect(module.behaviors["Work/Silent"]).not.toHaveProperty("ActionsAccess");
      // Nothing is recorded for an option the build refuses
      expect(module.models["Work/Derived"].Actions).toEqual({ anonymous: {} });
      expect(module.models["Work/SubUnreadable"].Actions).toEqual({
        constants: {},
        values: {},
        template: {},
        shorthand: {},
        spread: {},
        computed: {},
        variable: {},
        documentation: {}
      });
      const unread = (action: string, option: string, use: string) =>
        `Action ${action}: the build cannot read the option ${option}, use ${use}`;
      const hint = "`false` or an object of literals";
      expect(errors.filter(error => error.startsWith("Action ")).sort()).toEqual(
        [
          'Action DomainNames.delete: hidden, permission cannot apply to "delete", an operation of the domain, use ' +
            "@Restrict or the canAct of the model",
          'Action DomainNames.query: permission cannot apply to "query", an operation of the domain, use @Restrict or ' +
            "the canAct of the model",
          'Action DomainNames.change: rest cannot apply to "patch", an operation of the domain, use @Restrict or the ' +
            "canAct of the model",
          unread("DomainNames.query", "permission", "a string literal, not empty"),
          unread("Approval.unreadable", "rest", "`false` or an object"),
          unread("Approval.unreadable", "permission", "a string literal, not empty"),
          unread("Unreadable.constants", "hidden", "`true` or `false`"),
          unread("Unreadable.constants", "permission", "a string literal, not empty"),
          unread("Unreadable.constants", "maxMfaAge", "a string or number literal"),
          unread("Unreadable.constants", "featureFlag", "a string literal or `true`"),
          unread("Unreadable.template", "permission", "a string literal, not empty"),
          unread("Unreadable.values", "permission", "a string literal, not empty"),
          unread("Unreadable.values", "featureFlag", "a string literal or `true`"),
          unread("Unreadable.values", "maxMfaAge", "a string or number literal"),
          unread("Unreadable.values", "rest", "`false` or an object"),
          unread("Unreadable.values", "graphql", hint),
          unread("Unreadable.hints", "graphql", hint),
          unread("Unreadable.hints", "grpc", hint),
          unread("Unreadable.hints", "mcp", hint),
          unread("Unreadable.shorthand", "hidden", "`true` or `false`"),
          unread("default.anonymous", "hidden", "`true` or `false`"),
          "Action Unreadable.computed: the build cannot read [RULE]: true, write each option in the decorator",
          "Action Unreadable.spread: the build cannot read ...shared, write each option in the decorator",
          "Action Unreadable.variable: the build cannot read its options, write them as an object in the decorator, without cast"
        ].sort()
      );
    } finally {
      session.dispose();
    }
  });
});

describe("module restrictions", () => {
  it("records what @Restrict covers and refuses what it cannot apply", () => {
    const dir = join(here, "..", "test", "restrict-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { module, errors } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Town"
      });
      const restrict = (name: string) => module.models[`Town/${name}`].Restrict;
      // No decorator, no key: committed modules stay byte-identical
      expect(module.models["Town/City"]).not.toHaveProperty("Restrict");
      expect(restrict("Vault")).toBe(true);
      expect(restrict("Safe")).toBe(true);
      expect(restrict("Order")).toEqual(["create", "delete", "archive", "lock.open"]);
      // Inherited, and only added to
      expect(restrict("SmallVault")).toBe(true);
      expect(restrict("PlainOrder")).toEqual(["create", "delete", "archive", "lock.open"]);
      expect([...(restrict("SubOrder") as string[])].sort()).toEqual([
        "archive",
        "create",
        "delete",
        "lock.open",
        "query"
      ]);
      // Replaced: the list is the whole set, for its subclasses too
      const entry = (name: string) => {
        const { Restrict, RestrictReplace } = module.models[`Town/${name}`];
        return { Restrict, RestrictReplace };
      };
      expect(entry("OpenOrder")).toEqual({ Restrict: ["delete", "archive"], RestrictReplace: true });
      expect(entry("PlainOpenOrder")).toEqual({ Restrict: ["delete", "archive"], RestrictReplace: true });
      expect(entry("SubOpenOrder")).toEqual({ Restrict: ["query", "delete", "archive"], RestrictReplace: true });
      expect(entry("LastOrder")).toEqual({ Restrict: ["get"], RestrictReplace: true });
      expect(entry("OpenVault")).toEqual({ Restrict: ["delete"], RestrictReplace: true });
      expect(module.models["Town/Order"]).not.toHaveProperty("RestrictReplace");
      // Refused, and nothing is discarded
      expect(entry("EmptyReplace")).toEqual({ Restrict: true });
      expect(entry("BareReplace")).toEqual({ Restrict: true });
      for (const name of ["BothOrder", "ComputedReplace"]) {
        expect(restrict(name)).toEqual(expect.arrayContaining(["create", "delete", "archive", "lock.open"]));
        expect(module.models[`Town/${name}`]).not.toHaveProperty("RestrictReplace");
      }
      expect(restrict("House")).toEqual(["alarm.arm", "alarms.arm"]);
      const reported = errors
        .filter(error => error.includes("@Restrict"))
        .map(error => error.replace(/^.*(town\.model|anonymous)\.ts: /, ""));
      const names = "create, get, update, patch, delete, query, lock.open, lock.close";
      const orderNames = "create, get, update, patch, delete, query, archive, lock.open, lock.close";
      expect(reported).toEqual([
        "@Restrict of class has no effect, the class is not a model",
        "@Restrict.replace of Town/EmptyReplace: name what stays restricted",
        "@Restrict.replace of Town/BareReplace: name what stays restricted",
        "@Restrict.replace of Town/BothOrder: it must be the only @Restrict of the class",
        `@Restrict of Town/TypoReplace: unknown operation "drop", use one of ${orderNames}`,
        "@Restrict of Town/ComputedReplace: NAME is not a string literal",
        `@Restrict of Town/Typo: unknown operation "creat", use one of ${names}`,
        `@Restrict of Town/Typo: unknown operation "lock.brake", use one of ${names}`,
        `@Restrict of Town/Typo: unknown operation "Delete", use one of ${names}`,
        // Of the behavior of a dependency: left to the compiler, which reads its module
        '@Restrict of Town/House: unknown operation "alarms.arm", use one of create, get, update, patch, delete, ' +
          "query, alarm.<action>",
        "@Restrict of Town/Computed: NAME is not a string literal",
        "@Restrict of Town/Computed: ...[NAME] is not a string literal",
        "@Restrict of NotAModel has no effect, the class is not a model",
        "@Restrict of NotAModelEither has no effect, the class is not a model"
      ]);
    } finally {
      session.dispose();
    }
  });
});

describe("module events under strict", () => {
  it("lists the events of an optional [WEBDA_EVENTS]? member", () => {
    // `strict: true` widens `[WEBDA_EVENTS]?: ModelEvents<this>` to `ModelEvents<this> | undefined`,
    // whose union has no properties of its own: Events used to come out empty
    const dir = join(here, "..", "test", "events-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const { module, errors } = generateWebdaModule(session.ctx, {
        appPath: dir,
        rootDir: join(dir, "src"),
        outDir: join(dir, "lib"),
        namespace: "Evt"
      });
      expect(errors).toEqual([]);
      expect(module.models["Evt/Inherited"].Events).toEqual(["Created", "Deleted"]);
      expect(module.models["Evt/Extended"].Events).toEqual(["Created", "Deleted", "Archived"]);
    } finally {
      session.dispose();
    }
  });
});

describe("module relations", () => {
  const dir = join(here, "..", "test", "relation-fixture");
  let session: Session;
  let result: ReturnType<typeof generateWebdaModule>;
  beforeAll(() => {
    session = openSession(join(dir, "tsconfig.json"), dir);
    result = generateWebdaModule(session.ctx, {
      appPath: dir,
      rootDir: join(dir, "src"),
      outDir: join(dir, "lib"),
      namespace: "Rel"
    });
  }, 120_000);
  afterAll(() => session?.dispose());

  it("tells the abstract classes", () => {
    expect(result.module.models["Rel/Owned"].Abstract).toBe(true);
    // Their subclasses are not, and no key: the other modules stay the same
    expect(result.module.models["Rel/Draft"]).not.toHaveProperty("Abstract");
  });

  it("records polymorphic target constraints and reference schemas", () => {
    const report = result.module.models["Rel/Report"];
    expect(report.Relations.polymorphicLinks).toEqual([
      { attribute: "links" },
      { attribute: "bare" },
      { attribute: "optional", models: ["Rel/Author"] },
      { attribute: "restricted", models: ["Rel/Author", "Rel/Post"] }
    ]);
    expect(
      buildRelations(session.ctx, undefined, classOf(session, "report.model.ts", "Report"), name => `Rel/${name}`)
        .polymorphicLinks
    ).toEqual(report.Relations.polymorphicLinks);
    expect(result.module.models["Rel/GenericReport"].Relations.polymorphicLinks).toEqual([{ attribute: "links" }]);
    const cls = classOf(session, "report.model.ts", "Report");
    const type = session.ctx.checker.getDeclaredTypeOfSymbol(session.ctx.checker.getSymbolAtLocation(cls.name)!);
    for (const name of ["uuid", "unrelated"]) {
      expect(
        polymorphicTargetTypes(session.ctx, session.ctx.checker.getPropertyOfType(type, name), cls)
      ).toBeUndefined();
    }
    for (const schema of Object.values(report.Schemas)) {
      const restricted: any = schema.properties!.restricted;
      expect(restricted.items.properties.model.enum).toEqual(["Rel/Author", "Rel/Post"]);
      expect(restricted.items.properties.rel).toEqual({ type: "string" });
      expect(restricted.items.required).toEqual(expect.arrayContaining(["model", "key", "rel"]));
      expect(JSON.stringify(restricted)).not.toContain("posts");
    }
  });

  it("records the relation aliases as the relation type they resolve to", () => {
    expect(result.module.models["Rel/Post"].Relations).toEqual({
      parent: { attribute: "author", model: "Rel/Author", onDelete: "CASCADE" },
      links: [
        { attribute: "editor", model: "Rel/Author", type: "LINK" },
        { attribute: "reviewer", model: "Rel/Author", type: "LINK" },
        { attribute: "sponsor", model: "Rel/Author", type: "LINK" },
        { attribute: "tags", model: "Rel/Tag", type: "LINKS_ARRAY" },
        { attribute: "labels", model: "Rel/Tag", type: "LINKS_ARRAY", onDelete: "CASCADE", ownership: "CONTAINS" },
        { attribute: "related", model: "Rel/Post", type: "LINKS_SIMPLE_ARRAY" }
      ],
      // Comment declares Post as its parent (twice, an error tested below: the last one is kept)
      children: ["Rel/Comment"],
      dependents: [{ model: "Rel/Comment", attribute: "thread", type: "PARENT", onDelete: "CASCADE" }]
    });
    // The same in the discovery helper
    const relations = buildRelations(
      session.ctx,
      undefined,
      classOf(session, "blog.model.ts", "Post"),
      name => `Rel/${name}`
    );
    expect(relations.parent).toEqual({ attribute: "author", model: "Rel/Author", onDelete: "CASCADE" });
    expect(relations.links?.find(link => link.attribute === "labels")).toEqual({
      attribute: "labels",
      model: "Rel/Tag",
      type: "LINKS_ARRAY",
      onDelete: "CASCADE",
      ownership: "CONTAINS"
    });
    expect(relations.links?.map(link => link.type)).toEqual([
      "LINK",
      "LINK",
      "LINK",
      "LINKS_ARRAY",
      "LINKS_ARRAY",
      "LINKS_SIMPLE_ARRAY"
    ]);
  });

  it("records the @Index and @Unique tags of the attributes", () => {
    expect(result.module.models["Rel/Author"].Relations.indexes).toEqual([
      { attribute: "email", unique: true },
      { attribute: "name", name: "byName" },
      { attribute: "birthday", name: "byName" }
    ]);
    expect(result.module.models["Rel/Post"].Relations.indexes).toBeUndefined();
  });

  it("binds a link declared on a generic base to the subclass type argument", () => {
    expect(result.module.models["Rel/Owned"].Relations.links).toEqual([
      { attribute: "owner", type: "LINK" },
      { attribute: "reader", type: "LINK" }
    ]);
    expect(result.module.models["Rel/Draft"].Relations.links).toEqual([
      { attribute: "owner", model: "Rel/Author", type: "LINK" },
      { attribute: "reader", model: "Rel/Author", type: "LINK" }
    ]);
    // The same in the discovery helper
    const resolve = (model: string) => (model === "Author" ? "Rel/Author" : undefined);
    const linksOf = (name: string) =>
      buildRelations(session.ctx, undefined, classOf(session, "owned.model.ts", name), resolve).links;
    expect(linksOf("Owned")).toEqual([
      { attribute: "owner", type: "LINK" },
      { attribute: "reader", type: "LINK" }
    ]);
    expect(linksOf("Draft")).toEqual([
      { attribute: "owner", model: "Rel/Author", type: "LINK" },
      { attribute: "reader", model: "Rel/Author", type: "LINK" }
    ]);
  });

  it("records the attribute a ModelRelated queries", () => {
    expect(result.module.models["Rel/Author"].Relations.queries).toEqual([
      { attribute: "posts", model: "Rel/Post", targetAttribute: "author" }
    ]);
    expect(result.module.models["Rel/Tag"].Relations.queries).toEqual([
      { attribute: "posts", model: "Rel/Post", targetAttribute: "tags" },
      { attribute: "untargeted", model: "Rel/Post" }
    ]);
    expect(
      buildRelations(session.ctx, undefined, classOf(session, "blog.model.ts", "Tag"), name => `Rel/${name}`).queries
    ).toEqual([
      { attribute: "posts", model: "Rel/Post", targetAttribute: "tags" },
      { attribute: "untargeted", model: "Rel/Post" }
    ]);
  });

  it("refuses a second parent and invalid delete policies", () => {
    expect(result.errors.filter(error => !error.includes("unreadable.model.ts"))).toEqual([
      "Rel/Comment has two parents, post and thread: a model has one ModelParent (BelongTo) at most, use ModelLink " +
        "(ManyToOne) for the other",
      "Rel/Broken.owner: unknown @OnDelete FOO, expected one of CASCADE, RESTRICT, SET_NULL, NONE",
      "Rel/Broken.target: @OnDelete SET_NULL is not allowed on a ModelParent (BelongTo): a parent is mandatory, " +
        "use CASCADE, RESTRICT or NONE",
      "Rel/Broken.items: @OnDelete SET_NULL is not allowed on a Contains: the owner holds the keys, use CASCADE, " +
        "RESTRICT or NONE",
      "Rel/Broken.copies: @OnDelete RESTRICT is not allowed on a ModelsMapped, use CASCADE or NONE"
    ]);
  });

  it("records the delete policy of each relation, defaulted from its kind", () => {
    const models = result.module.models;
    expect(models["Rel/Member"].Relations).toEqual({
      parent: { attribute: "company", model: "Rel/Company", onDelete: "RESTRICT" },
      links: [
        { attribute: "mentor", model: "Rel/Member", type: "LINK", onDelete: "SET_NULL" },
        { attribute: "projects", model: "Rel/Project", type: "LINKS_SIMPLE_ARRAY", onDelete: "SET_NULL" },
        // @CascadeDelete is a synonym of @OnDelete CASCADE
        { attribute: "team", model: "Rel/Company", type: "LINK", onDelete: "CASCADE" },
        // No tag on a link: NONE, omitted
        { attribute: "employer", model: "Rel/Company", type: "LINK" },
        { attribute: "watched", model: "Rel/Project", type: "LINKS_ARRAY" },
        // A qualified type name (`models.ManyToOne`), and an empty @OnDelete keeps the default
        { attribute: "qualified", model: "Rel/Company", type: "LINK" }
      ],
      dependents: [{ model: "Rel/Member", attribute: "mentor", type: "LINK", onDelete: "SET_NULL" }]
    });
    // A parent behind an application alias of BelongTo
    expect(models["Rel/SubTask"].Relations.parent).toEqual({
      attribute: "project",
      model: "Rel/Project",
      onDelete: "CASCADE"
    });
    // Contains: the owner deletes the listed children
    expect(models["Rel/Folder"].Relations).toEqual({
      parent: { attribute: "parent", model: "Rel/Folder", onDelete: "CASCADE" },
      links: [
        { attribute: "files", model: "Rel/SubTask", type: "LINKS_ARRAY", onDelete: "CASCADE", ownership: "CONTAINS" },
        { attribute: "pinned", model: "Rel/Project", type: "LINKS_ARRAY", onDelete: "RESTRICT", ownership: "CONTAINS" }
      ],
      children: ["Rel/Folder"],
      dependents: [{ model: "Rel/Folder", attribute: "parent", type: "PARENT", onDelete: "CASCADE" }]
    });
  });

  it("back-fills children and dependents on the targets", () => {
    const models = result.module.models;
    expect(models["Rel/Company"].Relations.maps).toEqual([
      {
        attribute: "staff",
        cascadeDelete: true,
        model: "Rel/Member",
        targetLink: "employer",
        targetAttributes: ["uuid"]
      }
    ]);
    // A subclass inherits its parent relation
    expect(models["Rel/Company"].Relations.children).toEqual(["Rel/Member", "Rel/Project", "Rel/SubProject"]);
    expect(models["Rel/Company"].Relations.dependents).toEqual([
      { model: "Rel/Member", attribute: "company", type: "PARENT", onDelete: "RESTRICT" },
      // From the @CascadeDelete ModelsMapped of Company
      { model: "Rel/Member", attribute: "employer", type: "LINK", onDelete: "CASCADE" },
      { model: "Rel/Member", attribute: "team", type: "LINK", onDelete: "CASCADE" },
      { model: "Rel/Project", attribute: "company", type: "PARENT", onDelete: "CASCADE" },
      { model: "Rel/SubProject", attribute: "company", type: "PARENT", onDelete: "CASCADE" }
    ]);
    // NONE links and Contains are not dependents of their target
    expect(models["Rel/Project"].Relations.children).toEqual(["Rel/SubTask"]);
    expect(models["Rel/Project"].Relations.dependents).toEqual([
      { model: "Rel/Member", attribute: "projects", type: "LINKS_SIMPLE_ARRAY", onDelete: "SET_NULL" },
      { model: "Rel/SubTask", attribute: "project", type: "PARENT", onDelete: "CASCADE" }
    ]);
    expect(models["Rel/SubProject"].Relations).not.toHaveProperty("dependents");
    expect(models["Rel/SubTask"].Relations).not.toHaveProperty("children");
  });

  it("reads a relation that is nullable, optional or behind an alias", () => {
    const models = result.module.models;
    expect(models["Rel/Shelf"].Relations).toEqual({
      links: [
        { attribute: "owner", model: "Rel/Author", type: "LINK", onDelete: "RESTRICT" },
        { attribute: "reader", model: "Rel/Author", type: "LINK", onDelete: "SET_NULL" },
        { attribute: "keeper", model: "Rel/Author", type: "LINK" },
        { attribute: "lender", model: "Rel/Author", type: "LINK", onDelete: "CASCADE" },
        { attribute: "tags", model: "Rel/Tag", type: "LINKS_SIMPLE_ARRAY" },
        { attribute: "labels", model: "Rel/Tag", type: "LINKS_ARRAY", onDelete: "CASCADE", ownership: "CONTAINS" },
        { attribute: "weighted", model: "Rel/Tag", type: "LINKS_ARRAY" }
      ],
      // Single quotes and a template are names as double quotes are; an alias gives its parameters in its own order
      // What is not written as a name is kept as it is written
      queries: [
        { attribute: "named", model: "Rel/Post", targetAttribute: "Linked" },
        { attribute: "posts", model: "Rel/Post", targetAttribute: "author" },
        { attribute: "swapped", model: "Rel/Post", targetAttribute: "editor" }
      ],
      maps: [
        {
          attribute: "mapped",
          cascadeDelete: false,
          model: "Rel/Post",
          targetLink: "author",
          targetAttributes: ["uuid", "title"]
        }
      ],
      polymorphicLinks: [{ attribute: "any", models: ["Rel/Author"] }],
      children: ["Rel/Loan"],
      dependents: [{ model: "Rel/Loan", attribute: "shelf", type: "PARENT", onDelete: "RESTRICT" }]
    });
    expect(models["Rel/Loan"].Relations).toEqual({
      parent: { attribute: "shelf", model: "Rel/Shelf", onDelete: "RESTRICT" }
    });
    // The delete policies reach the target
    expect(models["Rel/Author"].Relations.dependents).toEqual(
      expect.arrayContaining([
        { model: "Rel/Shelf", attribute: "owner", type: "LINK", onDelete: "RESTRICT" },
        { model: "Rel/Shelf", attribute: "reader", type: "LINK", onDelete: "SET_NULL" },
        { model: "Rel/Shelf", attribute: "lender", type: "LINK", onDelete: "CASCADE" },
        { model: "Rel/Receipt", attribute: "owner", type: "PARENT", onDelete: "CASCADE" }
      ])
    );
    // An alias without parameters holds the model, and a key is a name whatever its quotes
    expect(models["Rel/Receipt"].Relations.parent).toEqual({
      attribute: "owner",
      model: "Rel/Author",
      onDelete: "CASCADE"
    });
    expect(models["Rel/Receipt"].PrimaryKey).toEqual(["owner", "at"]);
    // The same in the discovery helper
    const relations = buildRelations(
      session.ctx,
      undefined,
      classOf(session, "nullable.model.ts", "Shelf"),
      name => `Rel/${name}`
    );
    expect(relations.links).toEqual(models["Rel/Shelf"].Relations.links);
    expect(relations.queries).toEqual(models["Rel/Shelf"].Relations.queries);
    expect(relations.polymorphicLinks).toEqual(models["Rel/Shelf"].Relations.polymorphicLinks);
    expect(
      buildRelations(session.ctx, undefined, classOf(session, "nullable.model.ts", "Receipt"), name => `Rel/${name}`)
        .parent
    ).toEqual(models["Rel/Receipt"].Relations.parent);
  });

  it("refuses a relation it cannot read, with its file, model and attribute", () => {
    const unread = (attribute: string, type: string, relation: string) =>
      `Rel/Unreadable.${attribute} (src/unreadable.model.ts): '${type}' is not read as a relation, its values ` +
      `would be stored without link, delete policy or conversion. Declare the attribute with ${relation} alone, ` +
      `'| null' and '| undefined' apart, or tag it @ignore when it is not a relation of the model`;
    expect(result.errors.filter(error => error.includes("unreadable.model.ts"))).toEqual([
      "Rel/Unreadable.stamp (src/unreadable.model.ts): 'Stamp | null' is not read as a Behavior, declare it " +
        "'Stamp': a Behavior is always there",
      unread("either", "ModelLink<Author> | ModelLink<Post>", "ModelLink"),
      unread("alias", "Either | null", "RelateTo"),
      unread("list", "ModelLink<Author>[]", "ModelLink"),
      unread("pair", "readonly [first: ModelLink<Author>, second?: string]", "ModelLink"),
      unread("rest", "[string, ...ModelLink<Author>[]]", "ModelLink"),
      unread("optional", "[ModelLink<Author>?]", "ModelLink"),
      unread("both", "ModelLink<Author> & { since: number }", "ModelLink"),
      unread("later", "Promise<ModelParent<Author>>", "ModelParent"),
      "Rel/Unreadable.inferred (src/unreadable.model.ts): its ModelLink is not read as a relation without a type, " +
        "declare it 'inferred: ModelLink<...>'",
      "Rel/Shortened.mapped (src/unreadable.model.ts): 'ModelsMapped<Post>' misses 2 type argument(s) of " +
        "ModelsMapped: the relation cannot be read"
    ]);
    // What is tagged @ignore, or holds no relation, is left alone
    expect(result.module.models["Rel/Unreadable"].Relations).toEqual({});
    expect(result.module.models["Rel/Stamped"].Relations).toEqual({
      behaviors: [{ attribute: "stamp", behavior: "Rel/Stamp" }]
    });
    expect(
      buildRelations(session.ctx, undefined, classOf(session, "unreadable.model.ts", "Unreadable"), name => name)
    ).toEqual({});
  });

  it("keeps the delete policy tags out of the schemas", () => {
    const schemas = JSON.stringify(result.module.models["Rel/Member"].Schemas);
    expect(schemas).toContain('"mentor"');
    expect(schemas).not.toContain("OnDelete");
    expect(JSON.stringify(result.module.models["Rel/Company"].Schemas)).not.toContain("CascadeDelete");
  });

  it("does the same in the discovery helper", () => {
    const resolve = (name: string) => `Rel/${name}`;
    const relations = Object.fromEntries(
      ["Company", "Project", "SubTask", "Member"].map(name => [
        `Rel/${name}`,
        buildRelations(session.ctx, undefined, classOf(session, "policy.model.ts", name), resolve)
      ])
    );
    backfillModelRelations(relations);
    expect(relations["Rel/SubTask"].parent).toEqual({
      attribute: "project",
      model: "Rel/Project",
      onDelete: "CASCADE"
    });
    expect(relations["Rel/Member"].parent).toEqual({
      attribute: "company",
      model: "Rel/Company",
      onDelete: "RESTRICT"
    });
    expect(relations["Rel/Project"].children).toEqual(["Rel/SubTask"]);
    expect(relations["Rel/Project"].dependents).toEqual([
      { model: "Rel/Member", attribute: "projects", type: "LINKS_SIMPLE_ARRAY", onDelete: "SET_NULL" },
      { model: "Rel/SubTask", attribute: "project", type: "PARENT", onDelete: "CASCADE" }
    ]);
  });
});

/**
 * Committed module of a package, when its dependencies are installed.
 * @param relative - repo-relative package directory
 * @returns the parsed module, or undefined to skip
 */
function committedModule(relative: string): any {
  const root = join(repo, relative);
  if (!existsSync(join(root, "node_modules")) || !existsSync(join(root, "webda.module.json"))) return undefined;
  return JSON.parse(readFileSync(join(root, "webda.module.json"), "utf8"));
}

/**
 * The generated module against the committed artefact, by section. The
 * committed files are written by the TypeScript 6 generator, so matching them
 * is evidence for the port rather than a restatement of it.
 */
describe("reverse relation attribute metadata", () => {
  it("keeps explicit attributes and omits unspecified ones in the discovery helper", () => {
    const dir = join(here, "..", "test", "parity-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      const relations = buildRelations(
        session.ctx,
        undefined,
        classOf(session, "book.model.ts", "Book"),
        name => `Test/${name}`
      );
      expect(relations.queries).toEqual([
        { attribute: "siblings", model: "Test/Book", targetAttribute: "author" },
        { attribute: "related", model: "Test/Book" }
      ]);
    } finally {
      session.dispose();
    }
  });
});

describe.each([["sample-app"], ["sample-apps/blog-system"], ["packages/core"]])("module for %s", relative => {
  const root = join(repo, relative);
  const committed = committedModule(relative);
  let result: ReturnType<typeof generateWebdaModule> | undefined;
  beforeAll(() => {
    if (!committed) return;
    const session = openSession(join(root, "tsconfig.json"), root);
    try {
      result = generateWebdaModule(session.ctx, { appPath: root, namespace: namespaceOf(root) });
    } finally {
      session.dispose();
    }
  }, 120_000);

  it("matches model Actions, Events and PrimaryKey", () => {
    if (!committed) return;
    for (const [name, entry] of Object.entries<any>(committed.models)) {
      const got = result!.module.models[name];
      expect(JSON.stringify(got.Actions), `${name} Actions`).toBe(JSON.stringify(entry.Actions));
      expect(JSON.stringify(got.Events), `${name} Events`).toBe(JSON.stringify(entry.Events));
      expect(JSON.stringify(got.PrimaryKey), `${name} PrimaryKey`).toBe(JSON.stringify(entry.PrimaryKey));
      expect(JSON.stringify(got.Shared), `${name} Shared`).toBe(JSON.stringify(entry.Shared));
    }
  });

  it("extracts targetAttribute from typeArguments[2] for ModelRelated", () => {
    if (relative !== "packages/core" || !committed) return;
    const userQueries = result!.module.models["Webda/SimpleUser"]?.Relations?.queries;
    const identsQuery = userQueries?.find(q => q.attribute === "_idents");
    expect(identsQuery).toEqual({
      attribute: "_idents",
      model: "Webda/Ident",
      targetAttribute: "_user"
    });
  });

  it("matches service commands, capabilities and Configuration", () => {
    if (!committed) return;
    for (const section of ["moddas", "beans"] as const) {
      for (const [name, entry] of Object.entries<any>(committed[section])) {
        const got: any = result!.module[section][name];
        expect(JSON.stringify(got.commands), `${name} commands`).toBe(JSON.stringify(entry.commands));
        expect(got.capabilities, `${name} capabilities`).toEqual(entry.capabilities);
        expect(got.Configuration, `${name} Configuration`).toBe(entry.Configuration);
      }
    }
  });

  it("matches behaviors and top-level capabilities", () => {
    if (!committed) return;
    expect(JSON.stringify(result!.module.behaviors)).toBe(JSON.stringify(committed.behaviors));
    expect(result!.module.capabilities).toEqual(committed.capabilities);
  });

  it("matches the committed module apart from newly recorded REST bindings", () => {
    if (!committed) return;
    const legacy = (key: string, value: unknown) => (key === "x-webda-rest" ? undefined : value);
    expect(JSON.stringify(result!.module, legacy, 2)).toBe(JSON.stringify(committed, legacy, 2));
    expect(result!.errors).toEqual([]);
    expect(result!.namingViolations).toEqual([]);
  });

  it.runIf(relative === "packages/core")("binds a link declared on a generic base to the subclass argument", () => {
    if (!committed) return;
    const linksOf = (model: string) => result!.module.models[model].Relations.links;
    expect(linksOf("Webda/AbstractOwnerModel")).toEqual([{ attribute: "_user", type: "LINK" }]);
    expect(linksOf("Webda/OwnerModel")).toEqual([{ attribute: "_user", model: "Webda/User", type: "LINK" }]);
  });
});

/**
 * A model extending a model from a dependency package: hawk's `ApiKey` extends
 * `@webda/core`'s `OwnerModel`. The dependency's models are not local, so their
 * names come from its `webda.module.json`, and the relations they declare come
 * from its declaration files.
 */
describe("model extending a dependency's model", () => {
  const root = join(repo, "packages/hawk");
  const available = existsSync(join(root, "node_modules")) && existsSync(join(repo, "packages/core/webda.module.json"));
  let result: ReturnType<typeof generateWebdaModule> | undefined;
  beforeAll(() => {
    if (!available) return;
    const session = openSession(join(root, "tsconfig.json"), root);
    try {
      result = generateWebdaModule(session.ctx, { appPath: root, namespace: namespaceOf(root) });
    } finally {
      session.dispose();
    }
  }, 120_000);

  it("records the dependency's models as ancestors", () => {
    if (!available) return;
    expect(result!.module.models["Webda/ApiKey"].Ancestors).toEqual(["Webda/OwnerModel", "Webda/AbstractOwnerModel"]);
    expect(result!.errors).toEqual([]);
  });

  it("records relations inherited from the dependency's models", () => {
    if (!available) return;
    // `_user: ModelLink<T>` is declared on the generic base, `OwnerModel` binds `T` to `User`
    expect(result!.module.models["Webda/ApiKey"].Relations.links).toEqual([
      { attribute: "_user", model: "Webda/User", type: "LINK" }
    ]);
  });
});

/**
 * `@Action({ name })` on a model: async's `AsyncAction.statusAction` cannot be
 * a method called `status` (that is a property), so it is exposed under the
 * name option. The action, and its schemas, take the exposed name.
 */
describe("model action exposed under another name", () => {
  const root = join(repo, "packages/async");
  const available = existsSync(join(root, "node_modules")) && existsSync(join(repo, "packages/core/webda.module.json"));
  let result: ReturnType<typeof generateWebdaModule> | undefined;
  beforeAll(() => {
    if (!available) return;
    const session = openSession(join(root, "tsconfig.json"), root);
    try {
      result = generateWebdaModule(session.ctx, { appPath: root, namespace: namespaceOf(root) });
    } finally {
      session.dispose();
    }
  }, 120_000);

  it("records the action under its name, with the method as handler", () => {
    if (!available) return;
    expect(result!.module.models["Webda/AsyncAction"].Actions).toEqual({
      status: { openapi: { hidden: true }, handler: "statusAction" }
    });
    expect(result!.errors).toEqual([]);
  });

  it("names the action schemas after the exposed name", () => {
    if (!available) return;
    const schemas = Object.keys(result!.module.schemas);
    expect(schemas).toContain("Webda/AsyncAction.status.input");
    expect(schemas).toContain("Webda/AsyncAction.status.output");
    expect(schemas.filter(name => name.includes(".statusAction."))).toEqual([]);
  });
});

describe("worker module request", () => {
  it("answers a module request alongside the other kinds", () => {
    const response = handle({
      project: fixture,
      requests: [
        { id: "m", kind: "module", file: "", className: "" },
        { id: "missing", kind: "service", file: join(fixture, "src", "behaviors.ts"), className: "Nope" }
      ]
    });
    const result: any = response.results.m;
    expect(result.module.$schema).toBe("https://webda.io/schemas/webda.module.v4.json");
    expect(Object.keys(result.module.behaviors)).toContain("Custom/Named");
    expect(Array.isArray(result.namingViolations)).toBe(true);
    expect(response.errors.missing).toMatch(/not found/);
  });
});

describe("module primary key separator", () => {
  it("inherits PrimaryKey and PrimaryKeySeparator from a parent model", () => {
    const dir = join(here, "..", "test", "separator-fixture");
    const session = openSession(join(dir, "tsconfig.json"), dir);
    try {
      for (const name of ["Keyed", "KeyedChild"]) {
        const cls = classOf(session, "keyed.model.ts", name);
        expect(buildModelPrimaryKey(session.ctx, cls), name).toEqual(["a", "b"]);
        expect(buildModelPrimaryKeySeparator(session.ctx, cls), name).toBe(":");
      }
      expect(buildModelPrimaryKeySeparator(session.ctx, classOf(session, "keyed.model.ts", "Plain"))).toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  /**
   * The errors of a project about its visibility tags.
   * @param files - its files, by path; an application in `app`
   * @returns the errors, the path of the application left out, and the module
   */
  const visibilityErrors = (files: Record<string, string>) => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-docs-")));
    const appPath = join(tmpDir, "app");
    try {
      const all: Record<string, string> = {
        "app/node_modules/@webda/models/package.json": '{ "name": "@webda/models", "types": "index.d.ts" }',
        "app/node_modules/@webda/models/index.d.ts":
          "export class Model { a: string; /** @serverOnly */ b: string; }\n",
        "app/package.json": '{ "name": "app" }',
        "app/tsconfig.json": '{ "compilerOptions": { "strict": false, "types": [] }, "include": ["src/**/*"] }',
        ...files
      };
      for (const [path, content] of Object.entries(all)) {
        mkdirSync(dirname(join(tmpDir, path)), { recursive: true });
        writeFileSync(join(tmpDir, path), content);
      }
      const session = openSession(join(appPath, "tsconfig.json"), appPath);
      try {
        const { errors, module } = generateWebdaModule(session.ctx, { appPath, namespace: "Test" });
        return { errors: errors.map(error => error.replace(`${appPath.replace(/\\/g, "/")}/`, "")), module };
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };
  /**
   * The error of a tag TypeScript does not read.
   * @param file - the file
   * @param tag - the tag
   * @param place - where it is
   * @returns the message
   */
  const unread = (file: string, tag: string, place: string) =>
    `${file}: @${tag} is not read ${place}: TypeScript ignores this comment. ` +
    "Write it in the last comment above the attribute, on a line of its own";

  it("refuses the visibility tags TypeScript does not read", () => {
    const { errors, module } = visibilityErrors({
      "app/src/users.model.ts": `import { Model } from "@webda/models";
import { Address, Card } from "./types";
declare function Dec(): any;
export class User extends Model {
  name: string; /** @serverOnly */ same: string;
  /** @serverOnly */ read: string;
  /**
   * Read too
   * @readOnly
   */
  above: string;
  @Dec() /** @readOnly */ decorated: string;
  /** @serverOnly */ /** Documented twice */ twice: string;
  held: { /** @serverOnly */ inline: string; plain: string };
  addresses: Address[];
  inferred = { shown: "", /** @serverOnly */ kept: "" };
  [key: string]: any; /** Not a visibility */ other: any;
  before: string; /** @readonly */
  constructor(/** @readOnly */ public parameter: string) { super(); }
  last: string; /**
   * @SchemaIgnore
   */
}
export class Empty {}
/** @WebdaBehavior */
export class Vault {
  hint: string; /** @serverOnly */ pin: string;
  card: Card;
  pattern: \`a-\${string}\`;
}
`,
      "app/src/types.ts": `export interface Address { street: string; /** @readOnly */ code: string }
export type Card = { brand: string; /** @serverOnly */ number: string };
`
    });
    const file = "src/users.model.ts";
    expect(errors.sort()).toEqual(
      [
        unread(file, "serverOnly", "before same in User"),
        unread(file, "readOnly", "before decorated in User"),
        unread(file, "serverOnly", "before twice in User"),
        unread(file, "readonly", "in User"),
        unread(file, "SchemaIgnore", "at the end of User"),
        unread(file, "serverOnly", "before inline in a type"),
        unread(file, "serverOnly", "before kept in a type"),
        unread(file, "serverOnly", "before pin in Vault"),
        unread("src/types.ts", "readOnly", "before code in Address"),
        unread("src/types.ts", "serverOnly", "before number in a type")
      ].sort()
    );
    // The reason of the error: these are sent
    const { Output } = module.models["Test/User"].Schemas as any;
    expect(Object.keys(Output.properties)).toEqual(expect.arrayContaining(["same", "twice"]));
    expect(Object.keys(Output.properties)).not.toContain("read");
  });

  it.each([
    [
      "in a type no model holds",
      `export interface Props { /** @readonly */ id: string }
export function render(props: { /** @readonly */ id: string }) { return props; }
export enum Level { /** @readonly */ LOW, HIGH }
export class User extends Model {
  level: Level;
  show(options: { /** @readOnly */ id: string }): Props { return options; }
}`
    ],
    [
      "documenting an attribute in a comment",
      `export class User extends Model {
  /** @serverOnly */
  // private readonly token?: string;
  /** The name */
  name: string;
  /** @serverOnly */
  /* secret: string; */
  /** The label */
  label: string;
  /** @serverOnly */
  // token: string;
}`
    ],
    [
      "documenting nothing",
      `export class User extends Model {
  name: string;
  /** @serverOnly */
}`
    ],
    [
      "named in the text of a comment",
      `export class User extends Model {
  /** This one is not @serverOnly */
  /** The name */
  name: string;
}`
    ]
  ])("accepts a visibility tag %s", (_place, content) => {
    const { errors, module } = visibilityErrors({
      "app/src/users.model.ts": `import { Model } from "@webda/models";\n${content}\n`
    });
    expect(errors).toEqual([]);
    expect(Object.keys(module.models)).toEqual(["Test/User"]);
  });

  it.each(["// bcrypt: never sent", "// bcrypt hash; private", "/* old: string */"])(
    "refuses a visibility tag after an attribute, whatever ordinary comment follows: %s",
    comment => {
      for (const end of ["", "\n  name: string;", "\n  /** The name */\n  name: string;"]) {
        const { errors } = visibilityErrors({
          "app/src/users.model.ts":
            'import { Model } from "@webda/models";\n' +
            `export class User extends Model {\n  hash: string; /** @serverOnly */ ${comment}${end}\n}\n`
        });
        const place = end ? "before name in User" : "at the end of User";
        expect(errors).toEqual([unread("src/users.model.ts", "serverOnly", place)]);
      }
    }
  );

  it("refuses a visibility tag inside the declaration of an attribute", () => {
    const { errors } = visibilityErrors({
      "app/src/users.model.ts": `import { Model } from "@webda/models";
export interface Held { "quoted-name": string /** @serverOnly */, other: string }
export class User extends Model {
  after: string /** @serverOnly */;
  before: /** @serverOnly */ string;
  colon /** @serverOnly */: string;
  nested: Array</** @serverOnly */ string>;
  value = /** @serverOnly */ "";
  shape: /** @serverOnly */ { a: string };
  last: string // Its own text
    /** The hash. @serverOnly */;
  ["computed"]: string /** @serverOnly */;
  get read(): /** @serverOnly */ string { return ""; }
  held: Held;
  text = "/** @serverOnly */";
  template = \`/** @serverOnly */\`;
  empty: { /** @serverOnly */ };
  object = { /** @serverOnly */
    /** The name */
    a: "" };
  call: (/** @readOnly */ id: string) => void = (/** @readOnly */ id: string) => {
    /** @readOnly */
    id.toString();
  };
  method(/** @readOnly */ id: string) { /** @readOnly */ }
}
`
    });
    const file = "src/users.model.ts";
    const inside = (name: string, owner: string = "User") =>
      unread(file, "serverOnly", `in the declaration of ${name} in ${owner}`);
    expect(errors.sort()).toEqual(
      [
        ...["after", "before", "colon", "nested", "value", "shape", "last", "an attribute", "read"].map(name =>
          inside(name)
        ),
        inside("quoted-name", "Held"),
        unread(file, "serverOnly", "before a in a type")
      ].sort()
    );
  });

  it("refuses out of place the tags the compiler reads in place, and only them", () => {
    const comments: [comment: string, read: boolean][] = [
      ["/** @serverOnly */", true],
      ["/**@serverOnly*/", true],
      ["/** The hash. @serverOnly */", true],
      ["/**\n * Some text @serverOnly more text\n */", true],
      ["/**\n * Some text\n *@serverOnly\n */", true],
      ["/**\n * - @serverOnly\n */", true],
      ["/** ( @serverOnly ) */", true],
      ["/** @see a @serverOnly */", true],
      ["/** @default `a` @serverOnly */", true],
      ["/** An open ` quote\n * @serverOnly */", true],
      ["/** {@link Foo} @serverOnly */", true],
      ["/** Not `@serverOnly` */", false],
      ["/** Not ` @serverOnly ` */", false],
      ["/** @see ` @serverOnly ` */", false],
      ["/** An open ` quote @serverOnly */", false],
      ["/**\n * ```ts\n * @serverOnly\n * text @serverOnly\n * ```\n */", false],
      ["/**\n * ```\n * @serverOnly\n */", false],
      ["/** See {@link Foo @serverOnly} */", false],
      ["/** See {@linkcode @serverOnly} */", false],
      ["/** See {@link Foo\n * @serverOnly } */", false],
      ["/** (@serverOnly) */", false],
      ["/** me@serverOnly.com */", false],
      ["/** `a`@serverOnly */", false],
      ["/** @serverOnly-ish */", false],
      ["/** @serverOnlyish */", false]
    ];
    const names = comments.map((_, index) => `p${index}`);
    const model = (attributes: string[]) =>
      `import { Model } from "@webda/models";\nexport class User extends Model {\n${attributes.join("\n")}\n}\n`;
    const inPlace = visibilityErrors({
      "app/src/users.model.ts": model(comments.map(([comment], index) => `${comment}\np${index}: string;`))
    });
    const sent = Object.keys((inPlace.module.models["Test/User"].Schemas as any).Output.properties);
    const outOfPlace = visibilityErrors({
      "app/src/users.model.ts": model(
        comments.map(([comment], index) => `a${index}: string; ${comment} p${index}: string;`)
      )
    });
    const expected = names.filter((_, index) => comments[index][1]);
    expect(inPlace.errors).toEqual([]);
    expect(names.filter(name => !sent.includes(name))).toEqual(expected);
    expect(outOfPlace.errors).toEqual(
      expected.map(name => unread("src/users.model.ts", "serverOnly", `before ${name} in User`))
    );
  });

  it("reads the comments of a type one by one", () => {
    const { errors } = visibilityErrors({
      "app/src/users.model.ts": `import { Model } from "@webda/models";
export class User extends Model {
  hash: string; /** The hash. @serverOnly */ /* Its own text */
  name: string; /* Other text */ /** The label */ label: string; /**/ /** @readOnly */ code: string;
}
`
    });
    expect(errors.sort()).toEqual([
      unread("src/users.model.ts", "readOnly", "before code in User"),
      unread("src/users.model.ts", "serverOnly", "before name in User")
    ]);
  });

  it("does not take the text of a literal for a comment", () => {
    const { errors } = visibilityErrors({
      "app/src/users.model.ts": `import { Model } from "@webda/models";
declare function Dec(...args: any[]): any;
export class User extends Model {
  @Dec("src/**") @readonly name: string;
  @Dec("src/**", '/** @serverOnly */') label: string;
  @Dec(\`/** @serverOnly */\`, \`src/**\${"/** @readOnly */"}/** @readOnly */\${1}/** @readOnly */\`) template: string;
  @Dec(/[/**]@serverOnly /, { glob: ["**/*.ts", "/** @readOnly */"] }) pattern: string;
  @Dec("src/**") /** @serverOnly */ secret: string;
  @Dec(\`src/**\`, /** @readOnly */ "*/") code: string;
  "/** @serverOnly */": string;
  ["/** @readOnly */"]: string;
  glob = "src/**"; /** @readOnly */ after: string;
  @Dec("/** @serverOnly */") run() {}
}
declare function readonly(...args: any[]): any;
`
    });
    const file = "src/users.model.ts";
    expect(errors.sort()).toEqual([
      unread(file, "readOnly", "before after in User"),
      unread(file, "readOnly", "before code in User"),
      unread(file, "serverOnly", "before secret in User")
    ]);
  });

  it.each(["//", "/", "//\n", "/**/"])("checks a file of 1 MB of %j", unit => {
    const { errors } = visibilityErrors({
      "app/src/users.model.ts":
        'import { Model } from "@webda/models";\n' +
        `export class User extends Model {\n  hash: string; /** @serverOnly */ //${unit.repeat(1_000_000 / unit.length)}\n}\n`
    });
    expect(errors).toEqual([unread("src/users.model.ts", "serverOnly", "at the end of User")]);
  });

  it("only checks the visibility tags of the files of the project", () => {
    const { errors } = visibilityErrors({
      "application/held.ts": "export interface Held { a: string; /** @serverOnly */ b: string }\n",
      "app/src/users.model.ts":
        'import { Model } from "@webda/models";\nimport type { Held } from "../../application/held";\n' +
        "export class User extends Model { held: Held }\n"
    });
    expect(errors).toEqual([]);
  });

  it("refuses to extend a model built by a former compiler", () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-former-")));
    try {
      /**
       * Write a file of the project.
       * @param path - its path
       * @param content - its content, an object as JSON
       */
      const write = (path: string, content: string | object) => {
        mkdirSync(dirname(join(tmpDir, path)), { recursive: true });
        writeFileSync(join(tmpDir, path), typeof content === "string" ? content : JSON.stringify(content));
      };
      write("node_modules/@webda/models/package.json", { name: "@webda/models", types: "index.d.ts" });
      write("node_modules/@webda/models/index.d.ts", "export class Model { uuid: string; }\n");
      for (const [name, marker] of [
        ["former", "toDto$auto"],
        ["current", "toDTO$auto"]
      ]) {
        write(`node_modules/${name}/package.json`, { name, types: "lib/index.d.ts" });
        write(
          `node_modules/${name}/lib/index.d.ts`,
          'import { Model } from "@webda/models";\nexport declare class Account extends Model {}\n'
        );
        write(`node_modules/${name}/webda.module.json`, {
          models: { [`${name}/Account`]: { Import: "lib/index:Account", Schemas: { Output: { $webda: marker } } } }
        });
      }
      write("package.json", { name: "app" });
      write("tsconfig.json", { compilerOptions: { strict: false, types: [] }, include: ["src/**/*"] });
      write(
        "src/users.model.ts",
        'import { Account as Former } from "former";\nimport { Account as Current } from "current";\n' +
          "export class One extends Former {}\nexport class Two extends One {}\nexport class Three extends Current {}\n"
      );
      const session = openSession(join(tmpDir, "tsconfig.json"), tmpDir);
      try {
        const { errors, module } = generateWebdaModule(session.ctx, { appPath: tmpDir, namespace: "Test" });
        expect(module.models["Test/Two"].Ancestors).toEqual(["Test/One", "former/Account"]);
        const reason =
          'extends former/Account of the package "former", built by a former version of the Webda compiler: which of ' +
          "its attributes are only for the server is not known. Rebuild or upgrade this package first";
        expect(errors).toEqual([`Test/One ${reason}`, `Test/Two ${reason}`]);
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles declarative WEBDA_ACTIONS, bare @NotEnumerable, ModelLinksMap, unresolvable ModelLinksAny, and unexported parameters", () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-mod-")));
    try {
      const corePkg = join(tmpDir, "node_modules", "@webda", "core");
      const modelsPkg = join(tmpDir, "node_modules", "@webda", "models");
      mkdirSync(corePkg, { recursive: true });
      mkdirSync(modelsPkg, { recursive: true });
      writeFileSync(join(corePkg, "package.json"), JSON.stringify({ name: "@webda/core", types: "index.d.ts" }));
      writeFileSync(
        join(corePkg, "index.d.ts"),
        `export class ServiceParameters {}\nexport class Service<T extends ServiceParameters = ServiceParameters> {}\n`
      );
      writeFileSync(join(modelsPkg, "package.json"), JSON.stringify({ name: "@webda/models", types: "index.d.ts" }));
      writeFileSync(
        join(modelsPkg, "index.d.ts"),
        `export declare const WEBDA_ACTIONS: unique symbol;\n` +
          `export class Model {}\n` +
          `export class ModelLinksMap<T> {}\n` +
          `export class ModelLinksAny<K, T> {}\n`
      );

      mkdirSync(join(tmpDir, "src"), { recursive: true });
      writeFileSync(
        join(tmpDir, "src", "local-sym.model.ts"),
        `import { Model } from "@webda/models";\n` +
          `declare const WEBDA_ACTIONS: unique symbol;\n` +
          `export class LocalSymItem extends Model {\n` +
          `  declare [WEBDA_ACTIONS]: { ignored: () => void };\n` +
          `}\n`
      );
      writeFileSync(
        join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { strict: false, experimentalDecorators: true, types: [] },
          include: ["src/**/*"]
        })
      );
      writeFileSync(
        join(tmpDir, "src", "items.model.ts"),
        `import { Model, WEBDA_ACTIONS, ModelLinksMap, ModelLinksAny } from "@webda/models";\n` +
          `import { Service, ServiceParameters } from "@webda/core";\n` +
          `declare const NotEnumerable: PropertyDecorator;\n` +
          `declare const ns: { Dec: () => MethodDecorator };\n` +
          `declare const LOCAL_ACTIONS: unique symbol;\n` +
          `class UnexportedModelParams {}\n` +
          `class UnexportedServiceParams extends ServiceParameters {}\n` +
          `class PlainTarget {}\n` +
          `export class LinkedItem extends Model {\n` +
          `  declare [LOCAL_ACTIONS]: { ignored: () => void };\n` +
          `}\n` +
          `export class MainItem extends Model {\n` +
          `  static Parameters = UnexportedModelParams;\n` +
          `  declare [WEBDA_ACTIONS]: { declarativeAct: () => void };\n` +
          `  @NotEnumerable\n` +
          `  skippedProp: string = "";\n` +
          `  mapped: ModelLinksMap<LinkedItem>;\n` +
          `  brokenPoly: ModelLinksAny<string, PlainTarget>;\n` +
          `  @ns.Dec()\n` +
          `  otherMethod(): void {}\n` +
          `}\n` +
          `/** @WebdaModda BadModda */\n` +
          `export class BadModda extends Service<UnexportedServiceParams> {}\n`
      );
      const session = openSession(join(tmpDir, "tsconfig.json"), tmpDir);
      try {
        const res = generateWebdaModule(session.ctx, { appPath: tmpDir, namespace: "Test" });
        expect(res.module.models["Test/MainItem"].Actions).toHaveProperty("declarativeAct");
        expect(res.module.models["Test/MainItem"].Relations.links).toEqual([
          { attribute: "mapped", model: "Test/LinkedItem", type: "LINKS_MAP" }
        ]);
        expect(res.errors.some(e => e.includes("Cannot resolve polymorphic targets"))).toBe(true);
        expect(res.errors.some(e => e.includes("UnexportedModelParams"))).toBe(true);
        expect(res.errors.some(e => e.includes("UnexportedServiceParams"))).toBe(true);
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves inherited node_modules ServiceParameters without .d suffix (#1164)", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "webda-bean-params-"));
    try {
      mkdirSync(join(tmpDir, "src"), { recursive: true });
      mkdirSync(join(tmpDir, "node_modules/@webda/core/lib"), { recursive: true });
      writeFileSync(
        join(tmpDir, "node_modules/@webda/core/package.json"),
        JSON.stringify({ name: "@webda/core", main: "lib/index.js", types: "lib/index.d.ts" })
      );
      writeFileSync(
        join(tmpDir, "node_modules/@webda/core/lib/index.d.ts"),
        `export class ServiceParameters {}\nexport class Service<T extends ServiceParameters = ServiceParameters> { parameters!: T; }\n`
      );
      writeFileSync(
        join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", outDir: "lib" },
          include: ["src/**/*"]
        })
      );
      writeFileSync(
        join(tmpDir, "src/mybean.service.ts"),
        `import { Service } from "@webda/core";\nconst Bean = (_c: any) => {};\n@Bean\nexport class MyBeanService extends Service {}\n`
      );
      const session = openSession(join(tmpDir, "tsconfig.json"), tmpDir);
      try {
        const res = generateWebdaModule(session.ctx, { appPath: tmpDir, namespace: "Test" });
        const config = res.module.beans["Test/MyBeanService"]?.Configuration;
        expect(config).toBe("node_modules/@webda/core/lib/index:ServiceParameters");
        expect(config).not.toContain(".d:");
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
