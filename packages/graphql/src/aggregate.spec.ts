import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  registerOperation,
  registerRepository,
  Service,
  Session,
  useApplication,
  useService,
  WebContext
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GraphQLString, parse, subscribe } from "graphql";
import { GraphQLService } from "./graphql.service.js";

/** Open to everybody, with an attribute its schema does not describe */
class Page extends CoreModel {
  title: string;
  internal?: string;
  static canAct(): boolean {
    return true;
  }
}
Page.registerSerializer(true, "GraphQLAggregatePage");

/** Streams values of any type */
class StreamService extends Service {
  async *any() {
    yield { own: true };
  }
}

const SCHEMA: any = { type: "object", properties: { uuid: { type: "string" }, title: { type: "string" } } };

/** Each field of the Aggregate subscription only sends the value of its own subscription */
@suite
class GraphQLAggregateTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Stream: { type: "Webda/StreamService" },
        GraphQL: { type: "Webda/GraphQLService", exposeMe: false }
      }
    };
  }

  /**
   * Register the model and the services of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService).addModda("Webda/StreamService", StreamService);
    app.getSchemas()["WebdaDemo/Page"] = SCHEMA;
    app.addModel("WebdaDemo/Page", Page, {
      Identifier: "WebdaDemo/Page",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: SCHEMA },
      Actions: {},
      Import: "",
      Plural: "Pages",
      Reflection: {}
    } as any);
  }

  /**
   * First complete value of a subscription
   * @param source - the document
   * @returns the data of the first event carrying the page and the list
   */
  async first(source: string): Promise<any> {
    const contextValue = await this.newContext<WebContext>();
    contextValue.setSession(new Session());
    const schema = (useService("GraphQL" as any) as unknown as GraphQLService).schema;
    const events = (await subscribe({ schema, document: parse(source), contextValue })) as AsyncGenerator<any>;
    try {
      for await (const { data, errors } of events) {
        assert.strictEqual(errors, undefined);
        if (data.Aggregate?.Page && data.Aggregate.Pages) return JSON.parse(JSON.stringify(data.Aggregate));
      }
    } finally {
      await events.return?.(undefined);
    }
  }

  @test
  async fieldsOnlySendTheirOwnValue() {
    registerRepository(Page, new EventRepository(Page, ["uuid"], new MemoryRepository(Page, ["uuid"])) as any);
    await Page.create({ uuid: "p1", title: "one", internal: "never sent" } as any);
    useApplication().getSchemas()["Stream.Chunk"] = <any>{ type: "object", "x-webda-stream": true };
    registerOperation("Stream.Any", {
      service: "Stream",
      method: "any",
      input: "void",
      output: "Stream.Chunk"
    } as any);
    const service = useService("GraphQL" as any) as unknown as GraphQLService;
    // A field another service adds, with a resolver of its own
    const received: any[] = [];
    const contributed = async function* contributed() {
      yield { custom: "raw" };
    };
    service.once("Webda.GraphQL.Schema" as any, ({ subscription }: any) => {
      subscription.custom = {
        type: GraphQLString,
        subscribe: contributed,
        resolve: (source: any) => {
          received.push(source);
          return source.custom?.toUpperCase();
        }
      };
    });
    service.generateSchema();
    const aggregate = await this.first(
      `subscription { Aggregate { Page(uuid: "p1") { title } streamAny custom Pages { results { title } } } }`
    );
    assert.deepStrictEqual(aggregate.Page, { title: "one" });
    assert.deepStrictEqual(aggregate.streamAny, {});
    assert.deepStrictEqual(aggregate.Pages, { results: [{ title: "one" }] });
    // A resolver of another service still runs, on the value of its own subscription
    assert.ok(received.length > 0);
    for (const source of received) assert.deepStrictEqual(Object.keys(source), ["custom"]);
    assert.ok(!JSON.stringify(aggregate).includes("never sent"));
  }
}
