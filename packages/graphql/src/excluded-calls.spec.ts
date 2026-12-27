import { suite, test } from "@webda/test";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  registerOperation,
  registerRepository,
  Service,
  ServiceParameters,
  useCore,
  useInstanceStorage,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { graphql, parse, subscribe, validate } from "graphql";
import { GraphQLService } from "./graphql.service.js";

const calls: string[] = [];

/** Everyone may do anything: only the exclusions stand between a caller and an operation */
class Note extends CoreModel {
  /** @returns true */
  static canAct(): boolean {
    return true;
  }

  /** An action of an object */
  async publish() {
    calls.push("publish");
  }

  /** An action of an object */
  async archive() {
    calls.push("archive");
  }
}
/** A model linked to a note, and a user */
class Page extends Note {
  /** @returns the relation to the notes */
  get notes() {
    return { getQuery: (query: string) => query };
  }
}
class Account extends Note {}

/** The operations of a service */
class Desk extends Service {
  /** @returns this */
  resolve(): this {
    super.resolve();
    const definition = { service: this.getName(), input: "void", output: "void" };
    registerOperation("Desk.Open", { ...definition, method: "open" });
    registerOperation("Desk.Close", { ...definition, method: "close" });
    return this;
  }

  /** An operation */
  async open() {
    calls.push("open");
  }

  /** An operation */
  async close() {
    calls.push("close");
  }
}

const FIELDS: Record<string, string[]> = {
  "Notes.Query": [
    'query { Notes(query: "") { results { uuid } } }',
    'subscription { Notes(query: "") { results { uuid } } }',
    "subscription { NotesEvents { Updated } }",
    'subscription { Aggregate { Notes(query: "") { results { uuid } } } }',
    'query { Page(uuid: "one") { notes { results { uuid } } } }'
  ],
  "Note.Get": [
    'query { Note(uuid: "one") { uuid } }',
    'subscription { Note(uuid: "one") { uuid } }',
    'subscription { NoteEvents(uuid: "one") { Updated } }',
    'query { Page(uuid: "one") { note { uuid } } }'
  ],
  "Note.Create": ['mutation { createNote(Note: { uuid: "two" }) { uuid } }'],
  "Note.Update": ['mutation { updateNote(uuid: "one", Note: { name: "changed" }) { uuid } }'],
  "Note.Delete": ['mutation { deleteNote(uuid: "one") { success } }'],
  "Note.Publish": ['mutation { notePublish(uuid: "one") }'],
  "Desk.Open": ["mutation { deskOpen }"],
  "Auth.Me": ["query { Me { uuid } }", "subscription { Me { uuid } }", "subscription { MeEvents { Updated } }"]
};

