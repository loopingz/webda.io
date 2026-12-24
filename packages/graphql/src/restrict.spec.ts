import { suite, test } from "@webda/test";
import * as assert from "assert";
import { CoreModel, Restrict, useService } from "@webda/core";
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

/** Child of a restricted parent */
class Drawer extends Open {
  vault?: string;
}

const str = { type: "string" };
const strings = { type: "array", items: str };
const MODELS: Record<string, { model: any; properties?: any; relations?: any; actions?: any }> = {
  City: {
    model: City,
    properties: { vault: str, journals: strings, ledger: str, documents: { type: "array", items: { type: "object" } } },
    relations: {
      links: [
        { attribute: "vault", model: "WebdaDemo/Vault", type: "LINK" },
        { attribute: "ledger", model: "WebdaDemo/Ledger", type: "LINK" },
        { attribute: "journals", model: "WebdaDemo/Journal", type: "LINKS_ARRAY" }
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
  Vault: { model: Vault, properties: { code: str } },
  SmallVault: { model: SmallVault, properties: { code: str } },
  Ledger: { model: Ledger },
  Journal: { model: Journal },
  Archive: { model: Archive, actions: { archive: {} } },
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
