import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MemoryRepository, registerRepository, UuidModel } from "@webda/models";
import type { Application } from "../application/application.js";
import { useApplication } from "../application/hooks.js";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import type { Core } from "../core/core.js";
import { useCore, useDynamicService } from "../core/hooks.js";
import { callOperation, listFullOperations, listOperations } from "../core/operations.js";
import { useRouter } from "../rest/hooks.js";
import { OperationIdTransport, OperationIdTransportParameters } from "../rest/operationstransport.service.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { registerSchema } from "../schemas/hooks.js";
import { DomainService, DomainServiceParameters } from "../services/domainservice.service.js";
import { WebdaApplicationTest } from "../test/index.js";
import {
  checkModelRestrictions,
  getModelRestrictions,
  isModelRestricted,
  MODEL_OPERATIONS,
  Restrict
} from "./restrict.js";

/** Everyone may do anything: only `@Restrict` stands between a client and the objects */
class Open extends UuidModel {
  name: string;
  static canAct(): boolean {
    return true;
  }
  async archive() {
    return { archived: true };
  }
  static async rebuild() {
    return { rebuilt: true };
  }
}

/** Nothing restricted */
class City extends Open {}

/** Everything restricted */
@Restrict()
class Vault extends Open {}

/** Inherits everything, declares nothing */
class SmallVault extends Vault {}

/** Tries to reopen: a list never removes what the parent restricts */
@Restrict("delete")
class LooseVault extends Vault {}

/** Some generated operations and an action */
@Restrict("create", "delete", "archive")
class Order extends Open {}

/** Adds to its parent's */
@Restrict("query")
class SubOrder extends Order {}

/** The full update only: PUT must not fall back on the patch */
@Restrict("update")
class PatchOnly extends Open {}

/** The partial update only: PATCH must not fall back on the update */
@Restrict("patch")
class PutOnly extends Open {}

/** Both: no route at all */
@Restrict("update", "patch")
class Frozen extends Open {}

/** Restricted in the module metadata only, as a dependency whose decorator the runtime does not see */
class Compiled extends Open {}

/** One action of its behavior */
@Restrict("lock.open")
class Door extends Open {
  lock = { open: () => ({ opened: true }), close: () => ({ closed: true }) };
}

const MODELS: Record<string, any> = {
  City,
  Vault,
  SmallVault,
  LooseVault,
  Order,
  SubOrder,
  PatchOnly,
  PutOnly,
  Frozen,
  Compiled,
  Door
};
for (const model of Object.values(MODELS)) {
  model.registerSerializer(true, `Restrict${model.name}`);
}

/**
 * Metadata of a model registered at runtime
 * @param name - the model name
 * @returns the metadata
 */
function metadata(name: string): any {
  return {
    Identifier: `WebdaDemo/${name}`,
    Ancestors: [],
    Subclasses: [],
    Relations: name === "Door" ? { behaviors: [{ attribute: "lock", behavior: "Test/Lock" }] } : {},
    PrimaryKey: ["uuid"],
    Events: [],
    Schemas: { Input: { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } } },
    Actions: { archive: { method: "PUT" }, rebuild: { global: true, method: "PUT" } },
    Import: "",
    Plural: name === "City" ? "Cities" : `${name}s`,
    Reflection: {},
    ...(name === "Compiled" ? { Restrict: ["create"] } : {})
  };
}

/**
 * `@Restrict` on every path reading the domain in this package: operations, REST, OpenAPI and operations by id
 */
