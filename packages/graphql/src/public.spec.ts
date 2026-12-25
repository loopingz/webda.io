import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  registerRepository,
  Service,
  Session,
  useContext,
  useCore,
  useService,
  WebContext
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { graphql, GraphQLString } from "graphql";
import { GraphQLService } from "./graphql.service.js";
import { AnyScalarType } from "./types/any.js";
import { publicCopy } from "./operations.js";
import { hidesAttributes, publicEvent } from "./public.js";

/** Everyone may do anything: only the public form of the objects protects their attributes */
class Open extends CoreModel {
  name: string;
  secret?: string;
  static canAct(): boolean {
    return true;
  }
}

/** Its public form depends on the caller: only alice reads `secret` */
class Note extends Open {
  /** Number of public forms built */
  static forms = 0;
  payload?: any;
  createdOn?: Date;
  book?: string;
  hiddenBook?: string;
  aliasBook?: string;
  books?: string[];
  toDTO(): any {
    Note.forms++;
    if (this.name === "broken") {
      throw new Error("public form failed");
    }
    const { secret, hiddenBook: _hiddenBook, ...dto } = super.toDTO() as any;
    return {
      ...dto,
      aliasBook: "b2",
      ...(useContext().getCurrentUserId() === "alice" ? { secret } : {})
    };
  }
}

/** Inherits the rule of its parent */
class SubNote extends Note {}

/** Hides nothing itself */
class Book extends Open {
  /** @returns the notes of the book (a 1:n relation) */
  get notes() {
    return { getQuery: (query: string) => query };
  }
}

/** Hides nothing itself, but one of its subclasses does */
class Shelf extends Open {}

/** Has no public form at all */
class Silent extends Open {
  toDTO(): any {
    return undefined;
  }
}

/** Hides an attribute in its JSON form */
class Coded extends Open {
  toJSON(): any {
    const { secret: _secret, ...json } = this as any;
    return json;
  }
}

/** Holds a server-only attribute below an attribute of any type */
class Account extends Open {
  auth?: any;
  book?: string;
}

const str = { type: "string" };
const SERVER_ONLY = {
  type: "object",
  properties: { auth: { type: "object", properties: { hash: { type: "string", serverOnly: true } } } }
};
const MODELS: Record<string, { model: any; properties?: any; relations?: any; schemas?: any; subclasses?: any[] }> = {
  Note: {
    model: Note,
    properties: {
      payload: {},
      createdOn: { type: "string", format: "date-time" },
      "display-name": str,
      book: str,
      hiddenBook: str,
      aliasBook: str,
      books: { type: "array", items: str }
    },
    relations: {
      links: [
        { attribute: "book", model: "WebdaDemo/Book", type: "LINK" },
        { attribute: "hiddenBook", model: "WebdaDemo/Book", type: "LINK" },
        { attribute: "aliasBook", model: "WebdaDemo/Book", type: "LINK" },
        { attribute: "books", model: "WebdaDemo/Book", type: "LINKS_ARRAY" }
      ]
    },
    subclasses: [SubNote]
  },
  SubNote: { model: SubNote },
  Book: {
    model: Book,
    relations: { queries: [{ attribute: "notes", model: "WebdaDemo/Note", targetAttribute: "book" }] }
  },
  Shelf: { model: Shelf, subclasses: [SubNote] },
  Silent: { model: Silent },
  Coded: { model: Coded },
  Account: {
    model: Account,
    properties: { auth: {}, book: str },
    relations: { links: [{ attribute: "book", model: "WebdaDemo/Book", type: "LINK" }] },
    schemas: { ServerOnly: SERVER_ONLY }
  }
};
for (const { model } of Object.values(MODELS)) {
  model.registerSerializer(true, `GraphQLPublic${model.name}`);
}

/** A service whose events hold models */
class FeedService extends Service {
  getClientEvents() {
    return ["note", "item"];
  }
  authorizeClientEvent() {
    return true;
  }
}

/**
 * Read an iterator, keeping a read that received nothing for the next call
 * @param iterator - the subscription iterator
 * @returns a reader giving the next value, "nothing" when none comes
 */
function reader(iterator: AsyncIterator<any>): () => Promise<any> {
  let pending: Promise<any> | undefined;
  return async () => {
    pending ??= iterator.next().then(result => result.value);
    const value = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("nothing"), 100))]);
    if (value !== "nothing") pending = undefined;
    return value;
  };
}

