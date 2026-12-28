import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useApplication } from "../application/hooks.js";
import type { Application } from "../application/application.js";
import { runWithContext } from "../contexts/execution.js";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import { InputTooDeep } from "../contexts/sanitize.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { WebContext } from "../contexts/webcontext.js";
import * as WebdaError from "../errors/errors.js";
import { useRouter } from "../rest/hooks.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { ValidationError } from "../schemas/hooks.js";
import { withValidationClock } from "../test/validation.js";
import type { DomainService } from "../services/domainservice.service.js";
import { WebdaApplicationTest } from "../test/index.js";
import { useCore, useDynamicService } from "./hooks.js";
import { useInstanceStorage } from "./instancestorage.js";
import { callOperation, registerOperation, validateOperationInput } from "./operations.js";

/**
 * A value nested in objects
 * @param levels - the number of objects
 * @returns its JSON
 */
function chain(levels: number): string {
  return '{"a":'.repeat(levels) + "1" + "}".repeat(levels);
}

/**
 * What the request body of an operation costs, and what it can cost: its nesting is limited, on every transport
 */
@suite
class OperationInputCostTest extends WebdaApplicationTest {
  /** Number of calls of the operation */
  calls = 0;

  /** @returns the application of the test */
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  /** @returns the core, with a router */
  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    // `value` is optional: a body taken for an absent one would let the operation run
    useApplication<Application>().getSchemas()["WebdaDemo/Free.input"] = { type: "object", properties: { value: {} } };
    useApplication<Application>().getSchemas()["WebdaDemo/Tree.input"] = {
      $ref: "#/definitions/Node",
      definitions: {
        Node: {
          type: "object",
          properties: {
            child: { $ref: "#/definitions/Node" },
            name: { type: "string" },
            names: { type: "array", items: { type: "string" } }
          }
        }
      }
    } as any;
    useApplication<Application>().getSchemas()["WebdaDemo/Map.input"] = {
      type: "object",
      properties: {
        map: {
          type: "object",
          additionalProperties: {
            type: "object",
            properties: { names: { type: "array", items: { type: "string" } } }
          }
        },
        slow: { type: "string", pattern: "^([a-z]+)*$" },
        named: { type: "object", propertyNames: { maxLength: 3 } },
        closed: { type: "object", properties: { size: { type: "number" } }, additionalProperties: false }
      }
    } as any;
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  /**
   * Register an operation taking any value, and the REST transport
   * @param init - whether to init the application
   */
  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    const domain: any = useDynamicService<DomainService>("DomainService");
    domain.countCall = async () => {
      this.calls++;
    };
    registerOperation("Free.Send", {
      service: "DomainService",
      method: "countCall",
      input: "WebdaDemo/Free.input",
      rest: { method: "post", path: "free" }
    } as any);
    registerOperation("Map.Send", {
      service: "DomainService",
      method: "countCall",
      input: "WebdaDemo/Map.input",
      rest: { method: "post", path: "map" }
    } as any);
    const transport = new RESTOperationsTransport(
      "InputCostTransport",
      new RESTOperationsTransportParameters().load({ url: "/c/", exposeOpenAPI: false })
    );
    this.registerService(transport);
    transport.resolve();
    await transport.init();
  }

  /**
   * Send a body to the operation, through the Router
   * @param body - the body
   * @param url - the URL of the operation
   * @param method - its HTTP method
   */
  async post(body: string, url: string = "/c/free", method: HttpMethodType = "POST"): Promise<void> {
    const httpContext = new HttpContext("test.webda.io", method, url, "http", 80, {});
    httpContext.setBody(body);
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    await runWithContext(ctx, () => useRouter().execute(ctx));
  }

  /** A body nesting too much is refused with a 400, and never taken for an absent one */
  @test
  async tooDeepBodyIsRefused() {
    this.calls = 0;
    await this.post(`{"value":${chain(999)}}`);
    assert.strictEqual(this.calls, 1);
    for (const levels of [1000, 100000]) {
      await assert.rejects(
        () => this.post(`{"value":${chain(levels)}}`),
        (err: any) => err instanceof InputTooDeep && err.getResponseCode() === 400
      );
    }
    const ctx = new SimpleOperationContext();
    await ctx.init();
    ctx.setInput(Buffer.from(`{"value":${chain(1000)}}`));
    await assert.rejects(() => callOperation(ctx, "Free.Send"), InputTooDeep);
    assert.strictEqual(this.calls, 1);
  }

  /** The limit is the one of the application */
  @test
  async limitIsAParameter() {
    const { parameters } = useApplication().getConfiguration();
    parameters.maxInputDepth = 5;
    try {
      await this.post(`{"value":${chain(4)}}`);
      await assert.rejects(() => this.post(`{"value":${chain(5)}}`), /Input nests more than 5 levels/);
    } finally {
      delete parameters.maxInputDepth;
    }
  }

  /**
   * Validate an input that is refused
   * @param input - the input
   * @param name - the operation, `Tree` or `Map`
   * @returns the error
   */
  refused(input: any, name: string = "Tree"): WebdaError.BadRequest {
    try {
      validateOperationInput(`${name}.Send`, `WebdaDemo/${name}.input`, input);
    } catch (err) {
      assert.ok(err instanceof WebdaError.BadRequest);
      return err;
    }
    throw new Error("The input is valid");
  }

  /** An error names its whole path: only the first ones are answered, so the answer does not outgrow the input */
  @test
  async reportedErrorsAreLimited() {
    const few = this.refused({ names: Array(100).fill(1) });
    assert.strictEqual(few.details.errors.length, 100);
    assert.ok(few.message.endsWith("/names/99 must be string"), few.message.slice(-60));
    const many = this.refused({ names: Array(5000).fill(1) });
    assert.deepStrictEqual(many.details.errors, few.details.errors);
    assert.strictEqual(many.message, `${few.message}; and 4900 more`);
    let tree: any = {};
    for (let i = 0; i < 900; i++) {
      tree = { child: tree, name: 1 };
    }
    const nested = this.refused(tree);
    assert.strictEqual(nested.details.errors.length, 100);
    assert.ok(nested.message.endsWith("; and 800 more"), nested.message.slice(-60));
  }

  /**
   * Send a body the operation refuses
   * @param body - the body
   * @param url - the URL of the operation
   * @param method - its HTTP method
   * @returns the error, a 400 of a limited size
   */
  async refusedBody(
    body: string,
    url: string = "/c/map",
    method: HttpMethodType = "POST"
  ): Promise<WebdaError.BadRequest> {
    let error: any;
    await this.post(body, url, method).catch(err => (error = err));
    assert.ok(error instanceof WebdaError.BadRequest, `${error?.name}: ${String(error?.message).slice(0, 200)}`);
    assert.strictEqual(error.getResponseCode(), 400);
    const size = Buffer.byteLength(JSON.stringify({ message: error.message, details: error.details }));
    assert.ok(size <= 140 * 1024, `The error is ${size} bytes`);
    return error;
  }

  /** A validation the clock stops is a 503, and never runs the operation */
  @test
  async lateValidationIsRefused() {
    this.calls = 0;
    const late = (err: any) => err instanceof WebdaError.ServiceUnavailable && err.getCode() === "BUSY";
    const body = JSON.stringify({ slow: "abc" });
    await withValidationClock(
      async () => {
        await assert.rejects(() => this.post(body, "/c/map"), late);
        const ctx = new SimpleOperationContext();
        await ctx.init();
        ctx.setInput(Buffer.from(body));
        await assert.rejects(() => callOperation(ctx, "Map.Send"), late);
      },
      () => 0
    );
    assert.strictEqual(this.calls, 0);
    await withValidationClock(() => this.post(body, "/c/map"));
    assert.strictEqual(this.calls, 1);
  }

  /** The pattern is only known to be slow when the application starts */
  @test
  slowPatternsAreReported() {
    const core: any = useCore();
    const logs: any[] = [];
    const { log } = core;
    core.log = (...args: any[]) => logs.push(args);
    // The same pattern in another schema is only reported once, with the first
    const { operations } = useInstanceStorage();
    const schemas = useApplication<Application>().getSchemas();
    schemas["WebdaDemo/Same.input"] = { type: "string", pattern: "^([a-z]+)*$" };
    operations["Same.Send"] = { ...operations["Map.Send"], id: "Same.Send", input: "WebdaDemo/Same.input" };
    try {
      core.checkInputPatterns();
      core.checkInputPatterns(false);
    } finally {
      delete operations["Same.Send"];
      delete schemas["WebdaDemo/Same.input"];
      core.log = log;
    }
    assert.strictEqual(logs.length, 3);
    assert.match(logs[1][1], /version of ajv is not known/);
    assert.deepStrictEqual(logs[0], logs[2]);
    assert.strictEqual(logs[0][0], "WARN");
    assert.deepStrictEqual(
      logs[0][2].split(", ").filter((pattern: string) => pattern.startsWith("^([a-z]+)*$ ")),
      ["^([a-z]+)*$ (WebdaDemo/Map.input)"]
    );
  }

  /** The size of an error does not depend on the length of the names in the body */
  @test
  async longNamesAreCutInErrors() {
    this.calls = 0;
    const names = Array(150).fill(1);
    for (const length of [20_000, 60_000]) {
      const err = await this.refusedBody(JSON.stringify({ map: { [`start${"k".repeat(length)}`]: { names } } }));
      assert.strictEqual(err.details.errors.length, 100);
      const [first] = err.details.errors;
      assert.match(first.instancePath, /^\/map\/startk+\.\.\.\(\d+ characters omitted\)\.\.\.k+\/names\/0$/);
      assert.ok(err.message.startsWith(`Map.Send InvalidInput: ${first.instancePath} must be string; /map/startk`));
      assert.ok(err.message.endsWith("/names/99 must be string; and 50 more"), err.message.slice(-60));
    }
    // The first error only, for a large input
    const large = await this.refusedBody(JSON.stringify({ map: { ["k".repeat(6_000_000)]: { names } } }));
    assert.strictEqual(large.details.errors.length, 1);
    assert.match(large.message, /k+\.\.\.\(\d+ characters omitted\)\.\.\.k+\/names\/0 must be string$/);
    // Escaped in JSON, a name can be six times longer than in memory: fewer errors are answered
    const escaped = await this.refusedBody(JSON.stringify({ map: { ["\u0001".repeat(100_000)]: { names } } }));
    const { length } = escaped.details.errors;
    assert.ok(length > 10 && length < 100, `${length} errors`);
    assert.ok(escaped.message.endsWith(`; and ${150 - length} more`), escaped.message.slice(-60));
    // The names AJV gives in the parameters of an error
    const long = "n".repeat(50_000);
    const closed = await this.refusedBody(JSON.stringify({ closed: { [long]: 1 }, named: { [long]: 1 } }));
    const reported = closed.details.errors.map((e: any) => [e.keyword, e.params, e.propertyName]);
    const cut = `${"n".repeat(768)}...(48976 characters omitted)...${"n".repeat(256)}`;
    assert.deepStrictEqual(reported, [
      ["maxLength", { limit: 3 }, cut],
      ["propertyNames", { propertyName: cut }, undefined],
      ["additionalProperties", { additionalProperty: cut }, undefined]
    ]);
    assert.strictEqual(this.calls, 0);
  }

  /** The names of a query body, and the fields of its query, are cut the same way */
  @test
  async longNamesAreCutInQueryErrors() {
    const unknown = await this.refusedBody(JSON.stringify({ ["x".repeat(1_000_000)]: 1 }), "/c/companies", "PUT");
    assert.match(
      unknown.message,
      /^Unknown query body field x+\.\.\.\(999744 characters omitted\)\.\.\.x+: the WebdaQL/
    );
    const q = `SELECT ${"y".repeat(50_000)}`;
    const field = await this.refusedBody(JSON.stringify({ q }), "/c/companies", "PUT");
    assert.match(field.message, /^Unknown field "y+\.\.\.\(49744 characters omitted\)\.\.\.y+"$/);
  }

  /** An ordinary error is answered as AJV gives it */
  @test
  async ordinaryErrorsAreUnchanged() {
    const { message, details } = this.refused({ map: { a: { names: ["b", 1] } }, closed: { other: 1 } }, "Map");
    assert.strictEqual(
      JSON.stringify({ message, details }),
      JSON.stringify({
        message:
          "Map.Send InvalidInput: /map/a/names/1 must be string; /closed must NOT have additional properties (other)",
        details: {
          errors: [
            {
              instancePath: "/map/a/names/1",
              schemaPath: "#/properties/map/additionalProperties/properties/names/items/type",
              keyword: "type",
              params: { type: "string" },
              message: "must be string"
            },
            {
              instancePath: "/closed",
              schemaPath: "#/properties/closed/additionalProperties",
              keyword: "additionalProperties",
              params: { additionalProperty: "other" },
              message: "must NOT have additional properties"
            }
          ]
        }
      })
    );
  }

  /** The message of a validation error lists its first errors: it does not outgrow the input either */
  @test
  async validationErrorMessageIsLimited() {
    const errors = (count: number) => Array.from({ length: count }, (_, i) => ({ message: `error ${i}` }));
    const few = new ValidationError(errors(100));
    assert.strictEqual(few.message, `validation failed: ${few.errors.map(e => e.message).join("; ")}`);
    const many = new ValidationError(errors(250));
    assert.strictEqual(many.message, `${few.message}; and 150 more`);
    assert.strictEqual(many.errors.length, 250);
  }
}
export { OperationInputCostTest };
