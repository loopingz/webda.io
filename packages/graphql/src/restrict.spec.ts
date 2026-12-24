import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  registerRepository,
  Restrict,
  useCore,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { graphql, printSchema, validateSchema, type GraphQLObjectType, type GraphQLSchema } from "graphql";
import { GraphQLService } from "./graphql.service.js";

/** Everyone may do anything: only `@Restrict` stands between a client and the objects */
class Open extends CoreModel {
  name: string;
  static canAct(): boolean {
    return true;
  }
}

/** Exposed, with one relation of each kind to restricted models */
class City extends Open {
  vault?: string;
  journals?: string[];
  ledger?: string;
}

/** Everything restricted */
@Restrict
class Vault extends Open {}

/** Nothing declared: restricted by its parent */
class SmallVault extends Vault {}

/** Readable through a query only */
@Restrict("get")
class Ledger extends Open {}

/** Readable by key only */
@Restrict("query")
class Journal extends Open {}

/** Nothing can be written */
@Restrict("create", "update", "delete", "archive")
class Archive extends Open {
  async archive() {
    return { done: true };
  }
}

/** Read only */
@Restrict("create", "update", "patch", "delete")
class Depot extends Open {}

/** Looser than its parent, explicitly */
@Restrict.replace("delete")
class OpenDepot extends Depot {}

/** Out of a parent that restricts everything */
@Restrict.replace("delete")
class Kiosk extends Vault {}

/** Child of a restricted parent */
class Drawer extends Open {
  vault?: string;
}

/** Exposed parent of the two classes below, their rows in its store */
class Street extends Open {
  static getPermissionQuery() {
    return { query: "name != 'none'", partial: false };
  }
}

/** Nothing of it is served */
@Restrict
class SecretStreet extends Street {}

/** Read only */
@Restrict("update", "delete")
class OldStreet extends Street {}

const str = { type: "string" };
const strings = { type: "array", items: str };
const MODELS: Record<string, { model: any; properties?: any; relations?: any; actions?: any }> = {
  City: {
    model: City,
    properties: {
      vault: str,
      journals: strings,
      ledger: str,
      street: str,
      streets: strings,
      documents: { type: "array", items: { type: "object" } }
    },
    relations: {
      links: [
        { attribute: "vault", model: "WebdaDemo/Vault", type: "LINK" },
        { attribute: "ledger", model: "WebdaDemo/Ledger", type: "LINK" },
        { attribute: "journals", model: "WebdaDemo/Journal", type: "LINKS_ARRAY" },
        { attribute: "street", model: "WebdaDemo/Street", type: "LINK" },
        { attribute: "streets", model: "WebdaDemo/Street", type: "LINKS_ARRAY" }
      ],
      polymorphicLinks: [{ attribute: "documents" }],
      queries: [
        { attribute: "drawers", model: "WebdaDemo/Drawer", targetAttribute: "city" },
        { attribute: "relatedVaults", model: "WebdaDemo/Vault", targetAttribute: "city" },
        { attribute: "relatedJournals", model: "WebdaDemo/Journal", targetAttribute: "city" },
        { attribute: "relatedLedgers", model: "WebdaDemo/Ledger", targetAttribute: "city" }
      ]
    }
  },
  Street: { model: Street },
  SecretStreet: { model: SecretStreet },
  OldStreet: { model: OldStreet },
  Vault: { model: Vault, properties: { code: str } },
  SmallVault: { model: SmallVault, properties: { code: str } },
  Ledger: { model: Ledger },
  Journal: { model: Journal },
  Archive: { model: Archive, actions: { archive: {} } },
  Depot: { model: Depot },
  OpenDepot: { model: OpenDepot },
  Kiosk: { model: Kiosk },
  Drawer: {
    model: Drawer,
    properties: { vault: str },
    relations: { parent: { attribute: "vault", model: "WebdaDemo/Vault" } }
  }
};
for (const { model } of Object.values(MODELS)) {
  model.registerSerializer(true, `GraphQLRestrict${model.name}`);
}

