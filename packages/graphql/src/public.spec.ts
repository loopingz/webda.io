import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  registerOperation,
  registerRepository,
  runWithContext,
  Service,
  Session,
  useApplication,
  useContext,
  useCore,
  useService,
  WebContext
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { graphql, GraphQLList, GraphQLNonNull, GraphQLObjectType, parse, subscribe } from "graphql";
import { GraphQLService } from "./graphql.service.js";
import { AnyScalarType } from "./types/any.js";
import { referenceKey } from "./mutations.js";
import { publicCopy, publicCopyAsync } from "./operations.js";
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
  /** Whether the public forms are built asynchronously: the class has a `toDTOAsync()` */
  static set slow(enabled: boolean) {
    if (enabled) {
      (this.prototype as any).toDTOAsync = async function slow(this: Note) {
        await new Promise(resolve => setImmediate(resolve));
        return this.toDTO();
      };
    } else {
      delete (this.prototype as any).toDTOAsync;
    }
  }
  toDTO(): any {
    Note.forms++;
    const build = () => {
      if (this.name === "broken") {
        throw new Error("public form failed");
      }
      if (this.name === "silent") {
        return undefined;
      }
      const { secret, hiddenBook: _hiddenBook, ...dto } = super.toDTO() as any;
      return {
        ...dto,
        aliasBook: "b2",
        ...(useContext().getCurrentUserId() === "alice" ? { secret } : {})
      };
    };
    return build();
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

/** Holds copies of attributes of its targets */
class Holder extends Open {
  notes?: any[];
  noteMap?: any[];
  any?: any[];
}

/** Readable by alice only */
class Diary extends Open {
  static canAct(context?: any): boolean {
    return context.getCurrentUserId() === "alice";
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
  Diary: { model: Diary },
  Holder: {
    model: Holder,
    properties: {
      notes: { type: "array", items: { type: "object" } },
      diaries: { type: "array", items: { type: "object" } },
      noteMap: { type: "array", items: { type: "object" } },
      diaryMap: { type: "array", items: { type: "object" } },
      any: { type: "array", items: { type: "object", properties: { secret: str } } }
    },
    relations: {
      links: [
        { attribute: "notes", model: "WebdaDemo/Note", type: "LINKS_ARRAY" },
        { attribute: "diaries", model: "WebdaDemo/Diary", type: "LINKS_ARRAY" }
      ],
      maps: [
        { attribute: "noteMap", model: "WebdaDemo/Note" },
        { attribute: "diaryMap", model: "WebdaDemo/Diary" }
      ],
      polymorphicLinks: [{ attribute: "any", models: ["WebdaDemo/Note", "WebdaDemo/Diary"] }]
    }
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
  /** @yields a chunk of any type */
  async *any() {
    yield { own: true };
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
        Schemas: { Input: schema, Output: schema, ...definition.schemas },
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
  async asynchronousPublicForms() {
    Note.slow = true;
    try {
      const source = `{ Note(uuid: "n1") { name secret book { name } hiddenBook { name } aliasBook { name } } }`;
      const expected = (secret: string | null) => ({
        data: { Note: { name: "note", secret, book: { name: "one" }, hiddenBook: null, aliasBook: { name: "two" } } }
      });
      Note.forms = 0;
      assert.deepStrictEqual(await this.run(source), expected(null));
      // Awaited once per object of the answer, as the caller
      assert.strictEqual(Note.forms, 1);
      assert.deepStrictEqual(await this.run(source, "alice"), expected("hidden"));
      // Rejected, or without public form
      await Note.create({ uuid: "n2", name: "broken", secret: "hidden" } as any);
      await Note.create({ uuid: "n3", name: "silent", secret: "hidden" } as any);
      assert.deepStrictEqual(await this.run(`{ Note(uuid: "n2") { secret } }`), {
        data: { Note: { secret: null } },
        errors: ["Internal server error"]
      });
      assert.deepStrictEqual(await this.run(`{ Note(uuid: "n3") { name secret } }`), {
        data: { Note: { name: null, secret: null } }
      });
    } finally {
      Note.slow = false;
    }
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
  async storedCopiesOfATargetAreNotSent() {
    await Diary.create({ uuid: "d1", name: "diary", secret: "private" } as any);
    const copy = { uuid: "n1", name: "old", secret: "hidden" };
    const refused = { uuid: "d1", name: "diary", secret: "private" };
    await Holder.create({
      uuid: "h1",
      name: "holder",
      notes: [copy, { uuid: "gone", secret: "hidden" }],
      diaries: [refused],
      noteMap: [copy],
      diaryMap: [refused],
      any: [
        { model: "WebdaDemo/Note", key: "n1" },
        { model: "WebdaDemo/Diary", key: "d1" }
      ]
    } as any);
    const lists = `{ Holder(uuid: "h1") {
      notes { uuid name secret } noteMap { uuid name secret } diaries { uuid secret } diaryMap { uuid }
    } }`;
    const note = (secret: string | null) => ({ uuid: "n1", name: "note", secret });
    // The target is read, as the caller: the copy only gives its key, a refused or missing target is left out
    assert.deepStrictEqual(await this.run(lists), {
      data: { Holder: { notes: [note(null)], noteMap: [note(null)], diaries: [], diaryMap: [] } }
    });
    assert.deepStrictEqual(await this.run(lists, "alice"), {
      data: {
        Holder: {
          notes: [note("hidden")],
          noteMap: [note("hidden")],
          diaries: [{ uuid: "d1", secret: "private" }],
          diaryMap: [{ uuid: "d1" }]
        }
      }
    });
    // The filter is evaluated on the target too, not on the copy
    assert.deepStrictEqual(
      (await this.run(`{ Holder(uuid: "h1") { notes(filter: "name = 'old'") { uuid } } }`)).data.Holder.notes,
      []
    );
    const polymorphic = `{ Holder(uuid: "h1") { any { key target { ... on Note { secret } ... on Diary { secret } } } } }`;
    assert.deepStrictEqual(await this.run(polymorphic), {
      data: {
        Holder: {
          any: [
            { key: "n1", target: { secret: null } },
            { key: "d1", target: null }
          ]
        }
      },
      errors: ["Object not found"]
    });
    assert.deepStrictEqual((await this.run(polymorphic, "alice")).data.Holder.any, [
      { key: "n1", target: { secret: "hidden" } },
      { key: "d1", target: { secret: "private" } }
    ]);
  }

  @test
  keysOfARelation() {
    const slug = { Metadata: { PrimaryKey: ["slug"] } };
    const pair = { Metadata: { PrimaryKey: ["a", "b"] } };
    assert.strictEqual(referenceKey("k", slug), "k");
    assert.strictEqual(referenceKey(null, slug), "");
    assert.strictEqual(referenceKey({ slug: "k", title: "t" }, slug), "k");
    assert.strictEqual(referenceKey({ uuid: "k" }, slug), "k");
    assert.strictEqual(referenceKey({ title: "t" }, slug), "");
    assert.strictEqual(referenceKey({ getPrimaryKey: () => "k" }, slug), "k");
    assert.deepStrictEqual(referenceKey({ a: "1", b: "2", c: "3" }, pair), { a: "1", b: "2" });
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
      errors: ["Internal server error"]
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
    const broken = Object.assign(new Note(), { name: "broken" });
    // A type kept by the service that adds it: it is part of every schema generated
    const shared = new GraphQLObjectType({
      name: "SharedNotes",
      fields: { list: { type: new GraphQLList(AnyScalarType) } }
    });
    const add = ({ rootFields }: any) => {
      rootFields.customNote = { type: AnyScalarType, resolve: async () => ({ list: [note] }) };
      rootFields.customBroken = { type: AnyScalarType, resolve: () => broken };
      rootFields.customShared = { type: shared, resolve: () => ({ list: [note] }) };
    };
    this.service.on("Webda.GraphQL.Schema" as any, add);
    try {
      this.service.generateSchema();
      const { resolve } = shared.getFields().list;
      this.service.generateSchema();
      assert.strictEqual(shared.getFields().list.resolve, resolve);
      const source = "{ customNote customShared { list } }";
      const secrets = ({ data }: any) => [data.customNote.list[0].secret, data.customShared.list[0].secret];
      // The caller of the request decides, whatever the context it is executed in
      const [anonymous, alice] = [await this.as(), await this.as("alice")];
      assert.deepStrictEqual(secrets(await runWithContext(alice, () => this.run(source))), [undefined, undefined]);
      assert.deepStrictEqual(secrets(await runWithContext(anonymous, () => this.run(source, "alice"))), [
        "hidden",
        "hidden"
      ]);
      assert.deepStrictEqual(await this.run("{ customBroken }"), {
        data: { customBroken: null },
        errors: ["Internal server error"]
      });
    } finally {
      this.service.removeListener("Webda.GraphQL.Schema" as any, add);
      this.service.generateSchema();
    }
  }

  @test
  async nothingUnconvertedReachesTheObjectScalar() {
    const note = await Note.ref("n1").get();
    const holder = { note };
    const loop: any = { name: "loop" };
    loop.self = loop;
    /** Holds a model, without a JSON form of its own */
    class Wrapper {
      note = Promise.resolve(note);
    }
    async function* stream() {
      yield note;
      yield Promise.resolve({ note });
    }
    const values: Record<string, () => any> = {
      promise: () => ({ note: Promise.resolve(note) }),
      nested: () => ({ a: [Promise.resolve({ b: Promise.resolve([Promise.resolve(note)]) })] }),
      twice: () => [holder, holder],
      instance: () => new Wrapper(),
      encoded: () => ({ toJSON: () => ({ note, toJSON: () => assert.fail("read once") }) }),
      thenable: () => ({ value: { then: (done: any) => done(note) } }),
      kept: () => ({ date: new Date(0), bytes: Buffer.from("a"), count: 1, none: null, off: undefined })
    };
    const refused: Record<string, () => any> = {
      stream: () => ({ stream: stream() }),
      rejected: () => ({ note: Promise.reject(new Error("private detail")) }),
      loop: () => loop
    };
    const lists: Record<string, () => any> = {
      promises: () => [Promise.resolve(note), note, { note }],
      set: () => new Set([note]),
      iterated: stream,
      notAList: () => holder,
      text: () => "abc",
      noList: () => null
    };
    const add = ({ rootFields }: any) => {
      for (const [name, resolve] of Object.entries({ ...values, ...refused })) {
        rootFields[name] = { type: AnyScalarType, resolve };
      }
      for (const [name, resolve] of Object.entries(lists)) {
        rootFields[name] = { type: new GraphQLList(AnyScalarType), resolve };
      }
      rootFields.matrix = {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLList(AnyScalarType))),
        resolve: () => [Promise.resolve([Promise.resolve(note)]), new Set([note])]
      };
      rootFields.partial = {
        type: new GraphQLList(AnyScalarType),
        resolve: () => [note, Promise.reject(new Error("item failed"))]
      };
    };
    this.service.on("Webda.GraphQL.Schema" as any, add);
    try {
      this.service.generateSchema();
      const read = async (names: string[], userId?: string) => this.run(`{ ${names.join(" ")} }`, userId);
      const names = [
        ...Object.keys(values),
        ...Object.keys(lists).filter(name => !["notAList", "text"].includes(name)),
        "matrix"
      ];
      const { data, errors } = await read(names);
      assert.strictEqual(errors, undefined);
      assert.ok(!JSON.stringify(data).includes("hidden"));
      const dto = data.promise.note;
      assert.strictEqual(dto.name, "note");
      assert.deepStrictEqual(data, {
        promise: { note: dto },
        nested: { a: [{ b: [dto] }] },
        twice: [{ note: dto }, { note: dto }],
        instance: { note: dto },
        encoded: { note: dto },
        thenable: { value: dto },
        kept: { date: "1970-01-01T00:00:00.000Z", bytes: { type: "Buffer", data: [97] }, count: 1, none: null },
        promises: [dto, dto, { note: dto }],
        set: [dto],
        iterated: [dto, { note: dto }],
        noList: null,
        matrix: [[dto], [dto]]
      });
      // Converted as the caller, whatever was awaited
      const visible = (await read(["nested", "iterated", "matrix"], "alice")).data;
      assert.deepStrictEqual(
        [visible.nested.a[0].b[0], visible.iterated[1].note, visible.matrix[0][0]].map(value => value.secret),
        ["hidden", "hidden", "hidden"]
      );
      // What cannot be read safely is an error, without its details
      for (const name of Object.keys(refused)) {
        assert.deepStrictEqual(await read([name]), { data: { [name]: null }, errors: ["Internal server error"] });
      }
      for (const name of ["notAList", "text"]) {
        const wrong = await read([name]);
        assert.strictEqual(wrong.data[name], null);
        assert.match(wrong.errors[0], /Expected Iterable/);
      }
      // An item that fails does not fail the others
      assert.deepStrictEqual(await read(["partial"]), { data: { partial: [dto, null] }, errors: ["item failed"] });
    } finally {
      this.service.removeListener("Webda.GraphQL.Schema" as any, add);
      this.service.generateSchema();
    }
  }

  @test
  async aStreamedOperationInTheAggregateSubscription() {
    useApplication().getSchemas()["Feed.Chunk"] = <any>{ type: "object", "x-webda-stream": true };
    registerOperation("Feed.Any", { service: "Feed", method: "any", input: "void", output: "Feed.Chunk" } as any);
    this.service.generateSchema();
    const events = (await subscribe({
      schema: this.service.schema,
      document: parse(`subscription { Aggregate { feedAny Book(uuid: "b1") { name } } }`),
      contextValue: await this.as()
    })) as AsyncGenerator<any>;
    try {
      // The other fields are not failed by the stream, which is not merged
      for await (const { data, errors } of events) {
        assert.strictEqual(errors, undefined);
        assert.strictEqual(typeof data.Aggregate.feedAny, "object");
        assert.notStrictEqual(data.Aggregate.feedAny, null);
        if (data.Aggregate.Book) {
          assert.strictEqual(data.Aggregate.Book.name, "one");
          break;
        }
      }
    } finally {
      await events.return?.(undefined);
    }
  }

  @test
  async rawDataKeepsTheDeclaredAttributes() {
    const context = await this.as();
    const patch = {
      name: "new",
      auth: { hash: "hidden", kind: "k" },
      "auth.hash": "hidden",
      "auth.kind": "k",
      undeclared: "hidden",
      constructor: "hidden"
    };
    const cleaned = { name: "new", auth: { kind: "k" } };
    assert.deepStrictEqual(await publicEvent({ object: patch, previous: patch, patch }, Account, context), {
      object: cleaned,
      previous: cleaned,
      patch: cleaned
    });
    // The write of one attribute by its path
    (useCore().getModelStore(Account as any) as any).authorizeClientEvent = () => true;
    await Account.create({ uuid: "a1", name: "a" } as any);
    const next = reader(
      await this.service.registerAsyncEventIterator(Account as any, "a1", ["Patched"], context, "Events")
    );
    await next();
    const answer = next();
    await new Promise(resolve => setImmediate(resolve));
    await (Account as any).getRepository().setAttribute("a1", "auth.hash", "hidden");
    assert.deepStrictEqual((await answer).Events.Patched.patch, {});
    // A model whose attributes are unknown: nothing is sent
    const unknown: any = { prototype: Account.prototype, Metadata: { Schemas: { ServerOnly: SERVER_ONLY } } };
    assert.deepStrictEqual(await publicEvent({ patch }, unknown, context), { patch: {} });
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
    assert.deepStrictEqual(
      await emit(Note, "n1", "Updated", { object: { secret: "hidden" }, previous: { secret: "hidden" } }),
      [{ object_id: "n1" }, { object_id: "n1" }]
    );
    // A model whose subclass hides attributes
    await Shelf.create({ uuid: "s1", name: "shelf" } as any);
    assert.deepStrictEqual(await emit(Shelf, "s1", "Patched", { patch: { secret: "hidden" } }), [
      { object_id: "s1" },
      { object_id: "s1" }
    ]);
    // Only server-only attributes: the raw data is sent without them
    await Account.create({ uuid: "a1", name: "a" } as any);
    const raw = () => ({ name: "new", auth: { hash: "hidden", kind: "k" } });
    const patch = raw();
    const cleaned = { name: "new", auth: { kind: "k" } };
    assert.deepStrictEqual(
      (
        await emit(Account, "a1", "Patched", {
          patch,
          object: raw(),
          previous: raw(),
          partial_update: { increments: [{ property: "auth.hash" }] }
        })
      )[0],
      { object_id: "a1", patch: cleaned, object: cleaned, previous: cleaned }
    );
    // The other listeners still have the event as it was emitted
    assert.deepStrictEqual(patch, raw());
    assert.deepStrictEqual(await publicEvent({ previous: "hidden", reason: "r" }, Account, anonymous), { reason: "r" });
    // An object of a class the model does not know of
    const foreign: any = await publicEvent({ object: note, patch: { secret: "hidden" } }, Book, anonymous);
    assert.deepStrictEqual([foreign.object.name, foreign.object.secret, foreign.patch], ["note", undefined, undefined]);
    // A model without known subclasses
    const plain: any = { prototype: Book.prototype, Metadata: {} };
    assert.deepStrictEqual(await publicEvent({ patch: { name: "x" } }, plain, anonymous), { patch: { name: "x" } });
    // Nothing is hidden: nothing is left out
    assert.deepStrictEqual((await emit(Book, "b1", "Patched", { patch: { secret: "visible" } }))[0], {
      object_id: "b1",
      patch: { secret: "visible" }
    });
    // A failing public form drops the event
    const broken = Object.assign(new Note(), { uuid: "n1", name: "broken" });
    assert.deepStrictEqual(await emit(Note, "n1", "Updated", { object: broken }), ["nothing", "nothing"]);
    // An asynchronous public form is awaited, as the subscriber; one that rejects drops the event
    Note.slow = true;
    try {
      const [slow, slowVisible] = await emit(Note, "n1", "Patched", { object: note, patch: { secret: "hidden" } });
      assert.deepStrictEqual([slow.object.name, slow.object.secret, slow.patch], ["note", undefined, undefined]);
      assert.strictEqual(slowVisible.object.secret, "hidden");
      assert.deepStrictEqual(await emit(Note, "n1", "Updated", { object: broken }), ["nothing", "nothing"]);
    } finally {
      Note.slow = false;
    }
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
    // An asynchronous public form is awaited, as the subscriber; one that rejects drops the event
    Note.slow = true;
    try {
      assert.deepStrictEqual(
        (await receive("note", { note, notes: [note] })).map(value => [value.note.secret, value.notes[0].secret]),
        [
          [undefined, undefined],
          ["hidden", "hidden"]
        ]
      );
      assert.deepStrictEqual(await receive("note", { note: broken }), ["nothing", "nothing"]);
    } finally {
      Note.slow = false;
    }
  }

  @test
  async copies() {
    const note = await Note.ref("n1").get();
    const [anonymous, alice] = [await this.as(), await this.as("alice")];
    assert.strictEqual(publicCopy(undefined, anonymous), null);
    assert.strictEqual((publicCopy([note], anonymous) as any)[0].secret, undefined);
    assert.strictEqual((publicCopy([note], alice) as any)[0].secret, "hidden");
    assert.strictEqual(await publicCopyAsync(undefined, anonymous), null);
  }

  @test
  aSubclassHidesWhatItsParentKeepsForTheServer() {
    // Written by a former compiler: its module does not say what the parent keeps
    class Former extends Account {}
    const metadata = { ...(Account as any).Metadata, Schemas: { Output: {} } };
    Object.defineProperty(Former, "Metadata", { value: metadata });
    assert.ok(hidesAttributes(new Former()));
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
