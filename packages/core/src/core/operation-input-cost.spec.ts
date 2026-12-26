import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useApplication } from "../application/hooks.js";
import type { Application } from "../application/application.js";
import { runWithContext } from "../contexts/execution.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { InputTooDeep } from "../contexts/sanitize.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { WebContext } from "../contexts/webcontext.js";
import * as WebdaError from "../errors/errors.js";
import { useRouter } from "../rest/hooks.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import type { DomainService } from "../services/domainservice.service.js";
import { WebdaApplicationTest } from "../test/index.js";
import { useDynamicService } from "./hooks.js";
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
   */
  async post(body: string): Promise<void> {
    const httpContext = new HttpContext("test.webda.io", "POST", "/c/free", "http", 80, {});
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
   * @returns the error
   */
  refused(input: any): WebdaError.BadRequest {
    try {
      validateOperationInput("Tree.Send", "WebdaDemo/Tree.input", input);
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
}
export { OperationInputCostTest };
