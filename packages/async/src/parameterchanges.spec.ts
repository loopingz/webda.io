import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCore } from "@webda/core";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { AsyncTest } from "../test/fixture.js";

@suite
class AsyncParameterChangesTest extends AsyncTest {
  /** @override */
  getTestConfiguration(): any {
    const config = <any>super.getTestConfiguration();
    config.services = {
      ...config.services,
      AsyncJobService: { type: "Webda/AsyncJobService", queue: "AsyncQueue", runners: ["LocalRunner"] },
      AsyncEvents: { type: "Webda/AsyncEvents", queues: { default: "AsyncQueue" } }
    };
    return config;
  }

  /**
   * A parameter that a service starts to read outside a `parameters.with()` callback has to be listed here, or to be
   * read in one
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("AsyncEvents"), ["queues", "sync"]);
    assert.deepStrictEqual(getStartReads("AsyncJobService"), [
      "asyncActionModel",
      "asyncOperationDefinition",
      "openapi",
      "queue",
      "url"
    ]);
    assert.deepStrictEqual(getStartReads("LocalRunner"), []);
    assert.deepStrictEqual(getStartReads("WebdaRunner"), []);
  }

  @test
  async runnersFollowTheirParameter() {
    const service: any = useCore().getServices()["AsyncJobService"];
    const names = () => service.runners.map((runner: any) => runner.getName());
    assert.deepStrictEqual(names(), ["LocalRunner"]);
    assert.deepStrictEqual(
      await changeParameters({ AsyncJobService: { runners: ["LocalRunner2", "WebdaRunner"] } }),
      []
    );
    assert.deepStrictEqual(names(), ["LocalRunner2", "WebdaRunner"]);
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.deepStrictEqual(names(), ["LocalRunner"]);
  }

  @test
  async refusesAnInvalidChange() {
    const service: any = useCore().getServices()["AsyncJobService"];
    const { heartbeatInterval, heartbeatTimeout } = service.parameters;
    const logs = await changeParameters({ AsyncJobService: { heartbeatTimeout: heartbeatInterval } });
    assert.strictEqual(logs.length, 1, logs.join("\n"));
    assert.match(logs[0], /^ERROR .*"heartbeatTimeout" must be at least/);
    assert.strictEqual(service.parameters.heartbeatTimeout, heartbeatTimeout);
    assert.deepStrictEqual(await changeParameters({}), []);
  }
}