/** What `exposeOperations` excludes is not in the schema, the fields of the models included */
@suite
class GraphQLExcludedCallsTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService" },
        Desk: { type: "WebdaTest/Desk" },
        GraphQL: { type: "Webda/GraphQLService", models: ["*"], userModel: "WebdaDemo/Account" }
      }
    };
  }

  /**
   * Register the models of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    (Desk as any).createConfiguration = (params: any) => new ServiceParameters().load(params);
    app.addModda("WebdaTest/Desk", Desk);
    app.addModda("Webda/GraphQLService", GraphQLService);
    for (const [name, model] of Object.entries({ Note, Page, Account })) {
      const properties: any = { uuid: { type: "string" }, name: { type: "string" } };
      const page = name === "Page";
      if (page) Object.assign(properties, { note: { type: "string" }, notes: { type: "object" } });
      const schema: any = { type: "object", properties };
      app.getSchemas()[`WebdaDemo/${name}`] = schema;
      app.addModel(`WebdaDemo/${name}`, model, {
        Identifier: `WebdaDemo/${name}`,
        Ancestors: [],
        Subclasses: [],
        Relations: page
          ? {
              links: [{ attribute: "note", model: "WebdaDemo/Note", type: "LINK" }],
              queries: [{ attribute: "notes", model: "WebdaDemo/Note", targetAttribute: "name" }]
            }
          : {},
        PrimaryKey: ["uuid"],
        Events: ["Updated"],
        Schemas: { Input: schema },
        Actions: { publish: {}, archive: {} },
        ActionsAccess: true,
        Import: "",
        Plural: `${name}s`,
        Reflection: {}
      } as any);
      model.registerSerializer(true, `GraphQLExcluded${name}`);
    }
  }

  /** @returns the service under test */
  get service(): any {
    return useService("GraphQL" as any);
  }

  /**
   * Call a field, as a client does
   * @param source - the document
   * @returns the errors of the document, or undefined
   */
  async call(source: string): Promise<string[] | undefined> {
    const context: any = await this.newContext();
    context.newSession();
    context.getSession().login("one", "one");
    context.getCurrentUser = () => Account.ref("one").get();
    const { schema } = this.service;
    const document = parse(source);
    const invalid = validate(schema, document);
    if (invalid.length) return invalid.map(error => error.message);
    if (!source.startsWith("subscription")) {
      const { errors } = await graphql({ schema, source, contextValue: context });
      return errors?.map(error => error.message);
    }
    const result: any = await subscribe({ schema, document, contextValue: context });
    await result.return?.();
    return result.errors?.map((error: Error) => error.message);
  }

  /**
   * Create the objects, and rebuild the schema
   * @param exposeOperations - the list of the service
   */
  async prepare(exposeOperations: string[]): Promise<void> {
    calls.length = 0;
    for (const model of [Note, Page, Account] as any[]) {
      registerRepository(model, new EventRepository(model, ["uuid"], new MemoryRepository(model, ["uuid"]) as any));
      await model.create({ uuid: "one", name: "one", note: "one" });
      (useCore().getModelStore(model) as any).authorizeClientEvent = () => true;
    }
    this.service.getParameters().exposeOperations = exposeOperations;
    this.service.generateSchema();
  }

  @test
  async eachKindOfField() {
    for (const [id, sources] of Object.entries(FIELDS)) {
      for (const source of sources) {
        await this.prepare(["*"]);
        assert.strictEqual(await this.call(source), undefined, `${id}: ${source}`);
        await this.prepare(["*", `!${id}`]);
        const errors = await this.call(source);
        assert.match(String(errors), /Cannot query field|must have a selection of subfields|must not have a selection/);
        assert.deepStrictEqual(calls, [], `${id}: ${source}`);
        assert.strictEqual(((await Note.ref("one").get()) as any).name, "one");
      }
    }
    assert.deepStrictEqual(
      Object.keys(FIELDS).filter(id => !useInstanceStorage().operations![id]),
      ["Auth.Me"]
    );
  }

  @test
  async theRestStays() {
    await this.prepare(["*", ...Object.keys(FIELDS).map(id => `!${id}`)]);
    assert.strictEqual(await this.call('mutation { noteArchive(uuid: "one") }'), undefined);
    assert.strictEqual(await this.call("mutation { deskClose }"), undefined);
    assert.strictEqual(await this.call('query { Pages(query: "") { results { uuid } } }'), undefined);
    assert.deepStrictEqual(calls, ["archive", "close"]);
    // The inclusions select the other operations only
    await this.prepare(["Desk.Close"]);
    assert.strictEqual(await this.call('query { Note(uuid: "one") { uuid } }'), undefined);
    assert.ok(await this.call('mutation { noteArchive(uuid: "one") }'));
    // The user can still be read, its subscriptions stand for the operation reading it
    await this.prepare(["*", "!Account.Get"]);
    assert.strictEqual(await this.call("query { Me { uuid } }"), undefined);
    assert.ok(await this.call("subscription { Me { uuid } }"));
    // Known ids for the check of the start, whatever is served
    const checked = this.service.getCheckedOperations();
    assert.ok(checked.some((c: any) => c.id === "Account.Get" && !c.previousId));
    assert.ok(checked.some((c: any) => c.id === "Accounts.Query" && c.previousId === "Account.Query"));
  }
}
