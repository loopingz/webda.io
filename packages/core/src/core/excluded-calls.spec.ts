import { suite, test } from "@webda/test";
import { MemoryRepository, registerRepository } from "@webda/models";
import * as assert from "assert";
import { once } from "node:events";
import { vi } from "vitest";
import WebSocket from "ws";
import { CoreModel } from "../models/coremodel.model.js";
import { AuditEntry } from "../services/audit.model.js";
import { HttpServer } from "../services/httpserver.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { WebdaApplicationTest } from "../test/application.js";
import type { TestApplication } from "../test/objects.js";
import { useService } from "./hooks.js";
import { useInstanceStorage } from "./instancestorage.js";
import { callOperation, registerOperation } from "./operations.js";

const calls: string[] = [];

/** Everyone may do anything: only the exclusions stand between a caller and an operation */
class Item extends CoreModel {
  name?: string;

  /** @returns true */
  static canAct(): boolean {
    return true;
  }

  /** @returns the behavior of the attribute */
  get file() {
    return { attach: async () => void calls.push("attach"), detach: async () => void calls.push("detach") };
  }

  /** An action of an object */
  async publish() {
    calls.push("publish");
  }

  /** An action of an object */
  async archive() {
    calls.push("archive");
  }

  /** An action of the model */
  static async rebuild() {
    calls.push("rebuild");
  }

  /** An action of the model */
  static async refresh() {
    calls.push("refresh");
  }
}

/** A child of Item */
class Part extends Item {}

/** Other models, each without a verb */
class Draft extends Item {}
class Sheet extends Item {}

/** The operations of a service */
class Desk extends Service {
  /**
   * @param params - the configuration
   * @returns the parameters
   */
  static createConfiguration(params: any): ServiceParameters {
    return new ServiceParameters().load(params);
  }

  /** An operation */
  async open() {
    calls.push("open");
  }

  /** An operation */
  async close() {
    calls.push("close");
  }

  /**
   * A bidirectional operation
   * @yields one frame
   */
  async *talk() {
    calls.push("talk");
    yield { frame: "hello" };
  }
}

const EXCLUDED = [
  "Item.Delete",
  "Items.Query",
  "Item.Publish",
  "Item.Rebuild",
  "Item.File.Attach",
  "Part.Get",
  "Part.Create",
  "Part.Publish",
  "Draft.Update",
  "Sheet.Patch",
  "Desk.Open",
  "Desk.Whisper"
];

/** What the `operations` of a transport excludes cannot be called through it */
@suite
class ExcludedCallsTest extends WebdaApplicationTest {
  port: number;