@suite
class RestrictTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    const app = useApplication<Application>() as any;
    app.behaviors["Test/Lock"] = {
      metadata: {
        Identifier: "Test/Lock",
        Import: "",
        Actions: { open: { method: "PUT" }, close: { method: "PUT" } }
      }
    };
    for (const [name, model] of Object.entries(MODELS)) {
      app.addModel(`WebdaDemo/${name}`, model, metadata(name));
      for (const schema of ["archive.input", "archive.output"]) {
        const id = `WebdaDemo/${name}.${schema}`;
        registerSchema(id, { type: "object" });
        app.getSchemas()[id] = { type: "object" };
      }
    }
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    for (const transport of [
      new RESTOperationsTransport(
        "RestrictRest",
        new RESTOperationsTransportParameters().load({ url: "/r/", exposeOpenAPI: false })
      ),
      new OperationIdTransport("RestrictIds", new OperationIdTransportParameters().load({ url: "/ops" }))
    ]) {
      this.registerService(transport);
      transport.resolve();
      await transport.init();
    }
  }

  async beforeEach() {
    await super.beforeEach();
    for (const model of Object.values(MODELS)) {
      registerRepository(model, new MemoryRepository(model, ["uuid"]));
      await model.create({ uuid: "one", name: "first" });
    }
  }

  /**
   * Operations of a model
   * @param name - the model name
   * @param plural - its plural
   * @returns the ids without the model name
   */
  operationsOf(name: string, plural = `${name}s`): string[] {
    return Object.keys(listOperations())
      .filter(id => id.startsWith(`${name}.`) || id.startsWith(`${plural}.`))
      .map(id => id.substring(id.indexOf(".") + 1))
      .sort();
  }

  /**
   * Run a request through the router
   * @param method - HTTP method
   * @param url - URL
   * @param body - request body
   * @returns the status code, 404 when no route answers
   */
  async status(method: HttpMethodType, url: string, body?: any): Promise<number> {
    const http = new HttpContext("test.webda.io", method, url, "http", 80, {});
    if (body !== undefined) http.setBody(body);
    http.setClientIp("127.0.0.1");
    const ctx = new WebContext(http);
    ctx.newSession();
    try {
      await useRouter().execute(ctx);
    } catch (err) {
      return (err as any).getResponseCode?.() ?? 500;
    }
    return ctx.getResponseCode?.() ?? ctx.statusCode;
  }

  @test
  async operations() {
    const all = ["Archive", "Create", "Delete", "Get", "Patch", "Query", "Rebuild", "Update"];
    assert.deepStrictEqual(this.operationsOf("City", "Cities"), all);
    for (const name of ["Vault", "SmallVault", "LooseVault"]) {
      assert.deepStrictEqual(this.operationsOf(name), [], name);
    }
    const without = (...names: string[]) => all.filter(name => !names.includes(name));
    assert.deepStrictEqual(this.operationsOf("Order"), without("Archive", "Create", "Delete"));
    assert.deepStrictEqual(this.operationsOf("SubOrder"), without("Archive", "Create", "Delete", "Query"));
    assert.deepStrictEqual(this.operationsOf("PatchOnly"), without("Update"));
    assert.deepStrictEqual(this.operationsOf("PutOnly"), without("Patch"));
    assert.deepStrictEqual(this.operationsOf("Compiled"), without("Create"));
    assert.deepStrictEqual(this.operationsOf("Door"), [...all, "Lock.Close"].sort());
    // Every operation, whatever the caller may do
    assert.ok(!Object.keys(listFullOperations()).some(id => /Vaults?\./.test(id)));
    await assert.rejects(
      () => callOperation(new WebContext(new HttpContext("test.webda.io", "GET", "/")), "Vault.Get"),
      /Vault\.Get/
    );
  }

  @test
  async rest() {
    // The control: the same model without `@Restrict` answers
    assert.strictEqual(await this.status("POST", "/r/cities", { name: "new" }), 200);
    assert.strictEqual(await this.status("GET", "/r/cities/one"), 200);
    // `canAct` allows everything: nothing but `@Restrict` refuses these
    for (const plural of ["vaults", "smallVaults", "looseVaults"]) {
      for (const [method, path] of [
        ["POST", ""],
        ["PUT", ""],
        ["GET", ""],
        ["GET", "/one"],
        ["PUT", "/one"],
        ["PATCH", "/one"],
        ["DELETE", "/one"],
        ["PUT", "/one/archive"],
        ["PUT", "/rebuild"]
      ] as [HttpMethodType, string][]) {
        assert.strictEqual(
          await this.status(method, `/r/${plural}${path}`, method === "GET" ? undefined : { name: "x" }),
          404,
          `${method} ${plural}${path}`
        );
      }
    }
    // Exactly a method the URL never had
    const unknown = await this.status("DELETE", "/r/cities");
    assert.strictEqual(unknown, 404);
    assert.strictEqual(await this.status("POST", "/r/orders", { name: "new" }), unknown);
    assert.strictEqual(await this.status("DELETE", "/r/orders/one"), unknown);
    assert.strictEqual(await this.status("PUT", "/r/orders/one/archive", {}), 404);
    assert.strictEqual(await this.status("GET", "/r/orders/one"), 200);
    assert.strictEqual((await Order.query("")).results.length, 1);
    assert.strictEqual((await Order.ref("one").get()).name, "first");
  }

  @test
  async updateVerbs() {
    const attempt = async (plural: string, model: any) => {
      const results: Record<string, boolean> = {};
      for (const method of ["PUT", "PATCH"] as const) {
        await this.status(method, `/r/${plural}/one`, { name: method });
        results[method] = (await model.ref("one").get()).name === method;
      }
      return results;
    };
    assert.deepStrictEqual(await attempt("cities", City), { PUT: true, PATCH: true });
    assert.deepStrictEqual(await attempt("patchOnlys", PatchOnly), { PUT: false, PATCH: true });
    assert.deepStrictEqual(await attempt("putOnlys", PutOnly), { PUT: true, PATCH: false });
    assert.deepStrictEqual(await attempt("frozens", Frozen), { PUT: false, PATCH: false });
  }

  @test
  async operationById() {
    assert.strictEqual(await this.status("POST", "/ops/City.Get", { uuid: "one" }), 200);
    for (const id of ["Vault.Get", "Vaults.Query", "Vault.Create", "Vault.Archive", "Order.Create", "Order.Archive"]) {
      assert.strictEqual(await this.status("POST", `/ops/${id}`, { uuid: "one" }), 404, id);
    }
  }

  @test
  async openapi() {
    const doc = useRouter().exportOpenAPI(true);
    const paths = Object.keys(doc.paths);
    assert.ok(paths.some(path => path.startsWith("/r/cities")));
    assert.ok(!paths.some(path => /vaults/i.test(path)));
    assert.ok(!/\b(Small|Loose)?Vaults?\b/.test(JSON.stringify(doc)), "nothing names the restricted models");
    const byPath = (path: string) => Object.keys(doc.paths[path] ?? {}).filter(verb => /^(put|patch|post)$/.test(verb));
    assert.deepStrictEqual(byPath("/r/patchOnlys/{uuid}"), ["patch"]);
    assert.deepStrictEqual(byPath("/r/putOnlys/{uuid}"), ["put"]);
    assert.deepStrictEqual(byPath("/r/orders"), ["put"], "the query only");
    const schemas = Object.keys(doc.components.schemas);
    assert.ok(schemas.some(id => id.includes("City") && id.includes("archive.input")));
    assert.ok(!schemas.some(id => id.includes("Order") && id.includes("archive")));
  }

  @test
  async explicitListing() {
    const service = new DomainService(
      "RestrictDomain",
      new DomainServiceParameters().load({ models: ["WebdaDemo/Vault", "WebdaDemo/City"] })
    );
    const logs: any[][] = [];
    service.log = (...args: any[]) => void logs.push(args);
    assert.strictEqual(service.isExposable(Vault, "WebdaDemo/Vault"), false);
    assert.strictEqual(service.isExposable(City, "WebdaDemo/City"), true);
    assert.ok(logs.some(([level, message]) => level === "WARN" && message.includes("WebdaDemo/Vault")));
  }

  @test
  async declarations() {
    assert.strictEqual(getModelRestrictions(SmallVault), true);
    assert.strictEqual(getModelRestrictions(LooseVault), true);
    assert.deepStrictEqual([...(getModelRestrictions(SubOrder) as Set<string>)].sort(), [
      "archive",
      "create",
      "delete",
      "query"
    ]);
    assert.ok(!isModelRestricted(City));
    assert.ok(!isModelRestricted(Frozen));
    assert.ok(isModelRestricted(Frozen, "patch"));
    // Listing every operation is restricting the model
    class Listed extends UuidModel {}
    Restrict(...MODEL_OPERATIONS)(Listed as any, { kind: "class", name: "Listed", metadata: {} } as any);
    (Listed as any).Metadata = { ...metadata("Listed"), Actions: {}, Restrict: [...MODEL_OPERATIONS] };
    assert.ok(isModelRestricted(Listed));
    (Listed as any).Metadata = { ...metadata("Listed"), Restrict: [...MODEL_OPERATIONS] };
    assert.ok(!isModelRestricted(Listed), "its actions are left");
    // A value the compiler never writes hides rather than exposes
    (Listed as any).Metadata = { ...metadata("Listed"), Restrict: "create" };
    assert.ok(isModelRestricted(Listed));
  }

  @test
  async unknownName() {
    @Restrict("creat" as any)
    class Typo extends UuidModel {}
    (Typo as any).Metadata = metadata("Typo");
    assert.throws(
      () => checkModelRestrictions([Typo]),
      /WebdaDemo\/Typo: unknown operation "creat", use one of create,/
    );
    // Known on the parent, unknown nowhere: the action of a parent may be static
    @Restrict("rebuild")
    class Parent extends Open {}
    (Parent as any).Metadata = metadata("Parent");
    class Child extends Parent {}
    (Child as any).Metadata = { ...metadata("Child"), Actions: {} };
    checkModelRestrictions([Child]);

    const models = useApplication<Application>().getModels();
    models["WebdaDemo/Typo"] = Typo as any;
    try {
      const service = useDynamicService<DomainService>("DomainService" as any) as DomainService;
      assert.throws(() => service.initOperations(), /unknown operation "creat"/);
    } finally {
      delete models["WebdaDemo/Typo"];
    }
  }
}

/** Application holding a `@Restrict` with an unknown name */
@suite
class RestrictStartTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll(false);
  }

  @test
  async refusesToStart() {
    @Restrict("drop")
    class Unknown extends UuidModel {}
    useApplication<Application>().addModel("WebdaTest/Unknown", Unknown, metadata("Unknown"));
    await assert.rejects(async () => useCore<Core>()!.init(), /unknown operation "drop"/);
  }
}
