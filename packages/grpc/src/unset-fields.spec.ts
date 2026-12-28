import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  CoreModel,
  MemoryRepository,
  registerOperation,
  registerRepository,
  registerSchema,
  Service,
  useApplication,
  useService
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { GrpcService } from "./grpcservice.service.js";

const directory = mkdtempSync(join(tmpdir(), "grpc-unset-"));
const protoFile = join(directory, "app.proto");

/** An object with a field of each kind, open to everyone */
class Sheet extends CoreModel {
  /** @returns always true */
  static canAct(): boolean {
    return true;
  }

  /** @returns the attributes a client cannot write */
  static getProtectedAttributes(): string[] {
    return ["guarded"];
  }
}
Sheet.registerSerializer();

const note = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string" },
    body: { type: "string", minLength: 2 },
    stars: { type: "number" },
    pinned: { type: "boolean" },
    marks: { type: "array", items: { type: "string" } },
    links: { type: "array", items: { type: "string" } },
    extra: { type: "object" }
  },
  required: ["title", "marks"]
};

const sheet: any = {
  type: "object",
  additionalProperties: false,
  properties: {
    uuid: { type: "string", format: "uuid" },
    name: { type: "string", minLength: 1 },
    text: { type: "string" },
    amount: { type: "number" },
    rank: { type: "integer" },
    size: { type: "integer", format: "int64" },
    done: { type: "boolean" },
    status: { type: "string", enum: ["draft", "live"] },
    due: { type: "string", format: "date-time" },
    note,
    notes: { type: "array", items: { $ref: "#/definitions/Remark" } },
    tags: { type: "array", items: { type: "string" } },
    labels: { type: "object", additionalProperties: {} },
    few: { type: "array", items: { type: "string" }, minItems: 1 },
    guarded: { type: "array", items: { type: "string" } },
    locked: { type: "array", items: { type: "string" }, readOnly: true }
  },
  definitions: { Remark: note },
  required: ["uuid", "name", "text", "amount", "done", "status", "due", "note", "tags", "labels"]
};

/** What the service operation received */
const received: any[] = [];

/** An operation that is not one of a model */
class SheetTools extends Service {
  /**
   * @param title - required
   * @param marks - required
   * @param stars - optional
   */
  async keep(title: string, marks: string[], stars?: number): Promise<void> {
    received.push([title, marks, stars]);
  }

  /** @param notes - the stream of notes */
  async keepAll(notes: AsyncIterable<any>): Promise<void> {
    for await (const item of notes) received.push(item);
  }
}

/** Convert a JSON value to the message of a `google.protobuf.Value`, as a client does
 * @param value - the value
 * @returns the message
 */
function toValue(value: any): any {
  if (value === null) return { nullValue: 0 };
  if (Array.isArray(value)) return { listValue: { values: value.map(toValue) } };
  if (typeof value === "object") return { structValue: toStruct(value) };
  return { [`${typeof value === "boolean" ? "bool" : typeof value}Value`]: value };
}

/**
 * Convert an object to the message of a `google.protobuf.Struct`, as a client does
 * @param value - the object
 * @returns the message
 */
function toStruct(value: Record<string, any>): any {
  return { fields: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toValue(item)])) };
}

