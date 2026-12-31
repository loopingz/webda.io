import { describe, it } from "vitest";
import * as assert from "assert";
import {
  CoreModel as UuidModel,
  EventRepository,
  MemoryRepository,
  OwnerModel,
  registerFeatureFlagProvider,
  registerOperationAuthorizer,
  registerOperationFeatureFlag,
  registerRepository,
  runWithInstanceStorage,
  useCoreEvents,
  User,
  WebdaError
} from "@webda/core";
import { GraphQLObjectType } from "graphql";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { GraphQLService } from "./graphql.service.js";
import { createFromInput, enforceModelOperationPermission, loadForAction, updateFromInput } from "./mutations.js";

/**
 * Opted-in model: the static form only
 */
class OpenDoc extends UuidModel {
  static Metadata: any = { Identifier: "Test/OpenDoc", PrimaryKey: ["uuid"], Relations: {} };
  name: string;
  static canAct(): boolean {
    return true;
  }
}
OpenDoc.registerSerializer();

/**
 * Model defining neither canAct form
 */
class ClosedDoc extends UuidModel {
  static Metadata: any = { Identifier: "Test/ClosedDoc", PrimaryKey: ["uuid"], Relations: {} };
  name: string;
}
ClosedDoc.registerSerializer();

/**
 * Open parent whose repository also holds the rows of a closed subclass
 */
class PubBase extends UuidModel {
  static Metadata: any = { Identifier: "Test/PubBase", PrimaryKey: ["uuid"], Relations: {}, Subclasses: [] };
  title: string;
  static canAct(): boolean {
    return true;
  }
}
class SecretChild extends PubBase {
  static Metadata: any = { Identifier: "Test/SecretChild", PrimaryKey: ["uuid"], Relations: {}, Subclasses: [] };
  static canAct(): string {
    return "secret";
  }
}
PubBase.Metadata.Subclasses = [SecretChild];
/**
 * Closed by the instance form, below the open static form of its parent
 */
class Notice extends PubBase {
  static Metadata: any = { Identifier: "Test/Notice", PrimaryKey: ["uuid"], Relations: {}, Subclasses: [] };
  canAct(): boolean | string {
    return this.title.startsWith("secret") ? "secret" : true;
  }
}
Notice.registerSerializer();
PubBase.registerSerializer();
SecretChild.registerSerializer();

/**
 * Owner-only children, with a server-only attribute
 */
class Child extends OwnerModel {
  // What the compiler generates for `@serverOnly`
  static Metadata: any = {
    Identifier: "Test/Child",
    PrimaryKey: ["uuid"],
    Relations: {},
    Schemas: {
      Output: { properties: { uuid: { type: "string" } } },
      ServerOnly: { properties: { __secret: { serverOnly: true } } }
    }
  };
  parent: string;
  /** @serverOnly */
  __secret: string;
}
Child.registerSerializer();

/**
 * Model whose canAct throws a non-permission error on create, and on get once `boom` is set
 */
class Fragile extends UuidModel {
  static Metadata: any = { Identifier: "Test/Fragile", PrimaryKey: ["uuid"], Relations: {} };
  boom?: boolean;
  async canAct(_context: any, action: string): Promise<boolean | string> {
    if (action === "create") {
      throw new WebdaError.BadRequest("Secret too short");
    }
    if (this.boom) {
      throw new Error("db down");
    }
    return true;
  }
}
Fragile.registerSerializer();

/**
 * @returns a service double with the resolver helpers
 */
function service(): GraphQLService {
  const svc: GraphQLService = Object.create(GraphQLService.prototype);
  (svc as any).log = () => {};
  (svc as any).countOperation = () => {};
  (svc as any).privateWarned = new Set();
  return svc;
}

/**
 * @param fn - the call
 * @returns the GraphQL error code and message, or undefined when it succeeds
 */
async function error(fn: () => Promise<any>): Promise<{ message: string; code: string } | undefined> {
  try {
    await fn();
  } catch (err) {
    return { message: err.message, code: err.extensions?.code };
  }
  return undefined;
}

const alice: any = { getCurrentUserId: () => "alice" };

