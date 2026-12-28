import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MemoryRepository, Model, registerRepository, WEBDA_PRIMARY_KEY } from "@webda/models";
import { WebdaApplicationTest } from "../test/index.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { OperationIdTransport, OperationIdTransportParameters } from "../rest/operationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { useRouter } from "../rest/hooks.js";
import { WebContext } from "../contexts/webcontext.js";
import { HttpContext, HttpMethodType } from "../contexts/httpcontext.js";
import { runWithContext } from "../contexts/execution.js";
import {
  modelKeyInput,
  registerOperationAuthorizer,
  splitKeyArguments,
  unregisterOperationAuthorizer,
  type OperationSubject
} from "../core/operations.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { registerSchema } from "../schemas/hooks.js";
import { useCoreEvents } from "../events/events.js";
import { useApplication } from "../application/hooks.js";
import type { Application } from "../application/application.js";
import * as WebdaError from "../errors/errors.js";

/**
 * Model with a composite primary key, open to everyone
 */
class Follow extends Model {
  [WEBDA_PRIMARY_KEY] = ["follower", "following"] as const;
  follower: string;
  following: string;
  note?: string;

  /**
   * @returns true: everybody may act
   */
  static canAct(): boolean {
    return true;
  }

  /**
   * Instance action without input
   * @returns the key it ran on
   */
  async ping() {
    return { follower: this.follower, following: this.following };
  }

  /**
   * Instance method registered as a model operation
   * @param note - the note to store
   * @returns the key it ran on and the note
   */
  async annotate(note: string) {
    return { follower: this.follower, following: this.following, note };
  }
}
Follow.registerSerializer();

const KEY = { type: "string" };
const FOLLOW_METADATA: any = {
  Identifier: "WebdaDemo/Follow",
  Ancestors: [],
  Subclasses: [],
  Relations: {},
  PrimaryKey: ["follower", "following"],
  Events: [],
  Schemas: { Output: { type: "object", properties: { follower: KEY, following: KEY, note: KEY } } },
  Actions: { ping: { method: "PUT" } },
  ActionsAccess: true,
  Import: "",
  Plural: "Follows",
  Reflection: {}
};

/**
 * A model with a composite primary key is addressed by all its key fields, on every route and transport of core,
 * and the authorizers and the operation subject receive the key that was used
 */
