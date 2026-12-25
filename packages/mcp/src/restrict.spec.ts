import { suite, test } from "@webda/test";
import * as assert from "assert";
import { CoreModel, Restrict, useApplication, useInstanceStorage } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { ResourceRegistry } from "./resources.js";
import { ToolRegistry } from "./tools.js";

/** Everyone may do anything: only `@Restrict` stands between a client and the objects */
class Open extends CoreModel {
  static canAct(): boolean {
    return true;
  }
  async archive() {}
}
class City extends Open {}
@Restrict
class Vault extends Open {}
@Restrict("create", "delete", "archive")
class Order extends Open {}

/** `@Restrict` on the tools and the resources of the MCP server, built from the operations of the domain */
@suite
class McpRestrictTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return { parameters: { ignoreBeans: true }, services: { DomainService: { type: "Webda/DomainService" } } };
  }

  /**
   * Register the models of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    for (const [name, model] of Object.entries({ City, Vault, Order })) {
      const schema: any = { type: "object", properties: { uuid: { type: "string" } } };
      app.getSchemas()[`WebdaDemo/${name}`] = schema;
      app.addModel(`WebdaDemo/${name}`, model, {
        Identifier: `WebdaDemo/${name}`,
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: { Input: schema },
        Actions: { archive: {} },
        ActionsAccess: true,
        Import: "",
        Plural: name === "City" ? "Cities" : `${name}s`,
        Reflection: {}
      } as any);
    }
  }

  @test
  toolsAndResources() {
    const operations = useInstanceStorage().operations;
    const tools = new ToolRegistry(name => useApplication().getSchema(name));
    tools.build(operations);
    const names = (pattern: RegExp) =>
      tools
        .list()
        .map(entry => entry.tool.name)
        .filter(name => pattern.test(name))
        .sort();
    assert.deepStrictEqual(names(/^Cit(y|ies)\./), [
      "Cities.Query",
      "City.Archive",
      "City.Create",
      "City.Delete",
      "City.Get",
      "City.Patch",
      "City.Update"
    ]);
    assert.deepStrictEqual(names(/^Vaults?\./), []);
    assert.deepStrictEqual(names(/^Orders?\./), ["Order.Get", "Order.Patch", "Order.Update", "Orders.Query"]);
    const resources = new ResourceRegistry(["*"]);
    resources.build(operations);
    const exposed = JSON.stringify(resources, (_key, value) => (value instanceof Map ? [...value] : value));
    assert.ok(exposed.includes("City"));
    assert.ok(!exposed.includes("Vault"));
  }
}