/** `@Restrict` in the GraphQL schema: queries, mutations, subscriptions and relations */
@suite
class GraphQLRestrictTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService" },
        // Listed or not, what the model declares wins
        GraphQL: { type: "Webda/GraphQLService", userModel: "WebdaDemo/Ledger", models: ["*", "WebdaDemo/Vault"] }
      }
    };
  }

  /**
   * Register the models of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService);
    for (const [name, definition] of Object.entries(MODELS)) {
      const schema: any = { type: "object", properties: { uuid: str, name: str, ...definition.properties } };
      const id = `WebdaDemo/${name}`;
      app.getSchemas()[id] = schema;
      app.addModel(id, definition.model, {
        Identifier: id,
        Ancestors: [],
        Subclasses: [],
        Relations: definition.relations ?? {},
        PrimaryKey: ["uuid"],
        Events: ["Moved"],
        Schemas: { Input: schema },
        Actions: definition.actions ?? {},
        Import: "",
        Plural: name === "City" ? "Cities" : `${name}s`,
        Reflection: {}
      } as any);
    }
  }

  /** @returns the service under test */
  get service(): GraphQLService {
    return useService("GraphQL" as any) as unknown as GraphQLService;
  }

  /** @returns the generated schema */
  get schema(): GraphQLSchema {
    return (this.service as any).schema;
  }

  /**
   * Fields of a root type
   * @param type - the root type
   * @returns the names about the models of this test
   */
  fields(type?: GraphQLObjectType | null): string[] {
    return Object.keys(type?.getFields() ?? {})
      .filter(name => /cit(y|ies)|vault|ledger|journal|archive|drawer|^me/i.test(name))
      .sort();
  }

  @test
  schemaStaysValidWithoutTheRestrictedModels() {
    assert.deepStrictEqual(validateSchema(this.schema), []);
    const types = Object.keys(this.schema.getTypeMap());
    assert.ok(types.includes("City"));
    assert.ok(!types.some(name => /Vault/.test(name)), types.join(", "));
    assert.ok(!printSchema(this.schema).includes("code"), "the shape of a restricted model is nowhere");
  }

  @test
  queriesAndSubscriptions() {
    assert.deepStrictEqual(this.fields(this.schema.getQueryType()), [
      "Archive",
      "Archives",
      "Cities",
      "City",
      "Drawer",
      "Drawers",
      "Journal",
      "Ledgers"
    ]);
    assert.deepStrictEqual(this.fields(this.schema.getSubscriptionType()), [
      "Archive",
      "ArchiveEvents",
      "Archives",
      "ArchivesEvents",
      "Cities",
      "CitiesEvents",
      "City",
      "CityEvents",
      "Drawer",
      "DrawerEvents",
      "Drawers",
      "DrawersEvents",
      "Journal",
      "JournalEvents",
      "Ledgers",
      "LedgersEvents"
    ]);
    assert.strictEqual(this.service.modelFields["WebdaDemo/Ledger"].get, undefined);
    assert.strictEqual(this.service.modelFields["WebdaDemo/Journal"].query, undefined);
  }

  @test
  mutations() {
    const mutations = this.fields(this.schema.getMutationType());
    assert.deepStrictEqual(
      mutations.filter(name => /City|Vault|Archive/.test(name)),
      ["createCity", "deleteCity", "updateCity"]
    );
  }

  @test
  async replacedRestrictions() {
    const fields = (type?: GraphQLObjectType | null) =>
      Object.keys(type?.getFields() ?? {})
        .filter(name => /depot|kiosk/i.test(name))
        .sort();
    assert.deepStrictEqual(fields(this.schema.getMutationType()), [
      "createKiosk",
      "createOpenDepot",
      "updateKiosk",
      "updateOpenDepot"
    ]);
    assert.deepStrictEqual(fields(this.schema.getQueryType()), [
      "Depot",
      "Depots",
      "Kiosk",
      "Kiosks",
      "OpenDepot",
      "OpenDepots"
    ]);
    registerRepository(OpenDepot, new MemoryRepository(OpenDepot, ["uuid"]));
    const source = `mutation { createOpenDepot(OpenDepot: { uuid: "d1", name: "d1" }) { name } }`;
    const res = await graphql({ schema: this.schema, source, contextValue: await this.newContext() });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(res)), { data: { createOpenDepot: { name: "d1" } } });
  }

  @test
  async relations() {
    const city = (this.schema.getType("City") as GraphQLObjectType).getFields();
    // A link whose target cannot be read stays the key the property schema describes
    assert.strictEqual(String(city.vault.type), "String");
    assert.strictEqual(String(city.ledger.type), "String");
    assert.strictEqual(String(city.journals.type), "[Journal]");
    // A related query needs `query` on the target
    assert.ok(city.drawers && city.relatedLedgers);
    assert.strictEqual(city.relatedVaults, undefined);
    assert.strictEqual(city.relatedJournals, undefined);
    // The parent of an exposed child
    const drawer = (this.schema.getType("Drawer") as GraphQLObjectType).getFields();
    assert.strictEqual(String(drawer.vault.type), "String");
    // Any model, but those that cannot be read
    const target: any = this.schema.getType("City_documents_Target");
    assert.deepStrictEqual(
      target
        .getTypes()
        .map((type: any) => type.name)
        .filter((name: string) => /Vault|Ledger|Journal|City/.test(name)),
      ["City", "Journal"]
    );
  }

  /** Rows of a parent and its subclasses in one store, with the events of the parent */
  async createStreets(): Promise<EventRepository<any>> {
    const rows = new Map<string, string>();
    const repository = new EventRepository(
      Street,
      ["uuid"],
      new MemoryRepository(Street, ["uuid"], undefined, rows)
    ) as any;
    registerRepository(Street, repository);
    for (const model of [SecretStreet, OldStreet]) {
      registerRepository(model, new MemoryRepository(model, ["uuid"], undefined, rows));
    }
    await Street.create({ uuid: "plain", name: "plain" } as any);
    await SecretStreet.create({ uuid: "secret", name: "secret" } as any);
    await OldStreet.create({ uuid: "old", name: "old" } as any);
    return repository;
  }

  @test
  async objectsOfARestrictedSubclass() {
    await this.createStreets();
    await City.create({
      uuid: "c2",
      name: "two",
      street: "secret",
      // The second one carries the attributes the request selects: it needs no read
      streets: ["plain", { uuid: "secret", name: "secret" }, "secret", "old"],
      documents: [{ model: "WebdaDemo/Street", key: "secret" }]
    } as any);
    const run = async (source: string) => {
      const res = await graphql({ schema: this.schema, source, contextValue: await this.newContext() });
      return JSON.parse(JSON.stringify({ data: res.data, codes: res.errors?.map(error => error.extensions.code) }));
    };
    const missing = async (source: string) => {
      const [answer, control] = [await run(source), await run(source.replaceAll("secret", "nobody"))];
      assert.deepStrictEqual(control.codes, ["NOT_FOUND"], source);
      assert.deepStrictEqual(answer, control, source);
    };
    await missing(`{ Street(uuid: "secret") { name } }`);
    await missing(`mutation { updateStreet(uuid: "secret", Street: { name: "x" }) { name } }`);
    await missing(`mutation { deleteStreet(uuid: "secret") { success } }`);
    // Only the operations the class restricts
    assert.deepStrictEqual((await run(`{ Street(uuid: "old") { name } }`)).data, { Street: { name: "old" } });
    for (const source of [
      `mutation { updateStreet(uuid: "old", Street: { name: "x" }) { name } }`,
      `mutation { deleteStreet(uuid: "old") { success } }`
    ]) {
      assert.deepStrictEqual((await run(source)).codes, ["NOT_FOUND"], source);
    }
    // Queries and their total
    const { Streets } = (await run(`{ Streets { results { uuid } total { value } } }`)).data;
    assert.deepStrictEqual(Streets.results.map((street: any) => street.uuid).sort(), ["old", "plain"]);
    assert.strictEqual(Streets.total, null);
    // Relations
    assert.deepStrictEqual((await run(`{ City(uuid: "c2") { street { name } } }`)).codes, ["NOT_FOUND"]);
    assert.deepStrictEqual((await run(`{ City(uuid: "c2") { streets { uuid name } } }`)).data.City.streets, [
      { uuid: "plain", name: "plain" },
      { uuid: "old", name: "old" }
    ]);
    assert.deepStrictEqual(
      (await run(`{ City(uuid: "c2") { documents { key target { ... on Street { name } } } } }`)).codes,
      ["NOT_FOUND"]
    );
    assert.strictEqual((await SecretStreet.ref("secret").get()).name, "secret");
  }

  @test
  async eventsOfARestrictedSubclass() {
    const repository = await this.createStreets();
    const context = await this.newContext();
    // Which events a client may listen to is the choice of the store
    (useCore().getModelStore(Street as any) as any).authorizeClientEvent = () => true;
    // A read that received nothing stays pending for the next call
    const reader = (iterator: AsyncIterator<any>) => {
      let pending: Promise<any> | undefined;
      return async () => {
        pending ??= iterator.next().then(result => result.value);
        const value = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("nothing"), 100))]);
        if (value !== "nothing") pending = undefined;
        return value;
      };
    };
    await assert.rejects(() => this.service.registerAsyncIterator(Street as any, "secret", context), /not found/);
    await assert.rejects(
      () => this.service.registerAsyncEventIterator(Street as any, "secret", ["Updated"], context, "StreetEvents"),
      /not found/
    );
    const iterators = [
      await this.service.registerAsyncEventIterator(Street as any, null, ["Updated"], context, "StreetsEvents"),
      await this.service.registerAsyncIteratorQuery(Street as any, "Streets", "", context)
    ];
    const [events, query] = iterators.map(reader);
    // The first values are the initial ones
    await events();
    const { Streets } = await query();
    assert.deepStrictEqual(Streets.results.map((street: any) => street.uuid).sort(), ["old", "plain"]);
    const emit = async (uuid: string, model: any) => {
      const answers = [events(), query()];
      await new Promise(resolve => setImmediate(resolve));
      const object = await model.ref(uuid).get();
      for (const event of ["Updated", "Created"]) {
        await repository.emit(event as any, { object_id: uuid, object } as any);
      }
      return Promise.all(answers);
    };
    assert.deepStrictEqual(await emit("secret", SecretStreet), ["nothing", "nothing"]);
    const received = await emit("old", OldStreet);
    assert.ok(!received.includes("nothing"));
    assert.ok(!JSON.stringify(received).includes("secret"));
    for (const iterator of iterators) await iterator.return?.(undefined);
  }

  @test
  async currentUserOfARestrictedSubclass() {
    const parameters = (this.service as any).parameters;
    const previous = parameters.userModel;
    parameters.userModel = "WebdaDemo/Street";
    try {
      const context: any = { getCurrentUser: async () => new SecretStreet() };
      await assert.rejects(() => (this.service as any).getCurrentUserModel(context), /not found/);
      context.getCurrentUser = async () => new OldStreet();
      assert.strictEqual(await (this.service as any).getCurrentUserModel(context), OldStreet);
      // The `Me` field, with an exposed user model
      this.service.generateSchema();
      const me = async (user: any) => {
        const contextValue: any = await this.newContext();
        contextValue.getCurrentUser = async () => user;
        const res = await graphql({ schema: this.schema, source: "{ Me { name } }", contextValue });
        return JSON.parse(JSON.stringify({ data: res.data, codes: res.errors?.map(error => error.extensions.code) }));
      };
      assert.deepStrictEqual((await me(Object.assign(new SecretStreet(), { name: "secret" }))).codes, ["NOT_FOUND"]);
      assert.deepStrictEqual(await me(Object.assign(new OldStreet(), { name: "old" })), {
        data: { Me: { name: "old" } }
      });
    } finally {
      parameters.userModel = previous;
      this.service.generateSchema();
    }
  }

  @test
  async requests() {
    await City.create({ uuid: "c1", name: "one", vault: "v1" } as any);
    await Vault.create({ uuid: "v1", name: "secret", code: "1234" } as any);
    const run = async (source: string) =>
      graphql({ schema: this.schema, source, contextValue: await this.newContext() });
    const allowed: any = await run(`{ City(uuid: "c1") { name vault } }`);
    assert.strictEqual(allowed.errors, undefined);
    assert.deepStrictEqual({ ...allowed.data.City }, { name: "one", vault: "v1" });
    for (const source of [
      `{ City(uuid: "c1") { vault { code } } }`,
      `{ Vault(uuid: "v1") { name } }`,
      `{ Vaults { results { name } } }`,
      `mutation { createVault(Vault: { name: "x" }) { uuid } }`,
      `mutation { deleteArchive(uuid: "a1") { success } }`,
      `mutation { deleteVault(uuid: "v1") { success } }`,
      `subscription { Vault(uuid: "v1") { name } }`
    ]) {
      const refused = await run(source);
      assert.ok(refused.errors?.length, source);
      assert.ok(!refused.data, source);
    }
    // The server code is not affected
    assert.strictEqual(((await Vault.ref("v1").get()) as any).code, "1234");
  }
}
