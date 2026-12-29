import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  EventRepository,
  MemoryRepository,
  Model,
  registerRepository,
  UuidModel,
  WEBDA_PRIMARY_KEY
} from "@webda/models";
import { WebdaApplicationTest } from "../test/index.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { OperationIdTransport, OperationIdTransportParameters } from "../rest/operationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { useRouter } from "../rest/hooks.js";
import { WebContext } from "../contexts/webcontext.js";
import { HttpContext, HttpMethodType } from "../contexts/httpcontext.js";
import type { IOperationContext } from "../contexts/icontext.js";
import { runWithContext } from "../contexts/execution.js";
import { registerOperation } from "../core/operations.js";
import { useCore } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { registerSchema } from "../schemas/hooks.js";
import { useApplication, useParameters } from "../application/hooks.js";
import type { Application } from "../application/application.js";
import { checkModelLinks } from "../models/permissions.js";
import { User } from "../models/user.model.js";
import * as WebdaError from "../errors/errors.js";
import { sanitizeModelInput } from "./domainservice.service.js";
import { RelationIntegrity } from "./relationintegrity.service.js";

/**
 * Readable by everyone unless `secret`, written by its owner
 */
class HdNote extends UuidModel {
  owner?: string;
  secret?: boolean;
  board?: any;
  text?: string;

  /**
   * @param context - the caller context
   * @param action - the action
   * @returns true or the refusal reason
   */
  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    const mine = this.owner === context.getCurrentUserId();
    if (action === "create") return context.getCurrentUserId() ? true : "Login required";
    return mine || (action === "get" && !this.secret) ? true : "Only the owner";
  }

  /**
   * @param context - the caller context
   */
  prepareCreate(context: IOperationContext) {
    this.owner = context.getCurrentUserId();
  }

  static called: string[] = [];

  /**
   * Instance action
   */
  async archive() {
    HdNote.called.push("archive");
  }

  /**
   * Static action
   */
  static async purge() {
    HdNote.called.push("purge");
  }

  /**
   * Instance method registered as a model operation
   */
  async stamp() {
    HdNote.called.push("stamp");
  }
}
HdNote.registerSerializer();

/**
 * Lists and links notes
 */
class HdBoard extends UuidModel {
  owner?: string;
  notes?: any;
  cover?: any;
  pins?: any;
  seen?: any;
  byName?: any;
  pair?: any;
  ghost?: any;

  /**
   * @param context - the caller context
   * @returns true or the refusal reason
   */
  async canAct(context: IOperationContext): Promise<boolean | string> {
    return context.getCurrentUserId() ? true : "Login required";
  }

  /**
   * @returns the links whose target the caller may not be able to read
   */
  static getUnverifiedLinks(): string[] {
    return ["seen"];
  }
}
HdBoard.registerSerializer();

/**
 * Target with a composite key
 */
class HdPair extends Model {
  [WEBDA_PRIMARY_KEY] = ["a", "b"] as const;
  a: string;
  b: string;

  /**
   * @returns true: public
   */
  static canAct(): boolean {
    return true;
  }

  /**
   * Static method registered as a model operation
   */
  static async sweep() {
    HdNote.called.push("sweep");
  }
}
HdPair.registerSerializer();

const TEXT = { type: "string" };
const metadata = (name: string, properties: any, extra: any = {}): any => ({
  Identifier: `WebdaDemo/${name}`,
  Ancestors: [],
  Subclasses: [],
  Relations: {},
  PrimaryKey: ["uuid"],
  Events: [],
  Schemas: {
    Input: { type: "object", properties },
    Output: { type: "object", properties }
  },
  Actions: {},
  ActionsAccess: true,
  Import: "",
  Plural: `${name}s`,
  Reflection: {},
  ...extra
});

/**
 * What a client sends is checked the same way whatever the mode of the call and the transport
 */
