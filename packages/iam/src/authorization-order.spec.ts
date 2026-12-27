import {
  callOperation,
  HttpContext,
  registerOperation,
  registerSchema,
  Service,
  Session,
  unregisterOperationAuthorizer,
  useApplication,
  useCore,
  WebContext,
  WebdaError
} from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { IAMTest } from "../test/fixture.js";
import { IAMService } from "./iam.service.js";

/** The operations of the test */
class OrderOps extends Service {
  /** @returns a result */
  async run(): Promise<string> {
    return "ok";
  }
}

@suite
class IAMAuthorizationOrderTest extends IAMTest {
  @test
  async aCallerWithoutPolicyIsRefusedBeforeTheInput() {
    useCore().getServices()["OrderOps"] = new OrderOps("OrderOps", {} as any);
    const schema: any = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
    useApplication<any>().getSchemas()["OrderOps.input"] = schema;
    registerSchema("OrderOps.input", schema);
    for (const id of ["Order.Small", "Order.Other"]) {
      registerOperation(id, { service: "OrderOps", method: "run", input: "OrderOps.input", output: "void" } as any);
    }
    const service = await this.addService(
      IAMService,
      {
        type: "Webda/IAMService",
        reloadInterval: 0,
        scope: ["Order.*"],
        policies: [
          {
            name: "Small",
            statements: [{ effect: "allow", operations: ["Order.Small"], condition: "r.ctx.input.n < 10" }]
          }
        ] as any,
        attachments: { anonymous: ["Small"] }
      },
      "IAM"
    );
    /**
     * @param id - the operation
     * @param body - the request body
     * @returns the error of the call, and whether the input was read
     */
    const call = async (id: string, body: any) => {
      const http = new HttpContext("test.webda.io", "PUT", "/order");
      http.setBody(body);
      const context = new WebContext(http);
      context.setSession(new Session());
      const read = vi.spyOn(context, "getInput");
      const error = await callOperation(context, id).then(
        () => undefined,
        err => err
      );
      return { error, read: read.mock.calls.length > 0 };
    };
    try {
      for (const body of [{ n: 1 }, { n: "invalid" }]) {
        const { error, read } = await call("Order.Other", body);
        assert.ok(error instanceof WebdaError.Forbidden);
        assert.strictEqual(read, false);
      }
      // A condition on the input is decided on the validated input
      assert.strictEqual((await call("Order.Small", { n: 1 })).error, undefined);
      assert.ok((await call("Order.Small", { n: 50 })).error instanceof WebdaError.Forbidden);
      assert.ok((await call("Order.Small", { n: "invalid" })).error instanceof WebdaError.BadRequest);
    } finally {
      await service.stop();
      unregisterOperationAuthorizer((service as any).authorizer);
      delete useCore().getServices()["IAM"];
    }
  }
}
