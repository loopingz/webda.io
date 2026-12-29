import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCore, useModel, useRepository } from "@webda/core";
import {
  changeParameters,
  getStartReads,
  type TestApplication,
  WebdaApplicationTest
} from "@webda/core/lib/test/index.js";
import { ElasticSearchService, ElasticSearchServiceParameters } from "./elasticsearch.service.js";

@suite
class ElasticsearchParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Search: {
          type: "Webda/ElasticSearchService",
          client: { node: "http://localhost:9200" },
          indexes: { users: { model: "Webda/User" } }
        }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    (<any>ElasticSearchService).createConfiguration = (params: any = {}) =>
      new ElasticSearchServiceParameters().load(params);
    app.addModda("Webda/ElasticSearchService", ElasticSearchService);
  }

  @test
  async serviceFollowsItsParameters() {
    const service: any = useCore().getServices()["Search"];
    assert.deepStrictEqual(getStartReads("Search"), []);
    const former = service.getClient();
    let closed = 0;
    const close = former.close.bind(former);
    former.close = () => {
      closed++;
      return close();
    };
    const users = service.indexes.users;
    const indexed: string[] = [];
    service._create = async (index: string) => {
      indexed.push(index);
    };
    const repository = useRepository(<any>useModel("Webda/User"));
    await repository.create({ uuid: "first" });
    assert.deepStrictEqual(indexed.splice(0), ["users"]);

    assert.deepStrictEqual(await changeParameters({ Search: { client: { node: "http://localhost:9201" } } }), []);
    assert.notStrictEqual(service.getClient(), former);
    assert.strictEqual(closed, 1);
    assert.strictEqual(service.getClient().connectionPool.connections[0].url.port, "9201");
    assert.strictEqual(service.indexes.users, users);

    assert.deepStrictEqual(
      await changeParameters({
        Search: { indexes: { people: { model: "Webda/User" }, missing: { model: "Unknown" } } }
      }),
      ["ERROR [Search] Cannot initiate index missing : missing model Unknown"]
    );
    assert.deepStrictEqual(Object.keys(service.indexes), ["users", "people"]);
    assert.notStrictEqual(service.indexes.users, users);
    // The listeners of the former indexes are removed: an object is indexed once in each
    await repository.create({ uuid: "second" });
    assert.deepStrictEqual(indexed.splice(0).sort(), ["people", "users"]);
    assert.strictEqual(service.getClient().connectionPool.connections[0].url.port, "9200");
  }
}