@suite
class DomainServiceCompositeKeyTest extends WebdaApplicationTest {
  seen: { id: string; input: any }[] = [];
  subjects: { id: string; subject?: OperationSubject }[] = [];
  authorizer = async (_ctx: any, id: string, _op: any, options: any) => {
    if (id.startsWith("Follow") && !options.probe) this.seen.push({ id, input: options.input });
    return true;
  };

  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    useApplication<Application>().addModel("WebdaDemo/Follow", Follow, FOLLOW_METADATA);
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    const rest = new RESTOperationsTransport(
      "CkTransport",
      new RESTOperationsTransportParameters().load({ url: "/ck/", exposeOpenAPI: false })
    );
    this.registerService(rest);
    rest.resolve();
    await rest.init();
    const operations = new OperationIdTransport("CkOperations", new OperationIdTransportParameters().load({}));
    this.registerService(operations);
    operations.resolve();
    await operations.init();
    useCoreEvents("Webda.OperationSuccess", (evt: any) => {
      if (evt.operationId.startsWith("Follow")) this.subjects.push({ id: evt.operationId, subject: evt.subject });
    });
  }

  async beforeEach() {
    await super.beforeEach();
    registerRepository(Follow, new MemoryRepository(Follow, ["follower", "following"]));
    await Follow.create({ follower: "bob", following: "alice" } as any);
    await Follow.create({ follower: "bob", following: "a_b" } as any);
    this.seen = [];
    this.subjects = [];
    registerOperationAuthorizer(this.authorizer);
  }

  async afterEach() {
    unregisterOperationAuthorizer(this.authorizer);
  }

  /**
   * Run a request through the Router
   * @param method - HTTP method
   * @param url - URL
   * @param body - request body
   * @param headers - request headers
   * @returns the status code and the parsed body
   */
  async request(
    method: HttpMethodType,
    url: string,
    body?: any,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: any }> {
    const httpContext = new HttpContext("test.webda.io", method, url, "http", 80, headers);
    if (body !== undefined) {
      httpContext.setBody(body);
    }
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    ctx.getSession().login("bob", "bob");
    let status = 0;
    await runWithContext(ctx, async () => {
      try {
        await useRouter().execute(ctx);
        status = ctx.statusCode;
      } catch (err) {
        if (!(err instanceof WebdaError.HttpError)) throw err;
        status = err.getResponseCode();
      }
    });
    const raw = <string>ctx.getResponseBody();
    let parsed: any = raw;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      // keep raw
    }
    return { status, body: parsed };
  }

  @test
  async getUsesEveryKeyField() {
    const own = await this.request("GET", "/ck/follows/bob/alice");
    assert.strictEqual(own.status, 200);
    assert.deepStrictEqual([own.body.follower, own.body.following], ["bob", "alice"]);
    // The string form of the key in the first segment is not a key
    assert.strictEqual((await this.request("GET", "/ck/follows/bob_alice/anything")).status, 404);
    assert.strictEqual((await this.request("GET", "/ck/follows/bob_alice/alice")).status, 404);
    // A value holding the separator is one field
    const odd = await this.request("GET", "/ck/follows/bob/a_b");
    assert.strictEqual(odd.status, 200);
    assert.strictEqual(odd.body.following, "a_b");
    assert.deepStrictEqual(this.seen.at(-1), { id: "Follow.Get", input: { follower: "bob", following: "a_b" } });
    assert.deepStrictEqual(this.subjects.at(-1), {
      id: "Follow.Get",
      subject: { model: "WebdaDemo/Follow", key: '["bob","a_b"]' }
    });
  }

  @test
  async deleteUsesEveryKeyField() {
    assert.strictEqual((await this.request("DELETE", "/ck/follows/bob_alice/carol")).status, 404);
    assert.ok(await Follow.ref({ follower: "bob", following: "alice" } as any).exists());
    assert.strictEqual((await this.request("DELETE", "/ck/follows/bob/a_b")).status, 204);
    assert.ok(!(await Follow.ref({ follower: "bob", following: "a_b" } as any).exists()));
    assert.ok(await Follow.ref({ follower: "bob", following: "alice" } as any).exists());
    assert.deepStrictEqual(this.subjects.at(-1), {
      id: "Follow.Delete",
      subject: { model: "WebdaDemo/Follow", key: '["bob","a_b"]' }
    });
    // The collection is still readable
    const query = await this.request("PUT", "/ck/follows", { q: "" });
    assert.strictEqual(query.status, 200);
    assert.strictEqual(query.body.results.length, 1);
  }

  @test
  async operationsTransportUsesEveryKeyField() {
    const call = (id: string, body: any) => this.request("POST", `/operations/${id}`, body);
    assert.strictEqual((await call("Follow.Get", { follower: "bob", following: "a_b" })).status, 200);
    assert.strictEqual((await call("Follow.Get", { follower: "bob_alice", following: "zzz" })).status, 404);
    assert.strictEqual((await call("Follow.Get", { follower: "bob_alice" })).status, 400);
    assert.strictEqual((await call("Follow.Delete", { follower: "bob_alice", following: "zzz" })).status, 404);
    assert.strictEqual((await call("Follow.Delete", { follower: "bob", following: "alice" })).status, 204);
    assert.ok(!(await Follow.ref({ follower: "bob", following: "alice" } as any).exists()));
  }

  @test
  async dryCallsUseEveryKeyField() {
    const config = useApplication().getConfiguration();
    config.parameters ??= {};
    config.parameters.dryRun = { allowRequest: true };
    const dry = { "x-webda-dry-run": "true" };
    const key = { follower: "bob", following: "a_b" };
    const removed = await this.request("DELETE", "/ck/follows/bob/a_b", undefined, dry);
    assert.strictEqual(removed.body?.dryRun, true, "a dry delete answers for the object of the whole key");
    assert.deepStrictEqual(removed.body.subject, { model: "WebdaDemo/Follow", key: '["bob","a_b"]' });
    assert.ok(await Follow.ref(key as any).exists());
    const action = await this.request("PUT", "/ck/follows/bob/a_b/ping", undefined, dry);
    assert.strictEqual(action.body?.dryRun, true);
    await this.withAnnotate(async () => {
      const annotated = await this.request("POST", "/operations/Follow.Annotate", { ...key, note: "dry" }, dry);
      assert.strictEqual(annotated.body?.dryRun, true, "a dry instance call answers for the object of the whole key");
      assert.strictEqual((await Follow.ref(key as any).get()).note, undefined);
    });
  }

  @test
  async actionAndPatchSeeTheSameKey() {
    const ping = await this.request("PUT", "/ck/follows/bob/a_b/ping");
    assert.deepStrictEqual(ping.body, { follower: "bob", following: "a_b" });
    const patch = await this.request("PATCH", "/ck/follows/bob/a_b", { note: "hello" });
    assert.strictEqual(patch.status, 200);
    assert.deepStrictEqual(patch.body, { follower: "bob", following: "a_b", note: "hello" });
    const seen = this.seen.find(s => s.id === "Follow.Ping")!.input;
    assert.deepStrictEqual([seen.follower, seen.following], ["bob", "a_b"]);
    assert.deepStrictEqual(
      this.subjects.map(s => [s.id, s.subject?.key]),
      [
        ["Follow.Ping", '["bob","a_b"]'],
        ["Follow.Patch", '["bob","a_b"]']
      ]
    );
  }

  /**
   * Run a test with an operation on an instance registered, `Follow.Annotate`
   * @param run - the test
   */
  async withAnnotate(run: () => Promise<void>) {
    const schema = {
      type: "object",
      properties: { follower: KEY, following: KEY, note: KEY },
      required: ["follower", "following"]
    };
    registerSchema("WebdaDemo/Follow.annotate.request", schema, true);
    useApplication().getSchemas()["WebdaDemo/Follow.annotate.request"] = schema as any;
    useInstanceStorage().operations["Follow.Annotate"] = {
      id: "Follow.Annotate",
      model: "WebdaDemo/Follow",
      method: "annotate",
      static: false,
      input: "WebdaDemo/Follow.annotate.request",
      output: "void"
    } as any;
    try {
      await run();
    } finally {
      delete useInstanceStorage().operations["Follow.Annotate"];
    }
  }

  @test
  async instanceOperationUsesEveryKeyField() {
    await this.withAnnotate(async () => {
      const done = await this.request("POST", "/operations/Follow.Annotate", {
        follower: "bob",
        following: "a_b",
        note: "n"
      });
      assert.deepStrictEqual(done.body, { follower: "bob", following: "a_b", note: "n" });
      assert.deepStrictEqual(this.subjects.at(-1), {
        id: "Follow.Annotate",
        subject: { model: "WebdaDemo/Follow", key: '["bob","a_b"]' }
      });
      const joined = await this.request("POST", "/operations/Follow.Annotate", {
        follower: "bob_alice",
        following: "zzz"
      });
      assert.strictEqual(joined.status, 404);
    });
  }

  @test
  keyHelpers() {
    assert.deepStrictEqual(splitKeyArguments(["uuid"], ["a", "b"]), { key: "a", rest: ["b"] });
    assert.deepStrictEqual(splitKeyArguments(["a", "b"], ["1", "2", "3"]), { key: { a: "1", b: "2" }, rest: ["3"] });
    assert.deepStrictEqual(splitKeyArguments(["a", "b"], [{ a: "1", b: "2" }, "3"]), {
      key: { a: "1", b: "2" },
      rest: ["3"]
    });
    // Every form of a key gives the same input
    const expected = { follower: "bob", following: "a_b" };
    assert.deepStrictEqual(modelKeyInput(Follow, "bob_a%5Fb"), expected);
    assert.deepStrictEqual(modelKeyInput(Follow, { follower: "bob", following: "a_b", note: "x" }), expected);
    assert.deepStrictEqual(modelKeyInput(Follow, Follow.getRepository().getPrimaryKey(expected)), expected);
    assert.strictEqual(modelKeyInput(Follow, "bob_a_b"), undefined);
    assert.strictEqual(modelKeyInput(Follow, { follower: "bob" }), undefined);
    // A single key keeps its field name, `uuid` for a class the application does not know
    assert.deepStrictEqual(modelKeyInput(useApplication().getModel("Webda/User"), "u1"), { uuid: "u1" });
    assert.deepStrictEqual(modelKeyInput(class Unknown {}, "u1"), { uuid: "u1" });
  }
}