/** The same calls with a gRPC client and over REST */
@suite
class GrpcUnsetFieldsTest extends WebdaApplicationTest {
  static port: number;
  static clients: grpc.Client[] = [];

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService" },
        Tools: { type: "Webda/SheetTools" },
        Rest: { type: "Webda/RESTOperationsTransport" },
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile }
      }
    };
  }

  /**
   * Register the services and the model
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/SheetTools", SheetTools);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
    const metadata: any = {
      Identifier: "WebdaDemo/Sheet",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: {
        Input: sheet,
        Output: { ...sheet, properties: { ...sheet.properties, createdAt: { type: "string" } } }
      },
      Actions: {},
      ActionsAccess: true,
      Import: "",
      Plural: "Sheets",
      Reflection: {}
    };
    app.addModel("WebdaDemo/Sheet", Sheet, metadata);
    // The schema of a model is looked up there, as `webda.module.json` fills it
    (app as any).baseConfiguration.cachedModules.models["WebdaDemo/Sheet"] = metadata;
  }

  /** Start the server */
  async beforeAll(): Promise<void> {
    await super.beforeAll();
    registerRepository(Sheet, new MemoryRepository(Sheet, ["uuid"]));
    for (const [id, schema] of Object.entries({
      "Tools.Keep.input": {
        ...note,
        properties: { title: note.properties.title, marks: note.properties.marks, stars: note.properties.stars }
      },
      "Tools.KeepAll.input": { ...note, "x-webda-stream": true }
    })) {
      useApplication().getSchemas()[id] = schema as any;
      registerSchema(id, schema as any);
    }
    registerOperation("Tools.Keep", { service: "Tools", method: "keep", input: "Tools.Keep.input" } as any);
    registerOperation("Tools.KeepAll", { service: "Tools", method: "keepAll", input: "Tools.KeepAll.input" } as any);
    const service = useService("Grpc" as any) as unknown as GrpcService;
    await service.build();
    service.loadDefinitions();
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    GrpcUnsetFieldsTest.port = http.server.address().port;
  }

  /** Close the clients and the server */
  async afterAll(): Promise<void> {
    GrpcUnsetFieldsTest.clients.forEach(client => client.close());
    await (useService("HttpServer" as any) as any).stop();
    await super.afterAll();
  }

  /**
   * Connect a client
   * @param service - the service of the proto file
   * @param file - the proto file it is generated from
   * @returns the client, with methods that return promises
   */
  client(service: string = "SheetService", file: string = protoFile): Record<string, (message: any) => Promise<any>> {
    const definition = protoLoader.loadSync(file, { keepCase: true, longs: Number, defaults: false });
    const pkg: any = grpc.loadPackageDefinition(definition).webda;
    const client = new pkg[service](`127.0.0.1:${GrpcUnsetFieldsTest.port}`, grpc.credentials.createInsecure());
    GrpcUnsetFieldsTest.clients.push(client);
    return new Proxy({} as any, {
      get: (_, method: string) => (message: any) =>
        new Promise((resolve, reject) => {
          const done = (err: Error | null, res: any) => (err ? reject(err) : resolve(res));
          if (!Array.isArray(message)) return client[method](message, done);
          const call = client[method](done);
          message.forEach(item => call.write(item));
          call.end();
        })
    });
  }

  /**
   * Call REST
   * @param method - the HTTP method
   * @param path - the path under `/sheets`
   * @param body - the body
   * @returns the status and the body
   */
  async rest(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const session = connect(`http://127.0.0.1:${GrpcUnsetFieldsTest.port}`);
    try {
      return await new Promise((resolve, reject) => {
        const request = session.request({
          ":method": method,
          ":path": `/sheets${path}`,
          "content-type": "application/json"
        });
        let status = 0;
        let text = "";
        request.on("response", headers => (status = headers[":status"]!));
        request.on("data", chunk => (text += chunk));
        request.on("error", reject);
        request.on("end", () => resolve({ status, body: text.startsWith("{") ? JSON.parse(text) : text }));
        request.end(body === undefined ? undefined : JSON.stringify(body));
      });
    } finally {
      session.close();
    }
  }

  /**
   * @param uuid - the key
   * @returns what is stored, without the key and the dates
   */
  async stored(uuid: string): Promise<any> {
    const { body } = await this.rest("GET", `/${uuid}`);
    const { uuid: _uuid, createdAt: _created, updatedAt: _updated, ...content } = body;
    return content;
  }

  /** @returns a value for each field */
  full(): any {
    return {
      name: "first",
      text: "some text",
      amount: 2.5,
      rank: 3,
      size: 4,
      done: true,
      status: "live",
      due: "2027-01-02T03:04:05.000Z",
      note: { title: "a", body: "bb", stars: 5, pinned: true, marks: ["x"], extra: { deep: { list: [0, "", null] } } },
      notes: [{ title: "n", marks: [] }],
      tags: ["one", "two"],
      labels: { color: "red", empty: "", zero: 0, off: false, none: null, more: ["a", { b: 1 }] }
    };
  }

  /** @returns the key of a new object with every field */
  async create(): Promise<string> {
    const { status, body } = await this.rest("POST", "", this.full());
    assert.ok(status < 300, JSON.stringify(body));
    return body.uuid;
  }

  /**
   * @param value - an object as REST takes it
   * @returns the message a gRPC client sends for it
   */
  message(value: any): any {
    const out = { ...value };
    if (out.labels) out.labels = toStruct(out.labels);
    if (out.note?.extra) out.note = { ...out.note, extra: toStruct(out.note.extra) };
    return out;
  }

  /**
   * Do the same call with both transports, each on its own object
   * @param method - the gRPC method
   * @param change - what is sent
   * @returns what is stored by gRPC, after it is compared with REST
   */
  async same(method: "Patch" | "Update", change: any): Promise<any> {
    const ids = [await this.create(), await this.create()];
    const rest = await this.rest(method === "Patch" ? "PATCH" : "PUT", `/${ids[0]}`, change);
    assert.ok(rest.status < 300, JSON.stringify(rest));
    await this.client()[method]({ uuid: ids[1], ...this.message(change) });
    const result = await this.stored(ids[1]);
    assert.deepStrictEqual(result, await this.stored(ids[0]), `${method} ${JSON.stringify(change)}`);
    return result;
  }

  @test
  async aPatchKeepsWhatIsNotSent() {
    assert.deepStrictEqual(await this.same("Patch", { name: "second" }), { ...this.full(), name: "second" });
  }

  @test
  async anUpdateKeepsWhatIsNotSent() {
    const result = await this.same("Update", { name: "second" });
    assert.strictEqual(result.text, "some text");
  }

  @test
  async everyFieldCanBeChangedOrEmptied() {
    const cleared = {
      text: "",
      amount: 0,
      rank: 0,
      size: 0,
      done: false,
      status: "draft",
      due: "2028-01-02T03:04:05.000Z"
    };
    for (const change of [cleared, ...Object.entries(cleared).map(([key, value]) => ({ [key]: value }))]) {
      const result = await this.same("Patch", change);
      for (const [key, value] of Object.entries(change)) assert.deepStrictEqual(result[key], value, key);
      await this.same("Update", change);
    }
    await this.same("Patch", { tags: ["three"], notes: [{ title: "", marks: ["m"], stars: 0, pinned: false }] });
    await this.same("Patch", { labels: { zero: 0, off: false, empty: "", none: null, list: [], map: {} } });
    await this.same("Patch", { note: { title: "only", marks: [] } });
    await this.same("Patch", { note: { title: "", stars: 0, pinned: false, marks: ["m"], extra: {} } });
  }

  @test
  async aCreateNeedsNoKeyNorOptionalField() {
    const { name, note: _note, ...rest } = this.full();
    for (const input of [{ name }, { name, ...rest }, this.full(), { name, note: { title: "t", marks: [] } }]) {
      const overRest = await this.rest("POST", "", input);
      assert.ok(overRest.status < 300, JSON.stringify(overRest));
      const created = await this.client().Create(this.message(input));
      assert.match(created.uuid, /^[0-9a-f-]{36}$/);
      assert.deepStrictEqual(await this.stored(created.uuid), await this.stored(overRest.body.uuid));
    }
  }

  @test
  async anEmptyListOrMapIsNotSent() {
    const cleared = { tags: [], notes: [], labels: {} };
    for (const method of ["Patch", "Update"]) {
      const uuid = await this.create();
      const client = this.client();
      await client[method]({ uuid, tags: [], notes: [], labels: toStruct({}), text: "changed" });
      const kept = { ...this.full(), text: "changed" };
      assert.deepStrictEqual(await this.stored(uuid), kept, method);
      // A value wins over the mask, and the mask changes nothing else
      await client[method]({ uuid, name: "second", update_mask: { paths: ["name", "tags"] }, tags: ["kept"] });
      assert.deepStrictEqual(await this.stored(uuid), { ...kept, name: "second", tags: ["kept"] }, method);
      await client[method]({ uuid, update_mask: { paths: Object.keys(cleared) } });
      const result = await this.stored(uuid);
      assert.deepStrictEqual(result, { ...kept, name: "second", ...cleared }, method);
      // The same as REST with the empty values
      const other = await this.create();
      await this.rest(method === "Patch" ? "PATCH" : "PUT", `/${other}`, {
        ...cleared,
        name: "second",
        text: "changed"
      });
      assert.deepStrictEqual(await this.stored(other), result, method);
    }
  }

  @test
  async theMaskReachesANestedList() {
    const uuid = await this.create();
    const client = this.client();
    await client.Patch({ uuid, note: { title: "t" }, update_mask: { paths: ["note.links", "note.extra"] } });
    const { note: stored } = await this.stored(uuid);
    assert.deepStrictEqual(stored, { title: "t", marks: [], links: [], extra: {} });
    await assert.rejects(
      client.Patch({ uuid, update_mask: { paths: ["note.links"] } }),
      /INVALID_ARGUMENT.*needs note/
    );
    assert.deepStrictEqual((await this.stored(uuid)).note, stored);
  }

  @test
  async aCreateStoresTheEmptyListsOfItsMask() {
    const created = await this.client().Create({ name: "n", update_mask: { paths: ["tags"] } });
    const { body } = await this.rest("POST", "", { name: "n", tags: [] });
    assert.deepStrictEqual(await this.stored(created.uuid), await this.stored(body.uuid));
    assert.deepStrictEqual((await this.stored(created.uuid)).tags, []);
  }

  @test
  async anAttributeTheCallerCannotWriteIsIgnored() {
    // As REST does: a client that sends back the object it read may name one
    const lists = { guarded: ["set"], locked: ["set"] };
    const uuid = await this.create();
    const object: any = await Sheet.ref(uuid).get();
    await object.patch(lists);
    const paths = ["guarded", "locked", "tags"];
    for (const method of ["Patch", "Update"]) {
      await this.client()[method]({ uuid, update_mask: { paths } });
      assert.deepStrictEqual(await this.stored(uuid), { ...this.full(), ...lists, tags: [] }, method);
      await this.client()[method]({ uuid, guarded: ["other"], locked: ["other"], update_mask: { paths } });
      assert.deepStrictEqual(await this.stored(uuid), { ...this.full(), ...lists, tags: [] }, method);
    }
    await this.rest("PATCH", `/${uuid}`, { guarded: [], locked: [] });
    assert.deepStrictEqual(await this.stored(uuid), { ...this.full(), ...lists, tags: [] });
    const created = await this.client().Create({ name: "n", update_mask: { paths } });
    assert.deepStrictEqual(await this.stored(created.uuid), { name: "n", tags: [] });
  }

  @test
  async theMaskGrantsNothing() {
    const uuid = await this.create();
    const client = this.client();
    for (const path of ["missing", "createdAt", "", "*", "update_mask", "tags.0", "labels.color", "text.a"]) {
      for (const method of ["Patch", "Update"]) {
        const call = client[method]({ uuid, name: "changed", update_mask: { paths: ["tags", path] } });
        await assert.rejects(call, /INVALID_ARGUMENT/, `${method} ${path}`);
      }
    }
    // Not sent, and not a list nor a map
    await assert.rejects(
      client.Patch({ uuid, update_mask: { paths: ["text"] } }),
      /INVALID_ARGUMENT.*only a list or a map/
    );
    // The schema still applies: `few` needs an item
    await assert.rejects(client.Patch({ uuid, update_mask: { paths: ["few"] } }), /INVALID_ARGUMENT.*few/);
    assert.deepStrictEqual(await this.stored(uuid), this.full());
  }

  @test
  async theAnswersHaveEveryValue() {
    const uuid = await this.create();
    await this.client().Patch({ uuid, text: "", amount: 0, done: false });
    const answer = await this.client().Get({ uuid });
    const { notes, ...expected } = this.message({ ...this.full(), text: "", amount: 0, done: false });
    for (const [key, value] of Object.entries(expected)) assert.deepStrictEqual(answer[key], value, key);
    assert.strictEqual(answer.notes.length, notes.length);
  }

  @test
  async aRequiredFieldNotSentIsRefusedAndARequiredListIsEmpty() {
    const tools = this.client("ToolsService");
    received.length = 0;
    await assert.rejects(tools.Keep({ marks: ["a"] }), /INVALID_ARGUMENT.*title/);
    await tools.Keep({ title: "" });
    await tools.Keep({ title: "t", marks: ["a"], stars: 0 });
    assert.deepStrictEqual(received, [
      ["", [], undefined],
      ["t", ["a"], 0]
    ]);
    received.length = 0;
    await tools.KeepAll([{ title: "" }, { title: "t", stars: 0, pinned: false, extra: toStruct({ a: { b: [1] } }) }]);
    assert.deepStrictEqual(received, [
      { title: "", marks: [] },
      { title: "t", stars: 0, pinned: false, marks: [], extra: { a: { b: [1] } } }
    ]);
  }

  @test
  async aClientOfAnOlderFileStillWorks() {
    // Before, a required field was not `optional`: same numbers, same encoding
    const generated = readFileSync(protoFile, "utf-8");
    assert.match(generated, /message SheetInput \{\n {2}optional string uuid = 1;\n {2}optional string name = 2;/);
    const oldFile = join(directory, "old.proto");
    writeFileSync(
      oldFile,
      generated.replace(/optional (?=string (uuid|name|text|title) |double amount |bool done )/g, "")
    );
    assert.match(readFileSync(oldFile, "utf-8"), /message SheetInput \{\n {2}string uuid = 1;\n {2}string name = 2;/);
    const client = this.client("SheetService", oldFile);
    const created = await client.Create(this.message(this.full()));
    await client.Patch({ uuid: created.uuid, name: "second" });
    assert.deepStrictEqual(await this.stored(created.uuid), { ...this.full(), name: "second" });
    // This client sends the value it is given. Others do not send "", 0 and false: the field is then not set
    await client.Patch({ uuid: created.uuid, text: "", amount: 0, done: false });
    const cleared = { ...this.full(), name: "second", text: "", amount: 0, done: false };
    assert.deepStrictEqual(await this.stored(created.uuid), cleared);
    assert.strictEqual((await client.Get({ uuid: created.uuid })).name, "second");
  }
}
