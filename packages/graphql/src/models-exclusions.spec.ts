import { suite, test } from "@webda/test";
import {
  CoreModel,
  DomainService,
  listOperations,
  OperationIdTransport,
  type OperationsTransport,
  RESTOperationsTransport,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { GraphQLService } from "./graphql.service.js";

/** Everyone may do anything: only the lists of models stand between a caller and an operation */
class Note extends CoreModel {
  /** @returns true */
  static canAct(): boolean {
    return true;
  }
}
class Page extends Note {}
class Draft extends Note {}

/** What the `models` of a DomainService and of a GraphQLService exclude */
abstract class ModelsExclusionsTest extends WebdaApplicationTest {
  /** @returns the names of the domain services, in their order of start */
  abstract order(): string[];

  /** @returns the application configuration */
  getTestConfiguration(): any {
    const domains: any = {
      Domain: { type: "Webda/DomainService", models: ["!WebdaDemo/Page", "!WebdaDemo/Draft"] },
      GraphQL: { type: "Webda/GraphQLService", models: ["*", "!WebdaDemo/Note", "WebdaDemo/Draft"], exposeMe: false },
      Other: { type: "Webda/GraphQLService", url: "/other", exposeMe: false }
    };
    return {
      parameters: { ignoreBeans: true },
      services: {
        Rest: { type: "Webda/RESTOperationsTransport" },
        Ids: { type: "Webda/OperationIdTransport", url: "/operations" },
        ...Object.fromEntries(this.order().map(name => [name, domains[name]]))
      }
    };
  }

  /**
   * Register the models and the services of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app
      .addModda("Webda/DomainService", DomainService)
      .addModda("Webda/GraphQLService", GraphQLService)
      .addModda("Webda/RESTOperationsTransport", RESTOperationsTransport)
      .addModda("Webda/OperationIdTransport", OperationIdTransport);
    for (const [name, model] of Object.entries({ Note, Page, Draft })) {
      const schema: any = { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } };
      app.getSchemas()[`WebdaDemo/${name}`] = schema;
      app.addModel(`WebdaDemo/${name}`, model, {
        Identifier: `WebdaDemo/${name}`,
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: { Input: schema },
        Actions: {},
        Import: "",
        Plural: `${name}s`,
        Reflection: {}
      } as any);
    }
  }

  @test
  eachServiceServesItsModels() {
    const served = (has: (name: string) => boolean) => ["Note", "Page", "Draft"].filter(has);
    const fields = (service: string) => {
      const { schema } = useService<any>(service);
      const all = { ...schema.getQueryType().getFields(), ...schema.getMutationType().getFields() };
      return served(name => Object.keys(all).some(field => new RegExp(`${name}s?(Get|Query)?$`, "i").test(field)));
    };
    // Note is only excluded by GraphQL, Page by the domain, and GraphQL lists Draft that the domain excludes
    assert.deepStrictEqual(
      served(name => listOperations()[`${name}.Get`] !== undefined),
      ["Note", "Draft"]
    );
    for (const transport of ["Rest", "Ids"]) {
      const operations = useService<any>(transport) as OperationsTransport;
      assert.deepStrictEqual(
        served(name => operations.getOperations()[`${name}.Get`] !== undefined),
        ["Note", "Draft"],
        transport
      );
    }
    assert.deepStrictEqual(fields("GraphQL"), ["Draft"]);
    assert.deepStrictEqual(fields("Other"), ["Note"]);
  }
}

@suite
class DomainFirstTest extends ModelsExclusionsTest {
  /** @returns the names of the domain services, in their order of start */
  order() {
    return ["Domain", "GraphQL", "Other"];
  }
}

@suite
class GraphQLFirstTest extends ModelsExclusionsTest {
  /** @returns the names of the domain services, in their order of start */
  order() {
    return ["Other", "GraphQL", "Domain"];
  }
}

export { DomainFirstTest, GraphQLFirstTest };