  /** @returns the application configuration */
  getTestConfiguration(): any {
    const operations = ["*", ...EXCLUDED.map(id => `!${id}`)];
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService" },
        Desk: { type: "WebdaTest/Desk" },
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        REST: { type: "Webda/RESTOperationsTransport", operations },
        Operations: { type: "Webda/OperationsTransport", operations },
        Audit: { type: "Webda/AuditService", operations }
      }
    };
  }

  /**
   * Register the models and the service of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/Desk", Desk);
    app.addModda("Webda/HttpServer", HttpServer);
    (app as any).behaviors["WebdaDemo/File"] = {
      metadata: {
        Identifier: "WebdaDemo/File",
        ActionsAccess: true,
        Actions: { attach: { method: "PUT" }, detach: { method: "PUT" } }
      }
    };
    for (const [name, model] of Object.entries({ Item, Part, Draft, Sheet })) {
      const schema: any = { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } };
      app.addModel(`WebdaDemo/${name}`, model, {
        Identifier: `WebdaDemo/${name}`,
        Ancestors: [],
        Subclasses: [],
        Relations: {
          behaviors: [{ attribute: "file", behavior: "WebdaDemo/File" }],
          ...(name === "Part" ? { parent: { attribute: "item", model: "WebdaDemo/Item" } } : {})
        },
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: { Input: schema, Output: schema, Stored: schema },
        Actions: { publish: {}, archive: {}, rebuild: { global: true }, refresh: { global: true } },
        ActionsAccess: true,
        Import: "",
        Plural: `${name}s`,
        Reflection: {}
      } as any);
      model.registerSerializer(true, `ExcludedCalls${name}`);
    }
    const register = Desk.prototype.resolve;
    Desk.prototype.resolve = function resolveWithOperations(this: Desk) {
      Desk.prototype.resolve = register;
      register.call(this);
      const definition = { service: "Desk", input: "void", output: "void" };
      registerOperation("Desk.Open", { ...definition, method: "open" });
      registerOperation("Desk.Close", { ...definition, method: "close" });
      for (const id of ["Desk.Talk", "Desk.Whisper"]) {
        registerOperation(id, { ...definition, method: "talk", streaming: "bidi" } as any);
      }
      return this;
    };
  }

  /** Create the objects, and start the server */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    calls.length = 0;
    if (this.port) return;
    for (const model of [Item, Part, Draft, Sheet]) {
      registerRepository(model, new MemoryRepository(model, ["uuid"]));
      await model.create({ uuid: "one", item: "one" } as any);
    }
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", 0);
    this.port = server.server.address().port;
  }

  /** Stop the server */
  async afterAll(): Promise<void> {
    await (useService("HttpServer" as any) as any).stop();
    await super.afterAll();
  }

  /**
   * @param method - the HTTP method
   * @param path - the path
   * @param body - the JSON body
   * @returns the status of the response
   */
  async status(method: string, path: string, body?: any): Promise<number> {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body)
    });
    await res.arrayBuffer();
    return res.status;
  }

  @test
  theExcludedOperationsExist() {
    const operations = useInstanceStorage().operations;
    assert.deepStrictEqual(
      EXCLUDED.filter(id => !operations[id]),
      []
    );
  }

  @test
  async rest() {
    const excluded: [string, string, any?][] = [
      ["DELETE", "/items/one"],
      ["PUT", "/items", { q: "" }],
      ["PUT", "/items/one/publish"],
      ["PUT", "/items/rebuild"],
      ["PUT", "/items/one/file.attach"],
      ["GET", "/items/one/parts/one"],
      ["POST", "/items/one/parts", { uuid: "two" }],
      ["PUT", "/items/one/parts/one/publish"],
      // The other verb of the update does not serve it
      ["PUT", "/drafts/one", { name: "changed" }],
      ["PATCH", "/sheets/one", { name: "changed" }],
      ["PUT", "/desk/open"]
    ];
    for (const [method, path, body] of excluded) {
      assert.strictEqual(await this.status(method, path, body), 404, `${method} ${path}`);
    }
    assert.deepStrictEqual(calls, []);
    assert.strictEqual((await Draft.ref("one").get()).name, undefined);
    assert.strictEqual((await Sheet.ref("one").get()).name, undefined);
    const served: [string, string, any?][] = [
      ["GET", "/items/one"],
      ["PUT", "/items/one/archive"],
      ["PUT", "/items/refresh"],
      ["PUT", "/items/one/file.detach"],
      ["PUT", "/items/one/parts", { q: "" }],
      ["PATCH", "/drafts/one", { name: "patched" }],
      ["PUT", "/sheets/one", { name: "updated" }],
      ["PUT", "/desk/close"]
    ];
    for (const [method, path, body] of served) {
      const status = await this.status(method, path, body);
      assert.ok(status >= 200 && status < 300, `${method} ${path}: ${status}`);
    }
    assert.deepStrictEqual(calls, ["archive", "refresh", "detach", "close"]);
  }

  @test
  async operationIds() {
    for (const id of EXCLUDED) {
      assert.strictEqual(await this.status("POST", `/operations/${id}`, { uuid: "one" }), 404, id);
    }
    assert.deepStrictEqual(calls, []);
    const res = await fetch(`http://127.0.0.1:${this.port}/operations`);
    const { operations } = (await res.json()) as any;
    assert.deepStrictEqual(
      EXCLUDED.filter(id => operations[id]),
      []
    );
    assert.ok(operations["Item.Archive"]);
    assert.ok((await this.status("POST", "/operations/Item.Archive", { uuid: "one" })) < 300);
    assert.deepStrictEqual(calls, ["archive"]);
  }

  @test
  async audit() {
    const recorded: string[] = [];
    vi.spyOn(AuditEntry.prototype, "save").mockImplementation(async function save(this: AuditEntry) {
      recorded.push(this.operationId);
      return this;
    });
    const context = await this.newContext();
    context.setParameters({ uuid: "one" });
    for (const id of ["Item.Publish", "Item.Archive", "Item.Rebuild", "Item.Refresh", "Desk.Open", "Desk.Close"]) {
      await callOperation(context, id);
    }
    vi.restoreAllMocks();
    assert.deepStrictEqual(calls, ["publish", "archive", "rebuild", "refresh", "open", "close"]);
    assert.deepStrictEqual(recorded, ["Item.Archive", "Item.Refresh", "Desk.Close"]);
  }

  @test
  async webSocket() {
    // Nobody answers the upgrade of a path that no transport serves, the other listeners of the server could
    const excluded = new WebSocket(`ws://127.0.0.1:${this.port}/desk/whisper`);
    const opened: string[] = [];
    excluded.on("open", () => opened.push("excluded"));
    excluded.on("error", () => {});
    await once((useService("HttpServer" as any) as any).server, "upgrade");
    const served = new WebSocket(`ws://127.0.0.1:${this.port}/desk/talk`);
    const [data] = await once(served, "message");
    assert.deepStrictEqual(JSON.parse(data.toString()), { frame: "hello" });
    served.close();
    excluded.terminate();
    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(calls, ["talk"]);
  }
}
