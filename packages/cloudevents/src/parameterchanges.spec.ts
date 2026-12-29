import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCore } from "@webda/core";
import { changeParameters, getStartReads, WebdaApplicationTest } from "@webda/core/lib/test";
import { CloudEventsReceiver, CloudEventsReceiverParameters } from "./services/cloudeventsreceiver.service.js";
import { KnativeBrokerPubSub, KnativeBrokerPubSubParameters } from "./services/knativebrokerpubsub.service.js";

@suite
class CloudeventsParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        CloudEventsReceiver: { type: "Webda/CloudEventsReceiver", bearerToken: "first" },
        Events: { type: "Webda/KnativeBrokerPubSub" }
      }
    };
  }

  /** @override */
  async tweakApp(app: any) {
    await super.tweakApp(app);
    (CloudEventsReceiver as any).createConfiguration = (params: any) =>
      new CloudEventsReceiverParameters().load(params);
    (KnativeBrokerPubSub as any).createConfiguration = (params: any) =>
      new KnativeBrokerPubSubParameters().load(params);
    app
      .addModda("Webda/CloudEventsReceiver", CloudEventsReceiver)
      .addModda("Webda/KnativeBrokerPubSub", KnativeBrokerPubSub);
  }

  /**
   * A parameter that a service starts to read outside a `parameters.with()` callback has to be listed here, or to be
   * read in one
   */
  @test
  whatDoesNotFollowAChange() {
    // The address of its route, where the test runner declares the routes
    assert.deepStrictEqual(
      getStartReads("CloudEventsReceiver").filter(name => name !== "url"),
      []
    );
    assert.deepStrictEqual(getStartReads("Events"), []);
  }

  @test
  async filtersFollowTheirParameter() {
    const receiver: any = useCore().getServices()["CloudEventsReceiver"];
    assert.strictEqual(receiver.filter, undefined);
    assert.deepStrictEqual(
      await changeParameters({ CloudEventsReceiver: { bearerToken: "second", filters: [{ exact: { type: "a" } }] } }),
      []
    );
    assert.ok(receiver.filter);
    assert.strictEqual(receiver.parameters.bearerToken, "second");
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(receiver.filter, undefined);
  }

  @test
  async refusesToTrustNoSender() {
    const receiver: any = useCore().getServices()["CloudEventsReceiver"];
    const logs = await changeParameters({ CloudEventsReceiver: { bearerToken: "" } });
    assert.strictEqual(logs.length, 1, logs.join("\n"));
    assert.match(logs[0], /^ERROR .*no sender is trusted/);
    assert.strictEqual(receiver.parameters.bearerToken, "first");
  }
}