@suite
class DomainServiceHardeningTest extends WebdaApplicationTest {
  integrity: RelationIntegrity;

  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    const app = useApplication<Application>();
    app.addModel(
      "WebdaDemo/HdNote",
      HdNote,
      metadata(
        "HdNote",
        { uuid: TEXT, text: TEXT, secret: { type: "boolean" }, board: {} },
        {
          Relations: { links: [{ attribute: "board", model: "WebdaDemo/HdBoard", type: "LINK" }] },
          Actions: { archive: { method: "PUT" }, purge: { method: "PUT", global: true } }
        }
      )
    );
    app.addModel(
      "WebdaDemo/HdBoard",
      HdBoard,
      metadata(
        "HdBoard",
        { uuid: TEXT, notes: {}, cover: {}, pins: {}, seen: {}, byName: {}, pair: {}, ghost: {} },
        {
          Relations: {
            links: [
              {
                attribute: "notes",
                model: "WebdaDemo/HdNote",
                type: "LINKS_ARRAY",
                onDelete: "CASCADE",
                ownership: "CONTAINS"
              },
              { attribute: "cover", model: "WebdaDemo/HdNote", type: "LINK" },
              { attribute: "pins", model: "WebdaDemo/HdNote", type: "LINKS_ARRAY" },
              { attribute: "seen", model: "WebdaDemo/HdNote", type: "LINK" },
              { attribute: "byName", model: "WebdaDemo/HdNote", type: "LINKS_MAP" },
              { attribute: "pair", model: "WebdaDemo/HdPair", type: "LINK" },
              { attribute: "ghost", model: "WebdaDemo/HdNowhere", type: "LINK" }
            ]
          }
        }
      )
    );
    app.addModel("WebdaDemo/HdPair", HdPair, metadata("HdPair", { a: TEXT, b: TEXT }, { PrimaryKey: ["a", "b"] }));
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    const rest = new RESTOperationsTransport(
      "HdTransport",
      new RESTOperationsTransportParameters().load({ url: "/hd/", exposeOpenAPI: false })
    );
    this.registerService(rest);
    rest.resolve();
    await rest.init();
    const operations = new OperationIdTransport("HdOperations", new OperationIdTransportParameters().load({}));
    this.registerService(operations);
    operations.resolve();
    await operations.init();
  }

  async beforeEach() {
    await super.beforeEach();
    registerRepository(HdNote, new EventRepository(HdNote, ["uuid"], new MemoryRepository(HdNote, ["uuid"])));
    registerRepository(HdBoard, new EventRepository(HdBoard, ["uuid"], new MemoryRepository(HdBoard, ["uuid"])));
    registerRepository(HdPair, new MemoryRepository(HdPair, ["a", "b"]));
    await HdNote.create({ uuid: "open", owner: "alice", text: "hello" } as any);
    await HdNote.create({ uuid: "hidden", owner: "alice", secret: true } as any);
    await HdNote.create({ uuid: "mine", owner: "bob" } as any);
    await HdPair.create({ a: "x", b: "y" } as any);
    HdNote.called = [];
    this.integrity = Object.values(useCore().getServices()).find(s => s instanceof RelationIntegrity) as any;
    this.integrity.hookRepositories();
  }

  async afterEach() {
    delete (useParameters() as any).dryRun;
  }

  /**
   * Run a request through the Router
   * @param method - HTTP method
   * @param url - URL
   * @param body - request body
   * @param options - the caller (bob by default, null for anonymous) and the dry mode
   * @param options.user - the caller
   * @param options.dry - ask for a dry run
   * @returns the status code and the body
   */
  async request(
    method: HttpMethodType,
    url: string,
    body?: any,
    options: { user?: string | null; dry?: boolean } = {}
  ): Promise<{ status: number; body: any }> {
    const { user = "bob", dry } = options;
    const httpContext = new HttpContext(
      "test.webda.io",
      method,
      url,
      "http",
      80,
      dry ? { "x-webda-dry-run": "true" } : {}
    );
    if (body !== undefined) {
      httpContext.setBody(body);
    }
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    if (user) ctx.getSession().login(user, user);
    let status = 0;
    let message: string | undefined;
    await runWithContext(ctx, async () => {
      try {
        await useRouter().execute(ctx);
        status = ctx.statusCode;
      } catch (err) {
        if (!(err instanceof WebdaError.HttpError)) throw err;
        status = err.getResponseCode();
        message = err.message;
      }
    });
    const raw = <string>ctx.getResponseBody();
    let parsed: any = raw;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      // A text answer
    }
    return { status, body: message ?? parsed };
  }

  @test
  async dryRunAsksTheModel() {
    (useParameters() as any).dryRun = { allowRequest: true };
    useInstanceStorage().operations!["HdNote.Stamp"] = {
      id: "HdNote.Stamp",
      model: "WebdaDemo/HdNote",
      method: "stamp",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;
    registerOperation("HdNote.Purge2", {
      model: "WebdaDemo/HdNote",
      method: "purge",
      static: true,
      input: "void",
      output: "void"
    } as any);
    const calls: [HttpMethodType, string, any?][] = [
      ["DELETE", "/hd/hdNotes/ID"],
      ["PATCH", "/hd/hdNotes/ID", { text: "new" }],
      ["PUT", "/hd/hdNotes/ID", { text: "new" }],
      ["PUT", "/hd/hdNotes/ID/archive"],
      ["POST", "/operations/HdNote.Stamp", { uuid: "ID" }]
    ];
    const set = (value: any, id: string) => value && JSON.parse(JSON.stringify(value).replace("ID", id));
    for (const [method, url, body] of calls) {
      for (const user of ["bob", null]) {
        for (const id of ["open", "hidden", "missing"]) {
          const args = [method, url.replace("ID", id), set(body, id)] as const;
          const dry = await this.request(...args, { user, dry: true });
          const real = await this.request(...args, { user });
          assert.deepStrictEqual(dry, real, `${method} ${url} ${id} as ${user}`);
          assert.strictEqual(dry.status, id === "open" ? 403 : 404, `${method} ${url} ${id} as ${user}`);
        }
      }
      // Allowed: nothing is written nor called
      const own = await this.request(method, url.replace("ID", "mine"), set(body, "mine"), { dry: true });
      assert.ok(own.status < 300, `${method} ${url}: ${own.status}`);
    }
    assert.strictEqual((await HdNote.ref("mine").get()).text, undefined);
    // Creates and static actions
    assert.strictEqual(
      (await this.request("POST", "/hd/hdNotes", { text: "a" }, { user: null, dry: true })).status,
      403
    );
    const created = await this.request("POST", "/hd/hdNotes", { text: "a" }, { dry: true });
    assert.strictEqual(created.body.dryRun, true);
    assert.strictEqual((await HdNote.query("")).results.length, 3);
    // The instance canAct never answers a static action
    for (const id of ["HdNote.Purge", "HdNote.Purge2"]) {
      assert.strictEqual((await this.request("POST", `/operations/${id}`, undefined, { dry: true })).status, 403);
    }
    registerOperation("HdPair.Sweep", {
      model: "WebdaDemo/HdPair",
      method: "sweep",
      static: true,
      input: "void",
      output: "void"
    } as any);
    const swept = await this.request("POST", "/operations/HdPair.Sweep", undefined, { dry: true });
    assert.strictEqual(swept.body.dryRun, true);
    assert.deepStrictEqual(HdNote.called, []);
    for (const id of ["HdNote.Stamp", "HdNote.Purge2", "HdPair.Sweep"]) delete useInstanceStorage().operations![id];
  }

  @test
  async aContainedListIsNotTakenFromAClient() {
    const res = await this.request("POST", "/hd/hdBoards", { notes: [{ uuid: "open" }] });
    assert.ok(res.status < 300);
    await this.request("PATCH", `/hd/hdBoards/${res.body.uuid}`, { notes: ["open"] });
    await this.request("PUT", `/hd/hdBoards/${res.body.uuid}`, { notes: ["open"] });
    assert.strictEqual((await this.request("DELETE", `/hd/hdBoards/${res.body.uuid}`)).status, 204);
    assert.ok(await HdNote.ref("open").exists(), "the note of another user is kept");
    assert.strictEqual(res.body.notes, undefined);
  }

  @test
  async aCascadeKeepsWhatBelongsToAnotherOwner() {
    await HdBoard.create({ uuid: "b2" } as any);
    await HdNote.create({ uuid: "own", owner: "bob", board: "b1" } as any);
    await HdNote.create({ uuid: "other", owner: "alice", board: "b2" } as any);
    // No back link: it belongs to who lists it
    await HdBoard.create({ uuid: "b1", notes: ["own", "other", "mine", "missing"].map(uuid => ({ uuid })) } as any);
    await HdBoard.ref("b1").delete();
    assert.strictEqual(await HdNote.ref("own").exists(), false);
    assert.strictEqual(await HdNote.ref("mine").exists(), false);
    assert.strictEqual(await HdNote.ref("other").exists(), true);
    // The parent decides when there is one
    const belongs = (relations: any, object: any) => {
      class Listed {
        static Metadata = { Relations: relations };
      }
      return (this.integrity as any).belongsToAnother(
        Object.assign(new Listed(), object),
        new Set(["WebdaDemo/HdBoard"]),
        "b1"
      );
    };
    const parent = { parent: { attribute: "up", model: "WebdaDemo/HdBoard" } };
    assert.strictEqual(belongs(parent, { up: "b2" }), true);
    assert.strictEqual(belongs(parent, { up: "b1" }), false);
    assert.strictEqual(belongs(parent, { up: "" }), false);
    assert.strictEqual(belongs(undefined, {}), false);
    // An identifier the index does not know
    assert.strictEqual(
      (this.integrity as any).belongsToAnother({ constructor: {} }, new Set(["WebdaDemo/Nope"]), "b1"),
      false
    );
  }

  @test
  async theLinksOfAnInputAreBounded() {
    const repository: any = HdNote.getRepository();
    const { get, getMany } = repository;
    let reads = 0;
    let running = 0;
    let most = 0;
    const counted = async <T>(keys: number, read: () => Promise<T>): Promise<T> => {
      reads += keys;
      most = Math.max(most, (running += keys));
      await new Promise(resolve => setImmediate(resolve));
      running -= keys;
      return read();
    };
    repository.get = (key: any) => counted(1, () => get.call(repository, key));
    // The targets checked together are read together
    repository.getMany = (keys: any[]) => counted(keys.length, () => getMany.call(repository, keys));
    const parameters: any = useParameters();
    try {
      const pins = Array.from({ length: 50 }, (_, i) => `n${i}`);
      for (const uuid of pins) await HdNote.create({ uuid, owner: "bob" } as any);
      reads = 0;
      const create = (body: any) => this.request("POST", "/hd/hdBoards", body);
      // Each distinct target is read once, whatever names it, a few at a time
      const board = await create({
        pins: [...pins, ...pins, { uuid: "n1" }],
        cover: "n2",
        byName: { n3: { uuid: "n3", text: "copy" } }
      });
      assert.ok(board.status < 300, JSON.stringify(board));
      assert.strictEqual(reads, 50);
      assert.ok(most > 1 && most <= 20, `${most} reads at the same time`);
      // Refused before any read
      reads = 0;
      const many = Array.from({ length: 1001 }, (_, i) => `m${i}`);
      assert.deepStrictEqual(await create({ pins: many }), { status: 400, body: "Input adds more than 1000 links" });
      parameters.maxInputLinks = 10;
      assert.deepStrictEqual(await create({ pins }), { status: 400, body: "Input adds more than 10 links" });
      assert.strictEqual(reads, 0);
      // The links already there do not count
      const url = `/hd/hdBoards/${board.body.uuid}`;
      assert.ok((await this.request("PATCH", url, { pins: [...pins, "mine"] })).status < 300);
      assert.strictEqual(reads, 1);
    } finally {
      delete parameters.maxInputLinks;
      repository.get = get;
      repository.getMany = getMany;
    }
  }

  @test
  async aCompositeLinkIsTheSameInEveryForm() {
    const url = "/hd/hdBoards/composite";
    await HdBoard.create({ uuid: "composite", pair: { a: "x", b: "y" } } as any);
    await HdPair.ref({ a: "x", b: "y" } as any).delete();
    // The link already there, sent back as its string form
    assert.ok((await this.request("PATCH", url, { pair: "x_y" })).status < 300);
    assert.strictEqual((await this.request("PATCH", url, { pair: "x_z" })).status, 400);
    assert.strictEqual((await this.request("PATCH", url, { pair: "x" })).status, 400);
  }

  @test
  async aLinkNeedsATargetTheCallerMayRead() {
    const create = (body: any) => this.request("POST", "/hd/hdBoards", body);
    for (const [attribute, value] of [
      ["cover", "missing"],
      ["cover", "hidden"],
      ["cover", {}],
      ["cover", { uuid: "hidden" }],
      ["pins", ["open", "hidden"]],
      ["pins", [{}]],
      ["pins", 12],
      ["pins", "open"],
      ["byName", { hidden: {} }],
      ["byName", { open: { uuid: "hidden" } }],
      ["byName", { hidden: { uuid: "open" } }],
      ["byName", { open: { uuid: "" } }],
      ["byName", { open: "hidden" }],
      ["byName", { open: null }],
      ["byName", 12],
      ["byName", ["open"]],
      ["pair", { a: "x", b: "z" }],
      ["pair", { a: "x" }],
      ["pair", { a: "x", b: { a: "x", b: "y" } }],
      ["ghost", "open"]
    ] as const) {
      const res = await create({ [attribute]: value });
      assert.deepStrictEqual(
        res,
        { status: 400, body: `Unknown target in "${attribute}"` },
        `${attribute} ${JSON.stringify(value)}`
      );
    }
    const board = await create({
      cover: "open",
      pins: [{ uuid: "open" }, "mine", "open"],
      byName: { open: {} },
      pair: { a: "x", b: "y" },
      // Listed by getUnverifiedLinks
      seen: "hidden"
    });
    assert.ok(board.status < 300, JSON.stringify(board));
    assert.ok((await create({ cover: null, pins: [] })).status < 300);
    // An update only checks what it adds
    const url = `/hd/hdBoards/${board.body.uuid}`;
    await HdNote.ref("open").delete();
    for (const method of ["PATCH", "PUT"] as const) {
      assert.ok((await this.request(method, url, { cover: "open", pins: ["mine", "open"] })).status < 300);
      assert.strictEqual((await this.request(method, url, { pins: ["mine", "hidden"] })).status, 400);
    }
    // Relation objects of the server, and a class without metadata
    const context: any = { getCurrentUserId: () => "alice" };
    await checkModelLinks(HdBoard, { cover: { getPrimaryKey: () => "hidden" } }, context, {
      byName: { toJSON: () => ({ open: {} }) }
    });
    await checkModelLinks(HdBoard, { byName: { open: {} } }, context, { byName: { toJSON: () => ({ open: {} }) } });
    await checkModelLinks(class {}, { cover: "missing" }, context);
    // A target that cannot be loaded is refused
    const repository: any = HdNote.getRepository();
    const get = repository.get;
    repository.get = async () => {
      throw new Error("store down");
    };
    try {
      await assert.rejects(() => checkModelLinks(HdBoard, { cover: "mine" }, context), /Unknown target in "cover"/);
    } finally {
      repository.get = get;
    }
  }

  @test
  async aLegacyPasswordIsNotTakenFromAClient() {
    // A stored record is still mapped
    assert.strictEqual(new User().load({ __password: "h" } as any).password.__hash, "h");
    class Member extends User {
      static getProtectedAttributes(): string[] {
        return ["mine"];
      }
    }
    for (const model of [User, Member]) {
      const input: any = sanitizeModelInput(model as any, {
        displayName: "A",
        __password: "h",
        _lastPasswordRecovery: 1
      });
      assert.deepStrictEqual(input, { displayName: "A" });
      assert.strictEqual(new model().load(input).password.__hash, undefined);
    }
  }

  @test
  async anUnknownInputPropertyIsNamed() {
    const query = (body: any) => this.request("POST", "/operations/HdNotes.Query", body);
    assert.strictEqual((await query({ query: "uuid = 'open'" })).body.results.length, 1);
    for (const [body, name] of [
      [{ q: "uuid = 'open'" }, "q"],
      [{ query: "", nothere: 1 }, "nothere"]
    ] as const) {
      const res = await query(body);
      assert.strictEqual(res.status, 400);
      assert.ok(res.body.includes(`(${name})`), res.body);
    }
    const get = await this.request("POST", "/operations/HdNote.Get", { uuid: "open", id: "mine" });
    assert.strictEqual(get.status, 400);
    assert.ok(get.body.includes("(id)"), get.body);
    // A closed schema names it too, an open one accepts it, a method without parameter reads its input
    const operation = async (name: string, schema: any) => {
      registerSchema(`hd.${name}`, schema, true);
      useApplication<Application>().getSchemas()[`hd.${name}`] = schema;
      registerOperation(`Hd.${name}`, {
        service: "DomainService",
        method: "getName",
        input: `hd.${name}`,
        output: "void"
      });
      const res = await this.request("POST", `/operations/Hd.${name}`, { extra: 1 });
      delete useInstanceStorage().operations![`Hd.${name}`];
      return res;
    };
    const properties = { a: TEXT };
    const closed = await operation("Closed", { type: "object", properties, additionalProperties: false });
    assert.strictEqual(closed.status, 400);
    assert.ok(closed.body.includes("(extra)"), closed.body);
    assert.ok((await operation("Open", { type: "object", properties, additionalProperties: true })).status < 300);
    assert.ok((await operation("Empty", { type: "object", properties: {} })).status < 300);
    assert.ok(
      (
        await operation("Context", {
          type: "object",
          properties,
          "x-webda-arguments": ["a", "c"],
          "x-webda-context": ["c"]
        })
      ).status < 300
    );
  }
}