describe("GraphQL permissions go through the core helper", () => {
  it("a static-only opt-in works on every single-object path, a model without canAct is refused", async () => {
    registerRepository(OpenDoc, new MemoryRepository(OpenDoc, ["uuid"]) as any);
    registerRepository(ClosedDoc, new MemoryRepository(ClosedDoc, ["uuid"]) as any);
    await OpenDoc.create({ uuid: "o1", name: "open" } as any);
    await ClosedDoc.create({ uuid: "c1", name: "closed" } as any);
    const svc = service();
    assert.strictEqual(((await svc.loadModelInstance("o1", OpenDoc as any, alice)) as any).name, "open");
    const created: any = await createFromInput(OpenDoc, { name: "new" }, alice);
    assert.ok(created.uuid);
    const updated: any = await updateFromInput(OpenDoc, "o1", { name: "renamed" }, alice);
    assert.strictEqual(updated.name, "renamed");
    assert.ok(await svc.registerAsyncIterator(OpenDoc as any, "o1", alice, "OpenDoc"));
    // Deny by default: refused reads look missing, a refused create is a permission error
    const refused = await error(() => svc.loadModelInstance("c1", ClosedDoc as any, alice));
    const missing = await error(() => svc.loadModelInstance("nope", ClosedDoc as any, alice));
    assert.deepStrictEqual(refused, { message: "Object not found", code: "NOT_FOUND" });
    assert.deepStrictEqual(refused, missing);
    assert.deepStrictEqual(await error(() => createFromInput(ClosedDoc, { name: "x" }, alice)), {
      message: "Permission denied",
      code: "PERMISSION_DENIED"
    });
    assert.deepStrictEqual(await error(() => updateFromInput(ClosedDoc, "c1", { name: "x" }, alice)), {
      message: "Object not found",
      code: "NOT_FOUND"
    });
    assert.strictEqual((await ClosedDoc.ref("c1").get()).name, "closed");
  });

  it("an instance canAct below a static one closes every path", async () => {
    const repo = new EventRepository(Notice, ["uuid"], new MemoryRepository(Notice, ["uuid"]));
    registerRepository(Notice, repo as any);
    const shown = await Notice.create({ uuid: "n1", title: "public" } as any);
    await Notice.create({ uuid: "n2", title: "secret" } as any);
    const svc = service();
    const refused = { message: "Object not found", code: "NOT_FOUND" };
    assert.deepStrictEqual(await error(() => svc.loadModelInstance("n2", Notice as any, alice)), refused);
    assert.deepStrictEqual(await error(() => updateFromInput(Notice, "n2", { title: "x" }, alice)), refused);
    assert.deepStrictEqual(await error(() => loadForAction(Notice, "n2", alice, "delete")), refused);
    assert.deepStrictEqual(await error(() => createFromInput(Notice, { title: "secret" }, alice)), {
      message: "Permission denied",
      code: "PERMISSION_DENIED"
    });
    assert.deepStrictEqual(await error(() => svc.registerAsyncIterator(Notice as any, "n2", alice, "Notice")), refused);
    const list = await svc.queryRelated({ getQuery: (q: string) => q } as any, Notice, "", alice);
    assert.deepStrictEqual(
      list.results.map((r: any) => r.uuid),
      ["n1"]
    );
    // A subscription stops delivering an object closed after it started
    const iterator = await svc.registerAsyncIterator(Notice as any, "n1", alice, "Notice");
    assert.strictEqual((await iterator.next()).value.Notice.title, "public");
    const pending = iterator.next();
    await new Promise(resolve => setImmediate(resolve));
    await shown.patch({ title: "secret now" } as any);
    assert.strictEqual((await pending).value.Notice, null);
    await iterator.return?.(undefined);
  });

  it("a subclass row reached through its parent is checked with both classes", async () => {
    const repo = new MemoryRepository(PubBase, ["uuid"]);
    registerRepository(PubBase, repo as any);
    registerRepository(SecretChild, repo as any);
    await PubBase.create({ uuid: "base1", title: "base" } as any);
    await Object.assign(new SecretChild(), { uuid: "child1", title: "secret" }).save();
    const svc = service();
    assert.strictEqual(((await svc.loadModelInstance("base1", PubBase as any, alice)) as any).title, "base");
    const refused = await error(() => svc.loadModelInstance("child1", PubBase as any, alice));
    assert.deepStrictEqual(refused, { message: "Object not found", code: "NOT_FOUND" });
    assert.deepStrictEqual(await error(() => updateFromInput(PubBase, "child1", { title: "x" }, alice)), refused);
    assert.deepStrictEqual(
      await error(() => svc.registerAsyncIterator(PubBase as any, "child1", alice, "PubBase")),
      refused
    );
    const list = await svc.queryRelated({ getQuery: (q: string) => q } as any, PubBase, "", alice);
    assert.deepStrictEqual(
      list.results.map((r: any) => r.uuid),
      ["base1"]
    );
  });

  it("any error thrown by canAct is a refusal, on create too", async () => {
    registerRepository(Fragile, new MemoryRepository(Fragile, ["uuid"]) as any);
    assert.deepStrictEqual(await error(() => createFromInput(Fragile, { uuid: "f1" }, alice)), {
      message: "Permission denied",
      code: "PERMISSION_DENIED"
    });
    assert.deepStrictEqual((await Fragile.query("")).results, []);
  });

  it("link and map filters cannot read server-only attributes, unreadable elements are dropped", async () => {
    registerRepository(User as any, new MemoryRepository(User as any, ["uuid"]) as any);
    registerRepository(Child, new MemoryRepository(Child, ["uuid"]) as any);
    await Child.create({ uuid: "c-mine", parent: "p1", _user: "alice", __secret: "hunter2" } as any);
    await Child.create({ uuid: "c-bob", parent: "p1", _user: "bob", __secret: "hunter2" } as any);
    const svc = service();
    svc.modelsMap = { "Test/Child": new GraphQLObjectType({ name: "Child", fields: {} }) };
    (svc as any).app = { getModel: () => Child, getModels: () => ({ "Test/Child": Child }) };
    const graph: any = {
      links: [
        { attribute: "children", model: "Test/Child", type: "LINKS_ARRAY" },
        { attribute: "favorite", model: "Test/Child", type: "LINK" }
      ],
      maps: [{ attribute: "mapped", model: "Test/Child", cascadeDelete: false }]
    };
    const fields = svc.getGraphQLFieldsFromSchema({ type: "object", properties: {} }, "Parent", graph);
    const info: any = { fieldNodes: [] };
    const source = { children: ["c-mine", "c-bob", "c-missing"], favorite: "c-bob", mapped: [{ uuid: "c-mine" }] };
    // Server-only attributes in the filter: refused before anything is evaluated
    for (const filter of [
      "__secret = 'hunter2'",
      "__secret LIKE 'hunt%'",
      "uuid = 'c-mine' AND __secret = 'x'",
      "parent = 'p1'"
    ]) {
      for (const attribute of ["children", "mapped"]) {
        const err = await error(() => fields[attribute].resolve(source, { filter }, alice, info));
        assert.strictEqual(err?.code, "BAD_USER_INPUT", `${attribute} ${filter}`);
      }
    }
    // A list keeps the readable elements and drops the unreadable or missing ones
    const children = await fields.children.resolve(source, {}, alice, info);
    assert.deepStrictEqual(
      children.map((c: any) => c.uuid),
      ["c-mine"]
    );
    const filtered = await fields.children.resolve(source, { filter: "uuid = 'c-bob'" }, alice, info);
    assert.deepStrictEqual(filtered, []);
    // A single link to an unreadable object still answers like a missing one
    assert.deepStrictEqual(await error(() => fields.favorite.resolve(source, {}, alice, info)), {
      message: "Object not found",
      code: "NOT_FOUND"
    });
  });

  it("types follow the schema, and server-only relations get no field", () => {
    const svc = service();
    svc.modelsMap = { "Test/Child": new GraphQLObjectType({ name: "Child", fields: {} }) };
    (svc as any).app = { getModels: () => ({ "Test/Child": Child }) };
    // The schema of a model has no `@serverOnly` attribute, at any depth: the compiler leaves them out
    const schema: any = {
      type: "object",
      properties: {
        name: { type: "string" },
        password: { type: "object", properties: { changedAt: { type: "number" } } }
      }
    };
    // The relations come from the graph of the model, whatever its schema
    const graph: any = {
      parent: { attribute: "owner", model: "Test/Child" },
      links: [
        { attribute: "favorite", model: "Test/Child", type: "LINK" },
        { attribute: "hidden", model: "Test/Child", type: "LINK" }
      ],
      maps: [{ attribute: "hiddenMap", model: "Test/Child", cascadeDelete: false }],
      queries: [{ attribute: "hiddenQuery", model: "Test/Child" }],
      polymorphicLinks: [{ attribute: "hiddenAny" }]
    };
    const all = svc.getGraphQLFieldsFromSchema(schema, "Thing", graph);
    assert.deepStrictEqual(Object.keys(all).sort(), [
      "favorite",
      "hidden",
      "hiddenAny",
      "hiddenMap",
      "hiddenQuery",
      "name",
      "owner",
      "password"
    ]);
    const fields = svc.getGraphQLFieldsFromSchema(schema, "Other", graph, false, [
      "owner",
      "hidden",
      "hiddenMap",
      "hiddenQuery",
      "hiddenAny"
    ]);
    assert.deepStrictEqual(Object.keys(fields).sort(), ["favorite", "name", "password"]);
    assert.deepStrictEqual(Object.keys((fields.password.type as GraphQLObjectType).getFields()), ["changedAt"]);
    // The name of a property means nothing: it is exposed, with a single `_` as GraphQL reserves a leading `__`
    const named = svc.getGraphQLFieldsFromSchema({ type: "object", properties: { __note: { type: "string" } } }, "N");
    assert.deepStrictEqual(Object.keys(named), ["_note"]);
  });

  it("binary attributes expose no challenge", () => {
    // The generated schema of the core binary information, as the compiler emits it
    const modulePath = createRequire(import.meta.url).resolve("@webda/core/webda.module.json");
    const core = JSON.parse(readFileSync(modulePath, "utf-8"));
    const binaryFile = core.schemas["Webda/BinaryFile"];
    assert.ok(binaryFile);
    const svc = service();
    const fields = svc.getGraphQLFieldsFromSchema(
      {
        type: "object",
        properties: { avatar: { $ref: "#/definitions/BinaryFile" } },
        definitions: { BinaryFile: binaryFile }
      },
      "Thing"
    );
    const avatar = Object.keys((fields.avatar.type as GraphQLObjectType).getFields());
    assert.ok(avatar.includes("hash"));
    assert.ok(!avatar.includes("challenge"), avatar.join(","));
  });

  it("a canAct throwing during a subscription update hides the object instead of failing", async () => {
    registerRepository(Fragile, new EventRepository(Fragile, ["uuid"], new MemoryRepository(Fragile, ["uuid"])) as any);
    const object = await Fragile.create({ uuid: "f-sub" } as any);
    const svc = service();
    const iterator = await svc.registerAsyncIterator(Fragile as any, "f-sub", alice, "Fragile");
    const first = await iterator.next();
    assert.strictEqual(first.value.Fragile.uuid, "f-sub");
    const pending = iterator.next();
    await new Promise(resolve => setImmediate(resolve));
    await object.patch({ boom: true } as any);
    const next = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("timeout"), 500))]);
    assert.notStrictEqual(next, "timeout", "the update was delivered");
    assert.strictEqual((next as any).value.Fragile, null);
    await iterator.return?.(undefined);
  });

  it("enforces @Operation permissions, scopes, MFA, and registered OperationAuthorizers on model CRUD", async () => {
    registerRepository(OpenDoc, new MemoryRepository(OpenDoc, ["uuid"]) as any);
    await OpenDoc.create({ uuid: "o-op", name: "open" } as any);

    const operations: Record<string, any> = {
      "OpenDoc.Get": {
        id: "OpenDoc.Get",
        input: "void",
        output: "void",
        permission: "userId = 'alice'"
      },
      "OpenDoc.Create": {
        id: "OpenDoc.Create",
        input: "void",
        output: "void",
        maxMfaAge: 300
      }
    };
    await runWithInstanceStorage({ operations } as any, async () => {
      const makeCtx = (opts: { user?: string; mfa?: string; scopes?: string[] }) => ({
        getCurrentUserId: () => opts.user ?? "alice",
        getSession: () => ({
          userId: opts.user ?? "alice",
          mfa: opts.mfa ?? "none",
          isLogged: () => true,
          mfaAge: () => 0,
          scopes: opts.scopes
        })
      });

      assert.deepStrictEqual(
        await error(() => loadForAction(OpenDoc, "o-op", makeCtx({ scopes: ["Other.Get"] }), "get")),
        {
          message: "Permission denied",
          code: "PERMISSION_DENIED"
        }
      );

      assert.deepStrictEqual(
        await error(() => loadForAction(OpenDoc, "o-op", makeCtx({ user: "bob", scopes: ["OpenDoc.Get"] }), "get")),
        {
          message: "Permission denied",
          code: "PERMISSION_DENIED"
        }
      );

      const allowed = await loadForAction(OpenDoc, "o-op", makeCtx({ user: "alice", scopes: ["OpenDoc.Get"] }), "get");
      assert.strictEqual(allowed.uuid, "o-op");

      // Unregistered operation fallback (OpenDoc.Update is not in `operations`)
      const updated = await loadForAction(OpenDoc, "o-op", makeCtx({ user: "alice" }), "update");
      assert.strictEqual(updated.uuid, "o-op");

      assert.deepStrictEqual(
        await error(() => createFromInput(OpenDoc, { name: "mfa-blocked" }, makeCtx({ mfa: "none" }))),
        {
          message: "OpenDoc.Create requires a second factor",
          code: "OPERATION_REFUSED"
        }
      );

      const created = await createFromInput(OpenDoc, { name: "mfa-ok" }, makeCtx({ mfa: "verified" }));
      assert.strictEqual(created.name, "mfa-ok");

      assert.deepStrictEqual(await error(() => loadForAction(OpenDoc, "o-op", makeCtx({ mfa: "pending" }), "get")), {
        message: "Permission denied",
        code: "PERMISSION_DENIED"
      });

      registerOperationAuthorizer(async (_ctx, opId) => (opId === "OpenDoc.Get" ? "denied" : true));
      assert.deepStrictEqual(
        await error(() => loadForAction(OpenDoc, "o-op", makeCtx({ user: "alice", scopes: ["OpenDoc.Get"] }), "get")),
        {
          message: "Permission denied",
          code: "PERMISSION_DENIED"
        }
      );
      const createdAfterAuth = await createFromInput(OpenDoc, { name: "auth-ok" }, makeCtx({ mfa: "verified" }));
      assert.strictEqual(createdAfterAuth.name, "auth-ok");
    });
  });

  it("a model CRUD operation whose feature flag is off answers NOT_FOUND", async () => {
    registerRepository(OpenDoc, new MemoryRepository(OpenDoc, ["uuid"]) as any);
    await OpenDoc.create({ uuid: "o-flag", name: "open" } as any);

    const operations: Record<string, any> = {
      "OpenDoc.Create": { id: "OpenDoc.Create", input: "void", output: "void", featureFlag: "docs-v2" }
    };
    await runWithInstanceStorage({ operations } as any, async () => {
      // Declared in code, no provider knows the flag: off by default
      assert.deepStrictEqual(await error(() => createFromInput(OpenDoc, { name: "flagged" }, alice)), {
        message: "Object not found",
        code: "NOT_FOUND"
      });
      assert.strictEqual((await OpenDoc.query("name = 'flagged'")).results.length, 0, "nothing is created");
      // Reported as the call of a disabled operation is on the other transports, but not when a subscription renews
      const disabled: string[] = [];
      const off = useCoreEvents("Webda.OperationDisabled", ({ operationId, flag }) => {
        disabled.push(`${operationId} ${flag}`);
      });
      try {
        await error(() => createFromInput(OpenDoc, { name: "flagged" }, alice));
        await error(() => enforceModelOperationPermission(OpenDoc, alice, "create", undefined, undefined, true));
      } finally {
        off();
      }
      assert.deepStrictEqual(disabled, ["OpenDoc.Create docs-v2"]);

      // Mapped from configuration on an unregistered CRUD operation: a readable object is hidden
      registerOperationFeatureFlag("OpenDoc.*", "docs-v2");
      assert.deepStrictEqual(await error(() => loadForAction(OpenDoc, "o-flag", alice, "get")), {
        message: "Object not found",
        code: "NOT_FOUND"
      });

      // A provider turning the flag on lets the CRUD through
      registerFeatureFlagProvider({ isEnabled: flag => (flag === "docs-v2" ? true : undefined) });
      assert.strictEqual((await loadForAction(OpenDoc, "o-flag", alice, "get")).uuid, "o-flag");
      assert.strictEqual((await createFromInput(OpenDoc, { name: "flag-on" }, alice)).name, "flag-on");
    });
  });
});