/** What GraphQL sends of a model is its public form, built as the caller */
@suite
class GraphQLPublicFormTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService" },
        Feed: { type: "Webda/FeedService" },
        GraphQL: { type: "Webda/GraphQLService", userModel: "WebdaDemo/Note", maxOperationsPerRequest: 100 }
      }
    };
  }

  /**
   * Register the models of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService).addModda("Webda/FeedService", FeedService);
    for (const [name, definition] of Object.entries(MODELS)) {
      const schema: any = {
        type: "object",
        properties: { uuid: str, name: str, secret: str, ...definition.properties }
      };
      const id = `WebdaDemo/${name}`;
      app.getSchemas()[id] = schema;
      app.addModel(id, definition.model, {
        Identifier: id,
        Ancestors: [],
        Subclasses: definition.subclasses ?? [],
        Relations: definition.relations ?? {},
        PrimaryKey: ["uuid"],
        Events: ["Created", "Updated", "Patched", "PartialUpdated"],
        Schemas: { Input: schema, ...definition.schemas },
        Actions: {},
        Import: "",
        Plural: `${name}s`,
        Reflection: {}
      } as any);
    }
  }

  /** Start from the same objects */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    for (const { model } of Object.values(MODELS)) {
      registerRepository(model, new EventRepository(model, ["uuid"], new MemoryRepository(model, ["uuid"])) as any);
    }
    await Book.create({ uuid: "b1", name: "one", secret: "visible" } as any);
    await Book.create({ uuid: "b2", name: "two" } as any);
    await Note.create({
      uuid: "n1",
      name: "note",
      secret: "hidden",
      "display-name": "Note",
      createdOn: new Date(0),
      book: "b1",
      hiddenBook: "b1",
      aliasBook: "b1",
      books: ["b1", "b2"]
    } as any);
  }

  /** @returns the service under test */
  get service(): GraphQLService {
    return useService("GraphQL" as any) as unknown as GraphQLService;
  }

  /**
   * A request context
   * @param userId - the caller
   * @returns the context
   */
  async as(userId?: string): Promise<WebContext> {
    const context = await this.newContext<WebContext>(undefined as any);
    context.setSession(Object.assign(new Session(), { userId }));
    return context;
  }

  /**
   * Run a request as a caller
   * @param source - the document
   * @param userId - the caller
   * @returns the data and the error messages
   */
  async run(source: string, userId?: string): Promise<any> {
    const res = await graphql({ schema: this.service.schema, source, contextValue: await this.as(userId) });
    return JSON.parse(JSON.stringify({ data: res.data, errors: res.errors?.map(error => error.message) }));
  }

  @test
  async anObjectIsReadThroughItsPublicForm() {
    const source = `{ Note(uuid: "n1") { name secret createdOn displayName } Notes { results { uuid secret } } }`;
    const expected = (secret: string | null) => ({
      data: {
        Note: { name: "note", secret, createdOn: "1970-01-01T00:00:00.000Z", displayName: "Note" },
        Notes: { results: [{ uuid: "n1", secret }] }
      }
    });
    Note.forms = 0;
    assert.deepStrictEqual(await this.run(source), expected(null));
    // Built once per object of the answer, whatever the number of fields
    assert.strictEqual(Note.forms, 2);
    assert.deepStrictEqual(await this.run(source, "alice"), expected("hidden"));
    // Two callers at the same time
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => this.run(source, i % 2 ? "alice" : undefined))
    );
    answers.forEach((answer, i) => assert.deepStrictEqual(answer, expected(i % 2 ? "hidden" : null)));
  }

  @test
  async everyWayToReachAnObject() {
    // Over a relation, through a subclass, as the result of a mutation, as the current user
    assert.deepStrictEqual((await this.run(`{ Book(uuid: "b1") { secret notes { results { secret } } } }`)).data, {
      Book: { secret: "visible", notes: { results: [{ secret: null }] } }
    });
    await SubNote.create({ uuid: "s1", name: "sub", secret: "hidden" } as any);
    assert.deepStrictEqual((await this.run(`{ SubNote(uuid: "s1") { name secret } }`)).data, {
      SubNote: { name: "sub", secret: null }
    });
    assert.deepStrictEqual(
      (await this.run(`mutation { updateNote(uuid: "n1", Note: { name: "new", secret: "written" }) { name secret } }`))
        .data,
      { updateNote: { name: "new", secret: null } }
    );
    assert.strictEqual((await Note.ref("n1").get()).secret, "written");
    const contextValue: any = await this.as();
    contextValue.getCurrentUser = () => Note.ref("n1").get();
    const me = await graphql({ schema: this.service.schema, source: "{ Me { name secret } }", contextValue });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(me)), { data: { Me: { name: "new", secret: null } } });
  }

  @test
  async relationsFollowThePublicForm() {
    const source = `{ Note(uuid: "n1") {
      book { name } hiddenBook { name } aliasBook { name } books(filter: "name = 'two'") { name }
    } }`;
    assert.deepStrictEqual(await this.run(source), {
      data: { Note: { book: { name: "one" }, hiddenBook: null, aliasBook: { name: "two" }, books: [{ name: "two" }] } }
    });
  }

  @test
  async otherPublicForms() {
    await Silent.create({ uuid: "s1", name: "silent" } as any);
    assert.deepStrictEqual(await this.run(`{ Silent(uuid: "s1") { name } }`), { data: { Silent: { name: null } } });
    await Coded.create({ uuid: "c1", name: "coded" } as any);
    const coded = await Coded.ref("c1").get();
    coded.secret = "hidden";
    const contextValue = await this.as();
    const type: any = this.service.schema.getType("Coded");
    const info: any = { path: { key: "secret", prev: { key: "Coded" } }, fieldName: "secret" };
    assert.strictEqual(type.getFields().secret.resolve(coded, {}, contextValue, info), undefined);
    // A failing public form fails the fields, it does not fall back on the object
    await Note.create({ uuid: "n2", name: "broken", secret: "hidden" } as any);
    assert.deepStrictEqual(await this.run(`{ Note(uuid: "n2") { secret } }`), {
      data: { Note: { secret: null } },
      errors: ["public form failed"]
    });
    // A server-only attribute below an attribute of any type; the relations are still followed
    await Account.create({ uuid: "a1", name: "a", auth: { hash: "hidden", kind: "k" }, book: "b1" } as any);
    assert.deepStrictEqual(await this.run(`{ Account(uuid: "a1") { auth book { name } } }`), {
      data: { Account: { auth: { kind: "k" }, book: { name: "one" } } }
    });
  }

  @test
  async modelsInAnObjectScalar() {
    const note = await Note.ref("n1").get();
    this.service.once("Webda.GraphQL.Schema" as any, ({ rootFields }: any) => {
      rootFields.customNote = { type: AnyScalarType, resolve: () => ({ list: [note] }) };
      rootFields.customName = { type: GraphQLString, resolve: () => "custom" };
    });
    this.service.generateSchema();
    try {
      const { data } = await this.run(`{ customNote customName }`);
      assert.strictEqual(data.customName, "custom");
      assert.strictEqual(data.customNote.list[0].name, "note");
      assert.ok(!JSON.stringify(data).includes("hidden"), JSON.stringify(data));
    } finally {
      this.service.generateSchema();
    }
  }

  @test
  async modelEvents() {
    for (const model of [Note, Shelf, Account, Book]) {
      (useCore().getModelStore(model as any) as any).authorizeClientEvent = () => true;
    }
    const events = ["Created", "Updated", "Patched", "PartialUpdated"];
    const [anonymous, alice] = [await this.as(), await this.as("alice")];
    /**
     * Emit an event and give what the subscribers receive
     * @param model - the model
     * @param uuid - the key
     * @param event - the event
     * @param payload - its payload
     * @returns the payload received by an anonymous caller and by alice
     */
    const emit = async (model: any, uuid: string, event: string, payload: any): Promise<any[]> => {
      const iterators = await Promise.all(
        [anonymous, alice].flatMap(context =>
          [null, uuid].map(key => this.service.registerAsyncEventIterator(model, key, events, context, "Events"))
        )
      );
      const readers = iterators.map(reader);
      for (const next of readers) await next();
      const answers = readers.map(next => next());
      await new Promise(resolve => setImmediate(resolve));
      await model.getRepository().emit(event, { object_id: uuid, ...payload });
      const received = (await Promise.all(answers)).map(value => (value === "nothing" ? value : value.Events[event]));
      // A read that received nothing is still pending: the iterator cannot be waited for
      for (const iterator of iterators) void iterator.return?.(undefined);
      // Class-wide or on one object: the same payload
      assert.deepStrictEqual(received[0], received[1]);
      assert.deepStrictEqual(received[2], received[3]);
      return [received[0], received[2]];
    };
    const note = await Note.ref("n1").get();
    // The object in the form of the subscriber, without the raw data of the write
    const [hidden, visible] = await emit(Note, "n1", "Patched", { object: note, patch: { secret: "hidden" } });
    assert.deepStrictEqual(Object.keys(hidden).sort(), ["object", "object_id"]);
    assert.strictEqual(hidden.object.name, "note");
    assert.strictEqual(hidden.object.secret, undefined);
    assert.strictEqual(visible.object.secret, "hidden");
    assert.deepStrictEqual(
      await emit(Note, "n1", "PartialUpdated", { partial_update: { remove_attribute: { condition: "hidden" } } }),
      [{ object_id: "n1" }, { object_id: "n1" }]
    );
    assert.deepStrictEqual(await emit(Note, "n1", "Updated", { object: { name: "note", secret: "hidden" } }), [
      { object_id: "n1" },
      { object_id: "n1" }
    ]);
    // A model whose subclass hides attributes, one with a server-only attribute
    await Shelf.create({ uuid: "s1", name: "shelf" } as any);
    await Account.create({ uuid: "a1", name: "a" } as any);
    for (const [model, uuid] of [
      [Shelf, "s1"],
      [Account, "a1"]
    ] as [any, string][]) {
      assert.deepStrictEqual(await emit(model, uuid, "Patched", { patch: { auth: { hash: "hidden" } } }), [
        { object_id: uuid },
        { object_id: uuid }
      ]);
    }
    // An object of a class the model does not know of
    const foreign: any = publicEvent({ object: note, patch: { secret: "hidden" } }, Book, anonymous);
    assert.deepStrictEqual([foreign.object.name, foreign.object.secret, foreign.patch], ["note", undefined, undefined]);
    // A model without known subclasses
    const plain: any = { prototype: Book.prototype, Metadata: {} };
    assert.deepStrictEqual(publicEvent({ patch: { name: "x" } }, plain, anonymous), { patch: { name: "x" } });
    // Nothing is hidden: nothing is left out
    assert.deepStrictEqual((await emit(Book, "b1", "Patched", { patch: { secret: "visible" } }))[0], {
      object_id: "b1",
      patch: { secret: "visible" }
    });
    // A failing public form drops the event
    const broken = Object.assign(new Note(), { uuid: "n1", name: "broken" });
    assert.deepStrictEqual(await emit(Note, "n1", "Updated", { object: broken }), ["nothing", "nothing"]);
  }

  @test
  async serviceEvents() {
    const feed: any = useService("Feed" as any);
    const note = await Note.ref("n1").get();
    const field = this.service.schema.getSubscriptionType()!.getFields()["FeedEvents"];
    const selection = ["note", "item"].map(value => ({ kind: "Field", name: { value } }));
    const info: any = { fieldNodes: [{ selectionSet: { selections: selection } }] };
    const [anonymous, alice] = await Promise.all(
      [await this.as(), await this.as("alice")].map(async context =>
        reader((await field.subscribe!(undefined, {}, context, info)) as AsyncIterator<any>)
      )
    );
    const receive = async (event: string, payload?: any) => {
      const answers = [anonymous(), alice()];
      await new Promise(resolve => setImmediate(resolve));
      feed.emit(event, payload);
      return (await Promise.all(answers)).map(value => value.FeedEvents ?? value);
    };
    // The first values are the empty initial ones
    assert.deepStrictEqual([await anonymous(), await alice()], [{ FeedEvents: {} }, { FeedEvents: {} }]);
    const held = await receive("note", { note, notes: [note] });
    assert.deepStrictEqual(
      held.map(value => [value.note.name, value.note.secret, value.notes[0].secret]),
      [
        ["note", undefined, undefined],
        ["note", "hidden", "hidden"]
      ]
    );
    // The event is the model itself
    assert.deepStrictEqual(
      (await receive("item", note)).map(value => value.secret),
      [undefined, "hidden"]
    );
    // Without payload, or with a failing public form, nothing is sent
    assert.deepStrictEqual(await receive("note"), ["nothing", "nothing"]);
    const broken = Object.assign(new Note(), { name: "broken" });
    assert.deepStrictEqual(await receive("note", { note: broken }), ["nothing", "nothing"]);
  }

  @test
  async copies() {
    const note = await Note.ref("n1").get();
    const [anonymous, alice] = [await this.as(), await this.as("alice")];
    assert.strictEqual(publicCopy(undefined, anonymous), null);
    assert.strictEqual((publicCopy([note], anonymous) as any)[0].secret, undefined);
    assert.strictEqual((publicCopy([note], alice) as any)[0].secret, "hidden");
  }

  @test
  hidingModels() {
    assert.deepStrictEqual(
      [
        new Note(),
        new SubNote(),
        new Silent(),
        new Coded(),
        new Account(),
        new Book(),
        new Shelf(),
        {},
        null,
        "text"
      ].map(hidesAttributes),
      [true, true, true, true, true, false, false, false, false, false]
    );
  }
}
