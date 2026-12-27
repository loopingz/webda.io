import {
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useCore,
  WebdaError,
  type OperationAuthorizer
} from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { AsyncTest } from "../../test/fixture.js";
import { AsyncJobService } from "./asyncjobservice.service.js";

@suite
class AsyncAuthorizationOrderTest extends AsyncTest {
  @test
  async aRefusedLaunchDoesNotReadTheInput() {
    const service = await this.addService(
      AsyncJobService,
      {
        type: "Webda/AsyncJobService",
        queue: "AsyncQueue",
        runners: ["LocalRunner"],
        asyncOperationDefinition: "./test/asyncOperations.json"
      },
      "async"
    );
    let allow = false;
    const asked: any[] = [];
    // Never looks at the input: a launch asks it once, exactly
    const authorizer: OperationAuthorizer = Object.assign(
      async (_context: any, _id: string, _operation: any, options: any) => {
        asked.push(options);
        return allow;
      },
      { needsInput: false }
    ) as any;
    registerOperationAuthorizer(authorizer);
    /**
     * @param body - the request body
     * @returns the error of the launch check, and whether the input was read
     */
    const launch = async (body: any) => {
      const context = await this.newContext(body);
      await context.newSession();
      const read = vi.spyOn(context, "getInput");
      const error = await service.checkOperation(context, "User.Revoke").then(
        () => undefined,
        err => err
      );
      return { error, read: read.mock.calls.length > 0 };
    };
    try {
      for (const body of [{ id: "one" }, { id: { not: "a string" } }]) {
        const { error, read } = await launch(body);
        assert.ok(error instanceof WebdaError.Forbidden);
        assert.strictEqual(read, false);
      }
      allow = true;
      asked.length = 0;
      assert.deepStrictEqual(await launch({ id: "one" }), { error: undefined, read: true });
      assert.deepStrictEqual(asked, [{ input: undefined, probe: false }]);
      assert.ok((await launch({ id: { not: "a string" } })).error instanceof WebdaError.BadRequest);
    } finally {
      unregisterOperationAuthorizer(authorizer);
      delete useCore().getServices()["async"];
    }
  }
}
