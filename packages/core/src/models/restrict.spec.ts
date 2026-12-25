import { suite, test } from "@webda/test";
import * as assert from "assert";
import { generateWebdaModule, openSession } from "@webda/content-mapper";
import { MemoryRepository, registerRepository, UuidModel } from "@webda/models";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { join } from "node:path";
import * as town from "../../test/restrict/src/town.model.js";
import type { Application } from "../application/application.js";
import { useApplication } from "../application/hooks.js";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import { runWithContext } from "../contexts/execution.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import type { Core } from "../core/core.js";
import { useCore, useDynamicService } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { callOperation, listFullOperations, listOperations } from "../core/operations.js";
import { useRouter } from "../rest/hooks.js";
import { OperationIdTransport, OperationIdTransportParameters } from "../rest/operationstransport.service.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { registerSchema } from "../schemas/hooks.js";
import { DomainService, DomainServiceParameters } from "../services/domainservice.service.js";
import { WebdaApplicationTest } from "../test/index.js";
import { countModelWithPermissions, hasRestrictedSubclass } from "./permissions.js";
import {
  checkModelRestrictions,
  getModelRestrictions,
  isModelRestricted,
  MODEL_OPERATIONS,
  Restrict,
  warnUnbuiltReplacements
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

/** Restricted parent, by relation, of the two models below */
@Restrict()
class Safe extends Open {
  static canAct(_context?: any, _action?: string, safe?: Safe): boolean {
    return safe?.name !== "closed";
  }
}

/** Exposed by its own declaration */
class Tray extends Open {
  safe: string;
}

/** Out of the domain by its own declaration too */
@Restrict()
class ShutTray extends Tray {}

/** Exposed parent of the classes below, its rows and theirs in one store */
class Place extends Open {
  // Not a field: it is not stored
  get lock() {
    return { open: () => ({ opened: true }), close: () => ({ closed: true }) };
  }
  static getPermissionQuery() {
    return { query: "name != 'none'", partial: false };
  }
}

/** Nothing of it is served */
@Restrict()
class HiddenPlace extends Place {}

/** Read only */
@Restrict("update", "delete", "archive", "lock.open")
class FixedPlace extends Place {}

/** The other write */
@Restrict("patch")
class PutPlace extends Place {}

/** By key only */
@Restrict("query")
class UnlistedPlace extends Place {}

/** By query only */
@Restrict("get")
class ListedPlace extends Place {}

/** Restricts nothing */
class PlainPlace extends Place {}

/** Served again, through its exposed grandparent too: its parent restricts everything */
@Restrict.replace("delete")
class ShownPlace extends HiddenPlace {}

/** Read only */
@Restrict("create", "update", "patch", "delete")
class Depot extends Open {}

/** Looser than its parent, explicitly */
@Restrict.replace("delete")
class OpenDepot extends Depot {}

/** Declares nothing: as its replaced parent */
class PlainDepot extends OpenDepot {}

/** Adds to the replaced set */
@Restrict("query")
class SubDepot extends OpenDepot {}

/** Replaces again */
@Restrict.replace("get", "archive")
class LastDepot extends SubDepot {}

/** Out of a parent that restricts everything */
@Restrict.replace("delete")
class Kiosk extends Vault {}

/** Child of any place */
class Box extends Open {
  place: string;
}

const PLACES: Record<string, any> = {
  HiddenPlace,
  FixedPlace,
  PutPlace,
  UnlistedPlace,
  ListedPlace,
  PlainPlace,
  ShownPlace
};

const MODELS: Record<string, any> = {
  Place,
  ...PLACES,
  Safe,
  Tray,
  ShutTray,
  Box,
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
  Door,
  Depot,
  OpenDepot,
  PlainDepot,
  SubDepot,
  LastDepot,
  Kiosk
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
    Subclasses: name === "Place" ? Object.values(PLACES) : [],
    Relations: {
      ...(/^Door$|Place$/.test(name) ? { behaviors: [{ attribute: "lock", behavior: "Test/Lock" }] } : {}),
      ...(name.endsWith("Tray") ? { parent: { attribute: "safe", model: "WebdaDemo/Safe" } } : {}),
      ...(name === "Box" ? { parent: { attribute: "place", model: "WebdaDemo/Place" } } : {})
    },
    PrimaryKey: ["uuid"],
    Events: [],
    Schemas: { Input: { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } } },
    Actions: { archive: { method: "PUT" }, rebuild: { global: true, method: "PUT" } },
    ActionsAccess: true,
    Import: "",
    Plural: name === "City" ? "Cities" : name === "Box" ? "Boxes" : `${name}s`,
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
        ActionsAccess: true,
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
    const places = new Map<string, string>();
    for (const [name, model] of Object.entries({ Place, ...PLACES })) {
      registerRepository(model, new MemoryRepository(model, ["uuid"], undefined, places));
      await model.create({ uuid: name, name });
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
    return (await this.request(method, url, body)).status;
  }

  /**
   * Run a request through the router
   * @param method - HTTP method
   * @param url - URL
   * @param body - request body
   * @returns the status code, 404 when no route answers, with the body or the error message
   */
  async request(method: HttpMethodType, url: string, body?: any): Promise<{ status: number; answer: any }> {
    const http = new HttpContext("test.webda.io", method, url, "http", 80, {});
    if (body !== undefined) http.setBody(body);
    http.setClientIp("127.0.0.1");
    const ctx = new WebContext(http);
    ctx.newSession();
    try {
      await useRouter().execute(ctx);
    } catch (err) {
      return { status: (err as any).getResponseCode?.() ?? 500, answer: (err as Error).message };
    }
    return { status: ctx.getResponseCode?.() ?? ctx.statusCode, answer: ctx.getResponseBody() };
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
  async replacedRestrictions() {
    const all = this.operationsOf("City", "Cities");
    const without = (...names: string[]) => all.filter(name => !names.includes(name));
    assert.deepStrictEqual(this.operationsOf("Depot"), without("Create", "Update", "Patch", "Delete"));
    assert.deepStrictEqual(this.operationsOf("OpenDepot"), without("Delete"));
    assert.deepStrictEqual(this.operationsOf("PlainDepot"), without("Delete"));
    assert.deepStrictEqual(this.operationsOf("SubDepot"), without("Delete", "Query"));
    assert.deepStrictEqual(this.operationsOf("LastDepot"), without("Get", "Archive"));
    assert.deepStrictEqual(this.operationsOf("Kiosk"), without("Delete"));

    const writes: [HttpMethodType, string][] = [
      ["POST", ""],
      ["PUT", "/one"],
      ["PATCH", "/one"]
    ];
    for (const [method, path] of writes) {
      const body = { name: "changed" };
      // The replacement opens nothing on the parent
      assert.strictEqual(await this.status(method, `/r/depots${path}`, body), 404, `${method} depots`);
      for (const plural of ["openDepots", "plainDepots", "subDepots", "kiosks"]) {
        const status = await this.status(method, `/r/${plural}${path}`, body);
        assert.ok(status < 300, `${method} ${plural}: ${status}`);
      }
    }
    for (const plural of ["depots", "openDepots", "plainDepots", "subDepots", "kiosks"]) {
      assert.strictEqual(await this.status("GET", `/r/${plural}/one`), 200, plural);
      assert.strictEqual(await this.status("DELETE", `/r/${plural}/one`), 404, plural);
      const query = await this.status("PUT", `/r/${plural}`, { q: "" });
      assert.strictEqual(query, plural === "subDepots" ? 404 : 200, plural);
    }
    const { paths } = useRouter().exportOpenAPI(true);
    const verbs = (path: string) => Object.keys(paths[path]).filter(key => key !== "parameters");
    assert.deepStrictEqual(verbs("/r/depots/{uuid}"), ["get"]);
    assert.deepStrictEqual(verbs("/r/openDepots/{uuid}").sort(), ["get", "patch", "put"]);
  }

  @test
  async objectsOfAReplacingSubclass() {
    // The parent serves what both leave open: its own restrictions, then those of the class of the object
    const rows = new Map<string, string>();
    for (const model of [Depot, OpenDepot, LastDepot]) {
      registerRepository(model, new MemoryRepository(model, ["uuid"], undefined, rows));
      await model.create({ uuid: model.name, name: "first" } as any);
    }
    assert.strictEqual(await this.status("GET", "/r/depots/OpenDepot"), 200);
    assert.strictEqual(await this.status("PATCH", "/r/depots/OpenDepot", { name: "x" }), 404);
    assert.strictEqual(await this.status("PATCH", "/r/openDepots/OpenDepot", { name: "x" }), 200);
    assert.deepStrictEqual(
      await this.request("GET", "/r/depots/LastDepot"),
      await this.request("GET", "/r/depots/missing")
    );
  }

  @test
  async objectsOfARestrictedSubclass() {
    const requests: Record<string, [HttpMethodType, string, any?]> = {
      get: ["GET", ""],
      update: ["PUT", "", { name: "changed" }],
      patch: ["PATCH", "", { name: "changed" }],
      archive: ["PUT", "/archive", {}],
      "lock.open": ["PUT", "/lock.open", {}],
      "lock.close": ["PUT", "/lock.close", {}],
      delete: ["DELETE", ""]
    };
    const restricted: Record<string, string[]> = {
      Place: [],
      PlainPlace: [],
      HiddenPlace: Object.keys(requests),
      FixedPlace: ["update", "archive", "lock.open", "delete"],
      PutPlace: ["patch"],
      UnlistedPlace: [],
      ListedPlace: ["get"],
      ShownPlace: ["delete"]
    };
    for (const [name, operations] of Object.entries(restricted)) {
      for (const [operation, [method, path, body]] of Object.entries(requests)) {
        const answer = await this.request(method, `/r/places/${name}${path}`, body);
        if (operations.includes(operation)) {
          const missing = await this.request(method, `/r/places/missing${path}`, body);
          assert.strictEqual(missing.status, 404, operation);
          assert.deepStrictEqual(answer, missing, `${operation} on ${name} answers like a missing key`);
        } else {
          assert.ok(answer.status < 300, `${operation} on ${name}: ${JSON.stringify(answer)}`);
        }
      }
    }
    // Nothing was written, and the code of the application still reaches them
    assert.strictEqual((await Place.ref("HiddenPlace").get()).name, "HiddenPlace");
    assert.strictEqual((await Place.ref("FixedPlace").get()).name, "changed", "by the patch it leaves open");
  }

  @test
  async queriesDropARestrictedSubclass() {
    const query = async (q: string, extra: any = {}) => {
      const { status, answer } = await this.request("PUT", "/r/places", { q, ...extra });
      assert.strictEqual(status, 200);
      return typeof answer === "string" ? JSON.parse(answer) : answer;
    };
    const all = ["FixedPlace", "ListedPlace", "Place", "PlainPlace", "PutPlace", "ShownPlace"];
    const ids = (page: any) => page.results.map((row: any) => row.uuid);
    assert.deepStrictEqual(ids(await query("")).sort(), all);
    // The missing rows are refilled: the size of the pages tells nothing
    const seen: string[] = [];
    let token: string | undefined;
    do {
      const page = await query(`LIMIT 2${token ? ` OFFSET "${token}"` : ""}`);
      if (page.continuationToken) assert.strictEqual(page.results.length, 2);
      seen.push(...ids(page));
      token = page.continuationToken;
    } while (token);
    assert.deepStrictEqual(seen.sort(), all);
    // A total would count the rows that were dropped
    const context: any = { getCurrentUserId: () => "someone" };
    assert.strictEqual(await countModelWithPermissions(Place, "", context), undefined);
    assert.strictEqual((await countModelWithPermissions(PlainPlace, "", context))?.value, 1);
    assert.strictEqual(hasRestrictedSubclass(Place, "query"), true);
    // A parent whose metadata names no subclass: known from the models of the application
    assert.strictEqual(hasRestrictedSubclass(Open, "query"), true);
    assert.strictEqual(hasRestrictedSubclass(City, "query"), false);
  }

  @test
  async childOfARestrictedParent() {
    await Safe.create({ uuid: "closed", name: "closed" } as any);
    // The child keeps its routes, under a path naming the parent
    const paths = Object.keys(useRouter().exportOpenAPI(true).paths).filter(path => /safe|tray/i.test(path));
    assert.ok(paths.includes("/r/safes/{pid.0}/trays"), paths.join(", "));
    assert.ok(!paths.some(path => /shutTray/i.test(path)));
    assert.strictEqual(await this.status("GET", "/r/safes/one"), 404);
    // Creating a child tells which parents exist, among those `canAct` lets the caller read
    assert.strictEqual(await this.status("POST", "/r/safes/one/trays", { uuid: "t1", name: "t1" }), 200);
    const missing = await this.request("POST", "/r/safes/missing/trays", { uuid: "t2", name: "t2" });
    assert.strictEqual(missing.status, 404);
    assert.deepStrictEqual(await this.request("POST", "/r/safes/closed/trays", { uuid: "t2", name: "t2" }), missing);
    assert.deepStrictEqual(
      (await Tray.query("")).results.map(tray => tray.name).sort(),
      ["first", "t1"],
      "only the child of the readable parent"
    );
    // The remedy: restrict the child
    assert.strictEqual(await this.status("POST", "/r/safes/one/shutTrays", { uuid: "t3", name: "t3" }), 404);
  }

  @test
  async parentOfARestrictedSubclass() {
    // `HiddenPlace` hides everything and `ListedPlace` its `get`: neither can be told from a missing parent
    const missing = await this.request("POST", "/r/places/missing/boxes", { name: "b1" });
    assert.strictEqual(missing.status, 404);
    for (const parent of ["HiddenPlace", "ListedPlace"]) {
      assert.deepStrictEqual(await this.request("POST", `/r/places/${parent}/boxes`, { name: "b1" }), missing);
    }
    assert.strictEqual(await this.status("POST", "/r/places/PlainPlace/boxes", { name: "b1" }), 200);
    // Moving a child to another parent
    await Box.create({ uuid: "b1", name: "b1", place: "PlainPlace" } as any);
    for (const operation of ["Box.Patch", "Box.Update"]) {
      const move = (place: string) => this.request("POST", `/ops/${operation}`, { uuid: "b1", name: "b1", place });
      const unknown = await move("missing");
      assert.strictEqual(unknown.status, 404, operation);
      for (const parent of ["HiddenPlace", "ListedPlace"]) {
        assert.deepStrictEqual(await move(parent), unknown, `${operation} to ${parent}`);
      }
      const { status, answer } = await move("FixedPlace");
      assert.ok(status < 300, `${operation}: ${status} ${answer}`);
      assert.strictEqual((await Box.ref("b1").get()).place, "FixedPlace");
      await Box.ref("b1").patch({ place: "PlainPlace" } as any);
    }
  }

  @test
  async operationOfAModelInstance() {
    const { operations } = useInstanceStorage();
    operations["Relic.Archive"] = {
      id: "Relic.Archive",
      model: "WebdaDemo/Place",
      method: "archive",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;
    const archive = (uuid: string) =>
      runWithContext(new OperationContext(), async () => {
        const context = new OperationContext();
        await context.init();
        context.setParameters({ uuid });
        context.newSession();
        await callOperation(context, "Relic.Archive");
        return context.getOutput();
      }).then(
        output => output,
        (err: any) => `${err.getResponseCode?.()} ${err.message}`
      );
    assert.match(`${await archive("PlainPlace")}`, /archived/);
    const missing = await archive("missing");
    assert.match(`${missing}`, /^404 /);
    // Restricted entirely, or by the name of the method
    for (const name of ["HiddenPlace", "FixedPlace"]) {
      assert.strictEqual(await archive(name), missing, name);
    }
    delete operations["Relic.Archive"];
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
    assert.strictEqual(await this.status("POST", "/ops/Place.Get", { uuid: "PlainPlace" }), 200);
    assert.strictEqual(await this.status("POST", "/ops/Place.Get", { uuid: "HiddenPlace" }), 404);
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
  async invalidReplacement() {
    const refuses = (clazz: any, message: RegExp) => {
      clazz.Metadata = metadata("Wrong");
      assert.throws(() => checkModelRestrictions([clazz]), message);
      // Even unchecked, what it inherits stays
      assert.ok(isModelRestricted(clazz, "create"), `${message}`);
    };
    @Restrict("create")
    class Base extends Open {}
    (Base as any).Metadata = metadata("Base");

    @((Restrict.replace as any)())
    class Empty extends Base {}
    refuses(Empty, /@Restrict\.replace of WebdaDemo\/Wrong: name what stays restricted/);
    @(Restrict.replace as any)
    class Bare extends Base {}
    refuses(Bare, /name what stays restricted/);
    @Restrict("get")
    @Restrict.replace("delete")
    class Before extends Base {}
    refuses(Before, /it must be the only @Restrict of the class/);
    @Restrict.replace("delete")
    @Restrict("get")
    class After extends Base {}
    refuses(After, /it must be the only @Restrict of the class/);
    @Restrict.replace("delete")
    @Restrict.replace("get")
    class Twice extends Base {}
    refuses(Twice, /it must be the only @Restrict of the class/);

    @Restrict.replace("delete", "drop")
    class Unknown extends Base {}
    (Unknown as any).Metadata = metadata("Unknown");
    assert.throws(() => checkModelRestrictions([Unknown]), /WebdaDemo\/Unknown: unknown operation "drop"/);
  }

  @test
  async replacementAndModuleMetadata() {
    @Restrict("create")
    class Base extends Open {}
    @Restrict.replace("delete")
    class Child extends Base {}
    const restrictions = (built: any) => {
      (Child as any).Metadata = { ...metadata("Child"), ...built };
      const restricted = getModelRestrictions(Child);
      return restricted === true || [...restricted].sort();
    };
    assert.deepStrictEqual(restrictions({}), ["delete"]);
    assert.deepStrictEqual(restrictions({ Restrict: ["delete"], RestrictReplace: true }), ["delete"]);
    // Built before the replacement, or a value the compiler never writes: what is inherited stays
    for (const built of [
      { Restrict: ["create", "query"] },
      { Restrict: ["query"], RestrictReplace: "true" },
      { Restrict: ["query"], RestrictReplace: 1 }
    ]) {
      assert.deepStrictEqual(restrictions(built), ["create", "delete", "query"], JSON.stringify(built));
    }
    assert.strictEqual(restrictions({ Restrict: true, RestrictReplace: true }), true);
    assert.strictEqual(restrictions({ Restrict: "delete", RestrictReplace: true }), true);
    // The module alone never discards anything
    class Plain extends Base {}
    (Plain as any).Metadata = { ...metadata("Plain"), Restrict: ["delete"], RestrictReplace: true };
    assert.deepStrictEqual([...(getModelRestrictions(Plain) as Set<string>)].sort(), ["create", "delete"]);
  }

  @test
  async moduleOlderThanTheDecorators() {
    const logger = new MemoryLogger(useWorkerOutput());
    const warnings = (clazz: any) => {
      const before = logger.getLogs().length;
      warnUnbuiltReplacements([clazz, clazz]);
      return logger
        .getLogs()
        .slice(before)
        .map(({ log }) => log!.args.join(" "));
    };
    try {
      @Restrict("create")
      class Base extends Open {}
      @Restrict.replace("delete")
      class Added extends Base {}
      (Added as any).Metadata = { ...metadata("Added"), Restrict: ["create"] };
      const [added, ...others] = warnings(Added);
      assert.match(added, /^WebdaDemo\/Added keeps .* webdac build.*literal form @Restrict\.replace\("/);
      assert.deepStrictEqual(others, [], "once");
      (Added as any).Metadata = { ...metadata("Added"), Restrict: ["delete"], RestrictReplace: true };
      class Child extends Added {}
      (Child as any).Metadata = { ...metadata("Child"), Restrict: ["delete"], RestrictReplace: true };
      assert.deepStrictEqual(warnings(Child), []);

      // The module still says "replaced", the class adds to what it inherits
      @Restrict("delete")
      class Removed extends Base {}
      (Removed as any).Metadata = { ...metadata("Removed"), Restrict: ["delete"], RestrictReplace: true };
      assert.deepStrictEqual([...(getModelRestrictions(Removed) as Set<string>)].sort(), ["create", "delete"]);
      const [removed] = warnings(Removed);
      assert.match(removed, /^The module of WebdaDemo\/Removed has a replacement its class no longer has/);
      // The checks shared with the services do not repeat them
      const before = logger.getLogs().length;
      checkModelRestrictions([Removed]);
      assert.strictEqual(logger.getLogs().length, before);
    } finally {
      logger.close();
    }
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
    // A behavior no module declares has no action
    class Gate extends Open {}
    const Relations = { behaviors: [{ attribute: "lock", behavior: "Test/Nowhere" }] };
    (Gate as any).Metadata = { ...metadata("Gate"), Relations, Restrict: ["lock.open"] };
    assert.throws(() => checkModelRestrictions([Gate]), /WebdaDemo\/Gate: unknown operation "lock.open"/);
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

/** Models with the metadata the build writes for them: what a subclass inherits is copied into its own */
@suite
class RestrictGeneratedTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: { DomainService: { type: "Webda/DomainService" } }
    };
  }

  /** @returns the metadata of the models of the fixture, by name */
  generate(): Record<string, any> {
    const appPath = join(import.meta.dirname, "../../test/restrict");
    const session = openSession(join(appPath, "tsconfig.json"), appPath);
    try {
      const { module, errors } = generateWebdaModule(session.ctx, {
        appPath,
        rootDir: join(appPath, "src"),
        outDir: join(appPath, "lib"),
        // The one of the test application: another one is not exposed
        namespace: "WebdaDemo"
      });
      assert.deepStrictEqual(errors, []);
      return module.models;
    } finally {
      session.dispose();
    }
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    for (const [id, metadata] of Object.entries(this.generate())) {
      app.addModel(id, town[id.split("/")[1]], metadata);
    }
  }

  @test
  async startsWithRestrictedStaticActions() {
    const metadata = (model: any) => model.Metadata;
    assert.deepStrictEqual(metadata(town.Substation).Restrict, ["rebuild"]);
    assert.deepStrictEqual(metadata(town.SmallYard).Restrict, ["rebuild"]);
    assert.ok(!Object.hasOwn(town.Middle, "Metadata"));
    const operationsOf = (name: string) =>
      Object.keys(listOperations())
        .filter(id => id.startsWith(`${name}.`) || id.startsWith(`${metadata(town[name]).Plural}.`))
        .map(id => id.split(".")[1])
        .sort();
    const generated = ["Create", "Delete", "Get", "Patch", "Query", "Update"];
    assert.deepStrictEqual(operationsOf("Station"), ["Archive", ...generated]);
    // A static action is an operation of the class that declares it only: nothing to remove, the name is accepted
    assert.ok(!("rebuild" in metadata(town.Substation).Actions));
    assert.deepStrictEqual(operationsOf("Substation"), ["Archive", ...generated]);
    assert.deepStrictEqual(operationsOf("ClosedStation"), generated);
    assert.deepStrictEqual(operationsOf("Yard"), generated);
    assert.deepStrictEqual(operationsOf("SmallYard"), generated);
    // The replacement of a class that is not registered
    assert.deepStrictEqual(operationsOf("Depot"), ["Get", "Query"]);
    assert.deepStrictEqual(
      operationsOf("OpenDepot"),
      generated.filter(name => name !== "Delete")
    );
  }

  @test
  async stillRefusesUnknownNames() {
    class Child extends town.Substation {}
    (Child as any).Metadata = { ...(town.Substation as any).Metadata, Identifier: "Town/Child", Restrict: ["rebuilt"] };
    assert.throws(() => checkModelRestrictions([Child]), /@Restrict of Town\/Child: unknown operation "rebuilt"/);
    // Named by its own class when it is not registered
    @Restrict("rebuilt")
    class Between extends town.Substation {}
    class Below extends Between {}
    (Below as any).Metadata = { ...(town.Substation as any).Metadata, Identifier: "Town/Below" };
    assert.throws(() => checkModelRestrictions([Below]), /@Restrict of Between: unknown operation "rebuilt"/);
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
