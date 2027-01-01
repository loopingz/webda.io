import {
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useCore,
  useCoreEvents,
  useInstanceStorage,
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
    let allow: boolean | Error = false;
    const asked: any[] = [];
    // Never looks at the input: a launch asks it once, exactly
    const authorizer: OperationAuthorizer = Object.assign(
      async (_context: any, _id: string, _operation: any, options: any) => {
        asked.push(options.probe);
        if (allow instanceof Error) throw allow;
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
    const events: string[] = [];
    const stops = (["Webda.OperationRefused", "Webda.OperationFailure", "Webda.OperationDisabled"] as const).map(name =>
      useCoreEvents(name, (evt: any) => {
        events.push(`${name} ${evt.operationId} ${evt.error?.message ?? evt.flag}`);
      })
    );
    const refused = (message: string) => [
      `Webda.OperationRefused User.Revoke ${message}`,
      `Webda.OperationFailure User.Revoke ${message}`
    ];
    try {
      for (const body of [{ id: "one" }, { id: { not: "a string" } }]) {
        const { error, read } = await launch(body);
        assert.ok(error instanceof WebdaError.Forbidden);
        assert.strictEqual(read, false);
      }
      // Reported as a refused call of the operation
      assert.deepStrictEqual(events, [
        "Webda.OperationRefused User.Revoke undefined",
        "Webda.OperationFailure User.Revoke User.Revoke PermissionDenied",
        "Webda.OperationRefused User.Revoke undefined",
        "Webda.OperationFailure User.Revoke User.Revoke PermissionDenied"
      ]);
      // The error an authorizer throws is the answer of the launch
      events.length = 0;
      allow = new WebdaError.TooManyRequests("Access temporarily blocked");
      assert.strictEqual((await launch({ id: "one" })).error, allow);
      assert.deepStrictEqual(events, refused("Access temporarily blocked"));
      // An operation a feature flag turns off is reported as disabled, and is not a failure
      events.length = 0;
      const operation = useInstanceStorage().operations["User.Revoke"];
      operation.featureFlag = "revoke-is-off";
      try {
        assert.ok((await launch({ id: "one" })).error instanceof WebdaError.NotFound);
      } finally {
        delete operation.featureFlag;
      }
      assert.deepStrictEqual(events, ["Webda.OperationDisabled User.Revoke revoke-is-off"]);
      events.length = 0;
      allow = true;
      asked.length = 0;
      assert.deepStrictEqual(await launch({ id: "one" }), { error: undefined, read: true });
      assert.deepStrictEqual(asked, [false]);
      assert.deepStrictEqual(events, []);
      // An invalid input is the failure of a call of the operation
      const invalid = (await launch({ id: { not: "a string" } })).error;
      assert.ok(invalid instanceof WebdaError.BadRequest);
      assert.deepStrictEqual(events, [`Webda.OperationFailure User.Revoke ${invalid.message}`]);
    } finally {
      stops.forEach(stop => stop());
      unregisterOperationAuthorizer(authorizer);
      delete useCore().getServices()["async"];
    }
  }
}
