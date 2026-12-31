import { suite, test } from "@webda/test";
import {
  ModelNotFoundError,
  runWithScanBudget,
  ScanBudget,
  SecretString,
  useDynamicService,
  useModel,
  UpdateConditionFailError,
  AlreadyExistsError,
  InvalidPageTokenError,
  ScanLimitError
} from "@webda/core";
import {
  checkCompareAndSet,
  checkConditionalWrites,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  QUERY_CASES,
  checkIncrements,
  checkPathPatches,
  checkProtectedWrites,
  checkCriticalAttributes,
  checkCreateWithoutPrimaryKey,
  checkFormerKeys,
  checkModelIsolation,
  checkSecondKeys,
  checkSharedFormerKeys,
  checkStoredTypes,
  checkTimestamps,
  JoinedKeyRecord
} from "@webda/core/lib/test/index.js";
import * as QL from "@webda/ql";
import { expect, vi } from "vitest";
import { addAzureModda, AzureTest } from "../../test/fixture.js";
import { CosmosRepository, CosmosStore, CosmosStoreParameters, cosmosQuery } from "./cosmos.service.js";

/**
 * Cosmos DB SQL of an attribute of a stored object
 * @param path - the attribute and the keys under it
 * @returns the expression
 */
const V = (...path: string[]) => `c["value"]${path.map(key => `["${key}"]`).join("")}`;

const sdk = vi.hoisted(() => ({
  documents: new Map<string, any>(),
  version: 0,
  failWrite: false as boolean | "always",
  pages: [] as { resources: any[]; continuationToken?: string }[],
  emptyPage: false,
  filter: undefined as undefined | ((query: any) => (doc: any) => boolean),
  patches: vi.fn(),
  query: vi.fn(),
  bulk: vi.fn(),
  create: vi.fn(async () => ({})),
  dispose: vi.fn()
}));
vi.mock("@azure/cosmos", () => {
  const clone = value => JSON.parse(JSON.stringify(value));
  const put = (id, value) => {
    const resource = { ...clone(value), _etag: String(++sdk.version) };
    sdk.documents.set(id, resource);
    return { resource };
  };
  const check = (id, options) => {
    const doc = sdk.documents.get(id);
    if (!doc) throw { code: 404 };
    if (sdk.failWrite || options.accessCondition.condition !== doc._etag) {
      if (sdk.failWrite !== "always") sdk.failWrite = false;
      throw { code: 412 };
    }
    return clone(doc);
  };
  const container = {
    id: "items",
    item(id, _partition) {
      return {
        async read() {
          if (!sdk.documents.has(id)) throw { code: 404 };
          return { resource: clone(sdk.documents.get(id)) };
        },
        async replace(value, options) {
          check(id, options);
          return put(id, value);
        },
        async delete(options) {
          check(id, options);
          sdk.documents.delete(id);
        },
        async patch(operations, options) {
          const doc = check(id, options);
          sdk.patches(operations, options);
          for (const operation of operations) {
            const segments = operation.path
              .slice(1)
              .split("/")
              .map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
            const key = segments.pop()!;
            const holder = segments.reduce((value, part) => value[part], doc);
            if (operation.op === "remove") delete holder[key];
            else if (operation.op === "incr") holder[key] = (holder[key] ?? 0) + operation.value;
            else holder[key] = operation.value;
          }
          return put(id, doc);
        }
      };
    },
    items: {
      async executeBulkOperations(operations) {
        sdk.bulk(operations);
        return operations.map(operationInput =>
          sdk.documents.has(operationInput.id)
            ? {
                operationInput,
                response: { statusCode: 200, resourceBody: clone(sdk.documents.get(operationInput.id)) }
              }
            : { operationInput, error: { code: 404 } }
        );
      },
      async create(doc) {
        if (sdk.documents.has(doc.id)) throw { code: 409 };
        return put(doc.id, doc);
      },
      query(query, options) {
        sdk.query(query, options);
        return {
          async fetchNext() {
            if (sdk.pages.length) return sdk.pages.shift();
            if (sdk.emptyPage) return { resources: [], continuationToken: "next" };
            return {
              resources: [...sdk.documents.values()]
                .filter(sdk.filter?.(query) ?? (() => true))
                .slice(0, options.maxItemCount),
              continuationToken: undefined
            };
          }
        };
      }
    }
  };
  return {
    CosmosClient: class {
      databases = { createIfNotExists: sdk.create };
      dispose = sdk.dispose;
      database() {
        return { containers: { createIfNotExists: sdk.create }, container: () => container };
      }
    }
  };
});

@suite
class CosmosTest extends AzureTest {
  async tweakApp(app) {
    await super.tweakApp(app);
    addAzureModda(app, "Test/Cosmos", CosmosStore, CosmosStoreParameters);
    app.getCurrentConfiguration().services.Cosmos = {
      type: "Test/Cosmos",
      endpoint: "https://test.documents.azure.com",
      database: "webda",
      container: "items",
      createIfNotExists: true,
      models: ["WebdaTest/Task"]
    };
  }

  @test async compareAndSet() {
    const repo = useDynamicService<CosmosStore>("Cosmos").getRepository(useModel("WebdaTest/Task"));
    await checkCompareAndSet(repo, { uuid: "cas" });
    // Written meanwhile
    await repo.patch("cas", { note: "one" } as any);
    sdk.failWrite = true;
    expect(await repo.compareAndSet!("cas", ["note"], "one", "two")).toBe(false);
    expect(((await repo.get("cas")) as any).note).toBe("one");
    // Any other failure is raised
    sdk.patches.mockImplementationOnce(() => {
      throw { code: 500 };
    });
    await expect(repo.compareAndSet!("cas", ["note"], "one", "two")).rejects.toEqual({ code: 500 });
    const read = vi.spyOn((repo as any).repository, "read").mockRejectedValueOnce(new Error("Unavailable"));
    await expect(repo.compareAndSet!("cas", ["note"], "one", "two")).rejects.toThrow("Unavailable");
    read.mockRestore();
    // The fake container returns every document to a query
    await repo.delete("cas");
  }

  @test async timestamps() {
    const model = useModel("WebdaTest/Task");
    await checkTimestamps(useDynamicService<CosmosStore>("Cosmos").getRepository(model), model, {
      data: index => ({ name: `dates-${index}` })
    });
  }

  @test async protectedWrites() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const container = () => store["client"].database(store.parameters.database).container(store.parameters.container);
    await checkProtectedWrites(model => new CosmosRepository(model, ["uuid"], container) as any);
  }

  @test async pathPatches() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    await checkPathPatches(store.getRepository(useModel("WebdaTest/Task")), {
      data: index => ({ uuid: `path${index}`, name: "paths" })
    });
  }

  @test async valueConformance() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repo = store.getRepository(useModel("WebdaTest/Task"));
    await checkIncrements(repo, { data: index => ({ uuid: `inc${index}`, name: "increments" }) });
    await checkEmptyValues(repo, { data: index => ({ uuid: `empty${index}`, name: "empty" }) });
  }

  @test async upsertAndErrorConformance() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repo = store.getRepository(useModel("WebdaTest/Task"));
    sdk.filter = () => (document: any) => /^upsert/.test(document.value.uuid);
    try {
      // A write is sent again a few times when the document changed meanwhile: fewer writers than that
      await checkUpserts(repo, { text: "name", kept: "description", concurrency: 4 });
    } finally {
      sdk.filter = undefined;
    }
    await checkErrors(repo, { data: index => ({ uuid: `err${index}`, name: "errors" }) });
  }

  @test async criticalAttributes() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const container = () => store["client"].database(store.parameters.database).container(store.parameters.container);
    await checkCriticalAttributes(model => new CosmosRepository(model, ["uuid"], container) as any);
  }

  @test async severalKeysAreReadTogether() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repo = store.getRepository(useModel("WebdaTest/Task"));
    for (const uuid of ["many-a", "many-b"]) await repo.create({ uuid, name: uuid } as any);
    sdk.bulk.mockClear();
    const keys = ["many-b", "many-missing", ...Array.from({ length: 120 }, (_, i) => `many-${i}`), "many-a", "many-b"];
    const tasks: any[] = await repo.getMany(keys);
    expect(tasks.map(task => task?.name)).toEqual(keys.map(key => (/many-[ab]$/.test(key) ? key : undefined)));
    expect(tasks[0]).toBeInstanceOf(useModel("WebdaTest/Task"));
    expect(tasks[0]).not.toBe(tasks[keys.length - 1]);
    expect(sdk.bulk.mock.calls.map(([operations]) => operations.length)).toEqual([100, 23]);
    expect(sdk.bulk.mock.calls[0][0][0]).toEqual({
      operationType: "Read",
      id: Buffer.from("many-b").toString("base64url"),
      partitionKey: Buffer.from("many-b").toString("base64url")
    });
    // Another failure than a missing document is raised
    const container = store["client"].database(store.parameters.database).container(store.parameters.container);
    vi.spyOn(container.items, "executeBulkOperations").mockResolvedValueOnce([
      { operationInput: {} as any, error: { code: 429, message: "Too many requests" } as any }
    ]);
    await expect(repo.getMany(["many-a"])).rejects.toMatchObject({ code: 429 });
    for (const uuid of ["many-a", "many-b"]) await repo.delete(uuid);
  }

  @test async conditionalWrites() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    await checkConditionalWrites(store.getRepository(useModel("WebdaTest/Task")), {
      data: index => ({ uuid: `cond${index}`, name: "conditions" })
    });
  }

  @test async modelIsolation() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const getContainer = () =>
      store["client"].database(store.parameters.database).container(store.parameters.container);
    sdk.documents.clear();
    // The equality and type conditions of the check, evaluated as Cosmos does
    sdk.filter = ({ query, parameters }) => {
      const code = query
        .replace("SELECT * FROM c WHERE ", "")
        .replace(/ AND /g, " && ")
        .replace(/ (!?)= /g, (_: string, not: string) => ` ${not || "="}== `)
        .replace(/ARRAY_CONTAINS\((@p\d+), ([^)]*)\)/g, "$1.includes($2)");
      const evaluate = new Function(
        "c",
        ...parameters.map((p: any) => p.name.replace("@", "$")),
        `return ${code.replace(/@/g, "$")}`
      );
      return doc => evaluate(doc, ...parameters.map((p: any) => p.value));
    };
    try {
      const [owner, other] = ["WebdaTest/Task", "Webda/User"].map(
        model => new CosmosRepository(useModel(model), ["uuid"], getContainer)
      );
      await checkModelIsolation(owner, other, {
        data: index => ({ uuid: `iso${index}`, name: "isolated" }),
        // The user has no such field to assign; see bulkStatementsGoThroughThePerKeyPrimitives
        skip: ["updateMany"]
      });
      await checkSecondKeys(owner, other, { data: index => ({ uuid: `second${index}`, name: "second" }) });
      const id = (key: string) => Buffer.from(key).toString("base64url");
      await checkStoredTypes(
        owner,
        {
          seed: async (key, { __type, ...value }) =>
            sdk.documents.set(id(key), {
              ...JSON.parse(owner.serialize(Object.assign(new (useModel("WebdaTest/Task") as any)(), value))),
              ...(__type === undefined ? { __type: undefined } : { __type }),
              id: id(key),
              _etag: "seed"
            }),
          type: async key => sdk.documents.get(id(key)).__type
        },
        { data: index => ({ uuid: `type${index}`, name: "typed" }) }
      );
      // A document written meanwhile is left alone, another error is not a missing document
      await owner.create({ uuid: "race", name: "race" } as any);
      sdk.failWrite = true;
      await owner.discardRow("race", "WebdaTest/Task");
      expect(await owner.storedTypeAt("race")).toBe("WebdaTest/Task");
      await owner.discardRow("race", null);
      expect(await owner.storedTypeAt("race")).toBe("WebdaTest/Task");
      sdk.documents.get(id("race")).__type = undefined;
      await owner.discardRow("race", null);
      expect(await owner.storedTypeAt("race")).toBe(undefined);
      await owner.discardRow("race", null);
      const read = async () => {
        throw new Error("Unavailable");
      };
      const container: any = { item: () => ({ read }) };
      const failing = new CosmosRepository(useModel("WebdaTest/Task"), ["uuid"], () => container);
      await expect(failing.storedTypeAt("race")).rejects.toThrow("Unavailable");
      await expect(failing.discardRow("race", null)).rejects.toThrow("Unavailable");
    } finally {
      sdk.filter = undefined;
      sdk.documents.clear();
    }
  }

  @test async formerKeys() {
    sdk.documents.clear();
    const container = (useDynamicService<CosmosStore>("Cosmos").getRepository(useModel("WebdaTest/Task")) as any)
      .repository.container;
    const id = (key: string) => Buffer.from(key).toString("base64url");
    const build = (model: any): any => new CosmosRepository(model, ["first", "second"], container);
    await checkSharedFormerKeys(build);
    const repo = build(JoinedKeyRecord);
    await checkFormerKeys(repo, {
      write: async (key, record) =>
        sdk.documents.set(id(key), {
          id: id(key),
          ...JSON.parse(repo.serialize(record as any)),
          _etag: String(++sdk.version)
        }),
      has: async key => sdk.documents.has(id(key))
    });
  }

  @test async generatedKeysAndCrud() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repo = store.getRepository(useModel("WebdaTest/Task"));
    await checkCreateWithoutPrimaryKey([repo], {
      data: index => ({ name: `item-${index}` }),
      readStored: async key => sdk.documents.get(Buffer.from(key).toString("base64url"))?.value
    });
    const item: any = await repo.create({
      uuid: "crud",
      name: "initial",
      count: 1,
      collection: [{ value: "a" }],
      at: new Date("2026-01-01")
    } as any);
    expect((await repo.get("crud")).at).toBeInstanceOf(Date);
    expect(await repo.exists("missing")).toBe(false);
    expect(await repo.exists("crud")).toBe(true);
    await expect(repo.get("missing")).rejects.toBeInstanceOf(ModelNotFoundError);
    await expect(repo.create(item)).rejects.toThrow(AlreadyExistsError);
    await repo.patch("crud", { name: "patched" }, "count", 1);
    expect((await repo.get("crud")).name).toBe("patched");
    await expect(repo.patch("crud", { name: "bad" }, "count", 9)).rejects.toBeInstanceOf(UpdateConditionFailError);
    // An absent field is expected with undefined
    await repo.patch("crud", { sentAt: 1 } as any, "sentAt" as any, undefined);
    await expect(repo.patch("crud", { sentAt: 2 } as any, "sentAt" as any, undefined)).rejects.toBeInstanceOf(
      UpdateConditionFailError
    );
    sdk.failWrite = "always";
    await expect(repo.patch("crud", { name: "conflict" })).rejects.toBeInstanceOf(UpdateConditionFailError);
    sdk.failWrite = false;
    await repo.incrementAttributes("crud", { count: 2 });
    expect((await repo.get("crud")).count).toBe(3);
    expect(sdk.patches.mock.calls.at(-1)![0]).toContainEqual({ op: "incr", path: "/value/count", value: 2 });
    await repo.removeAttribute("crud", "name");
    expect((await repo.get("crud")).name).toBeUndefined();
    await repo.upsertItemToCollection("crud", "collection", { value: "b" });
    await repo.deleteItemFromCollection("crud", "collection", 0);
    expect((await repo.get("crud")).collection).toEqual([{ value: "b" }]);
    await repo.update({ uuid: "crud", name: "replacement", count: 4 } as any, "count", 3);
    expect((await repo.get("crud")).name).toBe("replacement");
    await expect(
      repo.patch("crud", Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`field${index}`, index])))
    ).rejects.toThrow("ten atomic");
    expect((await repo.get("crud")).field0).toBeUndefined();
    await expect(repo.delete("crud", "count", 8)).rejects.toBeInstanceOf(UpdateConditionFailError);
    await repo.delete("crud", "count", 4);
    expect(await repo.exists("crud")).toBe(false);
    await repo.create({ uuid: "unsaved" } as any, false);
    expect(await repo.exists("unsaved")).toBe(false);
    await repo.query("name = 'item-0'");
    expect(sdk.query.mock.calls.at(-1)![1].maxItemCount).toBe(1000);
    // An empty page with a token: Cosmos read items without a match
    const budget = new ScanBudget({ maxItems: 2000, maxTime: 600_000 });
    await runWithScanBudget(budget, () => repo.query("name = 'item-0'"));
    expect(budget.used).toBe(0);
    sdk.emptyPage = true;
    await runWithScanBudget(budget, () => repo.query("name = 'item-0'"));
    sdk.emptyPage = false;
    expect(budget.used).toBe(1000);
    await repo.query("name = :name LIMIT 2", { name: "item-0" });
    expect(sdk.query.mock.calls.at(-1)![0].parameters).toContainEqual({ name: expect.any(String), value: "item-0" });
    const resources = store.getAzureResources({
      resources: { subscriptionId: "s", resourceGroup: "g", location: "westeurope" },
      getAppPrincipalId: () => "[reference('app').identity.principalId]"
    } as any);
    expect(resources.resources).toHaveLength(3);
    expect(resources.resources![2].type).toBe("Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments");
    expect((resources.resources![2].properties as any).scope).toMatch(/\/dbs\/webda\/colls\/items$/);
  }

  @test queryTranslation() {
    for (const query of [
      "name = 'a' AND count >= 1",
      "name IN ['a', 'b'] OR count < 5",
      "tags CONTAINS 'a'",
      "name LIKE 'a%'",
      "name IS NULL",
      "name IS NOT NULL",
      "ORDER BY name DESC LIMIT 2"
    ]) {
      const sql = cosmosQuery(QL.parse(query));
      expect(sql.query).toContain("SELECT * FROM c WHERE");
      expect(sql.query).not.toContain("'a'");
    }
    expect(cosmosQuery(QL.parse("name = 'a' ORDER BY name DESC")).query).toContain('ORDER BY c["value"]["name"] DESC');
    // A LIKE pattern is bound with its own escape character: `[`, `]` and `^` are not character classes
    const like = cosmosQuery(QL.parse("name LIKE 'a\\%[b]^!_%'"));
    expect(like.query).toMatch(/ LIKE @p0 ESCAPE '!'$/);
    expect(like.parameters).toEqual([{ name: "@p0", value: "a!%![b!]!^!!_%" }]);
  }

  @test async rejectsUnsafeMutationsAndPreservesAtomicConditions() {
    const store = useDynamicService<CosmosStore>("Cosmos"),
      Model = useModel("WebdaTest/Task");
    const repository = store.getRepository(Model),
      raw = (repository as any).repository as CosmosRepository<any>;
    const at = new Date("2026-01-01");
    await repository.create({ uuid: "advanced", count: 1, at } as any);
    sdk.patches.mockClear();
    await raw.patch("advanced", { count: 1 });
    expect(sdk.patches).not.toHaveBeenCalled();
    await raw.patch("advanced", { reviewedAt: at });
    expect((await raw.get("advanced")).reviewedAt).toEqual(at);
    expect(sdk.patches.mock.calls.at(-1)![0]).toContainEqual({
      op: "set",
      path: "/$serializer",
      value: expect.any(Object)
    });
    await repository.patch("advanced", { count: 2 }, "at", at);
    await expect(raw.patch("advanced", { uuid: "changed" })).rejects.toThrow("Cannot change a Cosmos primary key");
    expect((await repository.get("advanced")).uuid).toBe("advanced");
    await repository.incrementAttributes("advanced", ["count", { property: "other", value: 3 }] as any);
    expect((await repository.get("advanced")).other).toBe(3);
    await expect(repository.incrementAttributes("advanced", { "__proto__.polluted": 1 } as any)).rejects.toThrow(
      "Invalid Cosmos increment"
    );
    // A document changed since it was read is read again: the write only fails when it keeps changing
    sdk.failWrite = true;
    await repository.update({ uuid: "advanced", count: 4 } as any);
    expect((await repository.get("advanced")).count).toBe(4);
    for (const write of [
      () => repository.update({ uuid: "advanced", count: 5 } as any),
      () => repository.patch("advanced", { count: 5 } as any),
      () => repository.delete("advanced")
    ]) {
      sdk.failWrite = "always";
      await expect(write()).rejects.toBeInstanceOf(UpdateConditionFailError);
    }
    sdk.failWrite = false;
    expect((await repository.get("advanced")).count).toBe(4);
    const results: any[] = [];
    for await (const item of raw.iterate("LIMIT 100")) results.push(item);
    expect(results.some(item => item.uuid === "advanced")).toBe(true);
    const item = vi.spyOn(raw as any, "item");
    item.mockReturnValueOnce({ read: async () => ({ resource: undefined }) });
    await expect(raw.get("missing-resource")).rejects.toBeInstanceOf(ModelNotFoundError);
    item.mockReturnValueOnce({
      read: async () => {
        throw new Error("network failure");
      }
    });
    await expect(raw.exists("advanced")).rejects.toThrow("network failure");
    item.mockRestore();
    await store.stop();
    store.parameters.key = new SecretString("emulator-key", "test");
    store.parameters.createIfNotExists = false;
    await store.init();
  }

  @test async supportsPrimaryKeyPartitionsAndRejectsUnsupportedQueries() {
    const store = useDynamicService<CosmosStore>("Cosmos"),
      Model = useModel("WebdaTest/Task");
    const getContainer = () =>
      store["client"].database(store.parameters.database).container(store.parameters.container);
    const repository = new CosmosRepository(Model, ["uuid"], getContainer, "/uuid");
    await repository.create({ uuid: "partitioned", count: 1 } as any);
    expect((await repository.get("partitioned")).uuid).toBe("partitioned");
    expect(sdk.documents.get(Buffer.from("partitioned").toString("base64url")).uuid).toBe("partitioned");
    await expect(repository.get({ uuid: {} })).rejects.toThrow("scalar value");
    expect(() => new CosmosRepository(Model, ["uuid"], getContainer, "/other")).toThrow("primary key field");
    expect(() => cosmosQuery({ filter: { eval: () => true } } as any)).toThrow("Unsupported Cosmos query expression");
    expect(() => cosmosQuery({ filter: new QL.ComparisonExpression("GLOB" as any, "name", "a") } as any)).toThrow(
      "Unsupported Cosmos query operator"
    );
  }

  @test async rejectsCorruptDocumentIdentitiesAndSupportsEtagConditions() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repository = store.getRepository(useModel("WebdaTest/Task"));
    const raw = (repository as any).repository as CosmosRepository<any>;
    const model = await repository.create({ uuid: "etag", count: 1 } as any);
    const document = sdk.documents.get(Buffer.from("etag").toString("base64url"));
    await raw.update(model, "_etag", document._etag);
    await raw.incrementAttributes("etag", [{ property: "count" }] as any);
    expect((await raw.get("etag")).count).toBe(2);
    const stored = sdk.documents.get(Buffer.from("etag").toString("base64url"));
    const id = stored.id;
    stored.id = "corrupt";
    try {
      await expect(raw.patch("etag", { count: 3 })).rejects.toThrow("Cannot change a Cosmos primary key");
      await expect(raw.update({ uuid: "etag", count: 4 })).rejects.toThrow("Cannot change a Cosmos primary key");
    } finally {
      stored.id = id;
    }
    const types = vi.spyOn(raw, "acceptedTypes").mockReturnValueOnce([]);
    await raw.query(QL.parse("count > 0"));
    expect(sdk.query.mock.calls.at(-1)![0].query).not.toContain("__type");
    await raw.query("count > 0");
    await raw.query("count > :count", { count: 0 });
    types.mockRestore();
    const items = [];
    for await (const item of raw.iterate("count >= :count", { count: 0 })) items.push(item);
    expect(items.length).toBeGreaterThan(0);
    store.parameters.throughput = 400;
    try {
      expect(
        store.getAzureResources({
          resources: { subscriptionId: "s", resourceGroup: "g", location: "westeurope" },
          getAppPrincipalId: () => "[reference('app').identity.principalId]"
        } as any).resources![1].properties.options
      ).toEqual({ throughput: 400 });
    } finally {
      store.parameters.throughput = undefined;
    }
  }

  @test async bulkStatementsGoThroughThePerKeyPrimitives() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const raw = (store.getRepository(useModel("WebdaTest/Task")) as any).repository as CosmosRepository<any>;
    sdk.documents.clear();
    await raw.create({ uuid: "bulk-1", name: "old", count: 1 } as any);
    await raw.create({ uuid: "bulk-2", name: "old", count: 1 } as any);
    await raw.create({ uuid: "bulk-3", name: "old", count: 1 } as any);

    // The SDK mock does not filter: what is checked is that the WHERE reaches Cosmos and each match is written
    sdk.query.mockClear();
    expect(await raw.updateMany("UPDATE SET name = 'new' WHERE count = 1")).toBe(3);
    expect(sdk.query.mock.calls[0]![0].query).toContain('c["value"]["count"]');
    for (const uuid of ["bulk-1", "bulk-2", "bulk-3"]) expect((await raw.get(uuid)).name).toBe("new");

    expect(await raw.deleteMany("DELETE WHERE name = 'new' LIMIT 2")).toBe(2);
    expect(sdk.documents.size).toBe(1);
    expect(await raw.deleteMany("DELETE WHERE name = :name", { name: "new" })).toBe(1);
    expect(sdk.documents.size).toBe(0);
    await expect(raw.deleteMany("name = 'new'")).rejects.toThrow("deleteMany needs a DELETE statement");
  }

  @test everyContractQueryIsTranslated() {
    // The Cosmos DB SQL of each case of the shared contract. Cosmos DB gives no result to a comparison of two types
    // (a list and a text, a number and a text, null and anything), to ARRAY_CONTAINS on what is not a list and to
    // LIKE on what is not a text: such a document is left out, as the contract says
    const kind = V("kind");
    const score = V("score");
    const label = V("label");
    const mixed = V("mixed");
    const at = V("at");
    const team = V("team", "name");
    const isNull = (field: string) => `(NOT IS_DEFINED(${field}) OR IS_NULL(${field}))`;
    const differs = (field: string) =>
      `(IS_DEFINED(${field}) AND NOT IS_NULL(${field}) AND (NOT IS_STRING(${field}) OR ${field} != @p0))`;
    const like = (field: string) => `${field} LIKE @p0 ESCAPE '!'`;
    const date = "2026-01-05T10:00:00.000Z";
    const filters: Record<string, [string, any[]]> = {
      "empty filter": ["true", []],
      "equality on a text": [`${kind} = @p0`, ["bug"]],
      "equality on a number": [`${score} = @p0`, [9]],
      "equality on a boolean": [`${V("done")} = @p0`, [true]],
      "equality on an empty text": [`${label} = @p0`, [""]],
      "nothing matches": [`${label} = @p0`, ["zulu"]],
      "difference leaves null and missing out": [differs(kind), ["bug"]],
      "greater than a number": [`${score} > @p0`, [9]],
      "greater or equal": [`${score} >= @p0`, [9]],
      "lower than a float": [`${score} < @p0`, [2.5]],
      "lower or equal": [`${score} <= @p0`, [2.5]],
      "number above 32 bits": [`${score} > @p0`, [2147483647]],
      "texts compare by code unit": [`${label} >= @p0`, ["c"]],
      "IN on texts": [`ARRAY_CONTAINS(@p0, ${kind})`, [["chore", "feature"]]],
      "IN on numbers": [`ARRAY_CONTAINS(@p0, ${score})`, [[9, 100]]],
      "LIKE with a prefix": [like(label), ["al%"]],
      "LIKE is case sensitive": [like(label), ["b%"]],
      "LIKE inside a text": [like(label), ["%rav%"]],
      "LIKE with one character": [like(label), ["_cho"]],
      "CONTAINS an item of a list": [`ARRAY_CONTAINS(${mixed}, @p0)`, ["a"]],
      "equality on a list is not CONTAINS": [`${mixed} = @p0`, ["c"]],
      "IN on a list is not CONTAINS": [`ARRAY_CONTAINS(@p0, ${mixed})`, [["c", "z"]]],
      "a list of one item is not this item": [`${mixed} = @p0`, ["a"]],
      "IN on a list of one item": [`ARRAY_CONTAINS(@p0, ${mixed})`, [["a", "z"]]],
      "a list differs from a text": [differs(mixed), ["a"]],
      "LIKE on a list never matches": [like(mixed), ["%a%"]],
      "IS NULL leaves an empty text out": [isNull(label), []],
      AND: [`(${kind} = @p0 AND ${V("done")} = @p1)`, ["bug", true]],
      OR: [`(${kind} = @p0 OR ${score} = @p1)`, ["chore", 100]],
      "OR inside AND": [`((${kind} = @p0 OR ${kind} = @p1) AND ${score} >= @p2)`, ["bug", "feature", 10]],
      "IS NULL on null and missing": [isNull(kind), []],
      "IS NULL on a number": [isNull(score), []],
      "IS NOT NULL": [`(IS_DEFINED(${at}) AND NOT IS_NULL(${at}))`, []],
      "nested attribute": [`${team} = @p0`, ["core"]],
      "nested attribute missing": [isNull(team), []],
      "IN on a nested attribute": [`ARRAY_CONTAINS(@p0, ${team})`, [["web", "ops"]]],
      "equality on a date": [`${at} = @p0`, [date]],
      "greater than a date": [`${at} > @p0`, [date]]
    };
    // A query sorted on one field: its filter, the sorted field and its direction. The documents without the field
    // are read apart, the others in the order of Cosmos DB: null, then numbers by value, then texts by code unit
    const orders: Record<string, [string, any[], string, "ASC" | "DESC"]> = {
      "ORDER BY a number ascending": ["true", [], score, "ASC"],
      "ORDER BY a number descending": ["true", [], score, "DESC"],
      "ORDER BY a text ascending": ["true", [], label, "ASC"],
      "ORDER BY a text descending": ["true", [], label, "DESC"],
      "ORDER BY a date ascending": ["true", [], at, "ASC"],
      "ORDER BY a date descending": ["true", [], at, "DESC"],
      "ORDER BY a nested attribute": ["true", [], team, "ASC"],
      "ORDER BY with a filter": [`${V("done")} = @p0`, [false], score, "DESC"],
      "ORDER BY with a filter on several values": [
        `(ARRAY_CONTAINS(@p0, ${kind}) AND ${score} > @p1)`,
        [["bug", "chore"], 0],
        score,
        "ASC"
      ]
    };
    // Sorted by the store: Cosmos DB only reads the filter
    const sorted: Record<string, [string, any[]]> = { "ORDER BY two attributes": ["true", []] };
    const values = (sql: { parameters?: any[] }) => sql.parameters!.map(({ value }) => value);
    expect(Object.keys({ ...filters, ...orders, ...sorted }).sort()).toEqual(
      QUERY_CASES.map(({ name }) => name).sort()
    );
    for (const { name, query } of QUERY_CASES) {
      const parsed = QL.parse(query);
      if (filters[name] ?? sorted[name]) {
        const [where, parameters] = filters[name] ?? sorted[name];
        const sql = cosmosQuery(sorted[name] ? { ...parsed, orderBy: undefined } : parsed);
        expect([sql.query, values(sql)], name).toEqual([`SELECT * FROM c WHERE ${where}`, parameters]);
        continue;
      }
      const [where, parameters, field, direction] = orders[name];
      const without = cosmosQuery(parsed, "undefined");
      expect([without.query, values(without)], name).toEqual([
        `SELECT * FROM c WHERE (${where}) AND NOT IS_DEFINED(${field})`,
        parameters
      ]);
      const holding = cosmosQuery(parsed, "defined");
      expect([holding.query, values(holding)], name).toEqual([
        `SELECT * FROM c WHERE (${where}) AND IS_DEFINED(${field}) ORDER BY ${field} ${direction}`,
        parameters
      ]);
    }
    // A value that is not a text, a number or a boolean is compared as it is
    expect(cosmosQuery({ filter: new QL.ComparisonExpression("!=", "name", null as any) } as any).query).toBe(
      `SELECT * FROM c WHERE (IS_DEFINED(${V("name")}) AND NOT IS_NULL(${V("name")}) AND ${V("name")} != @p0)`
    );
  }

  @test async orderedQueriesReadTheDocumentsWithoutTheFieldApart() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const raw = (store.getRepository(useModel("WebdaTest/Task")) as any).repository;
    const doc = (uuid: string) => raw.document(new (useModel("WebdaTest/Task"))({ uuid, name: uuid }));
    const uuids = (page: any) => page.results.map((item: any) => item.uuid);
    const calls = () => sdk.query.mock.calls.map(([{ query }, options]) => [/ORDER BY/.test(query), options]);
    const token = (part: number, inner?: string) =>
      Buffer.from(JSON.stringify([part, inner ?? null])).toString("base64url");

    // Ascending: the documents without the field first, and a page is filled from the next part
    sdk.query.mockClear();
    sdk.pages = [{ resources: [doc("a")] }, { resources: [doc("b"), doc("c")], continuationToken: 'c"1' }];
    let page = await raw.query("ORDER BY name ASC LIMIT 3");
    expect(uuids(page)).toEqual(["a", "b", "c"]);
    expect(page.continuationToken).toBe(token(1, 'c"1'));
    expect(calls()).toEqual([
      [false, { maxItemCount: 3, continuationToken: undefined }],
      [true, { maxItemCount: 2, continuationToken: undefined, enableQueryControl: true }]
    ]);
    // The token is text a query holds without escaping, and gives the token of Cosmos DB back
    expect(page.continuationToken).toMatch(/^[\w-]+$/);
    sdk.query.mockClear();
    sdk.pages = [{ resources: [doc("d")] }];
    page = await raw.query(`ORDER BY name ASC LIMIT 3 OFFSET "${page.continuationToken}"`);
    expect([uuids(page), page.continuationToken]).toEqual([["d"], undefined]);
    expect(calls()).toEqual([[true, { maxItemCount: 3, continuationToken: 'c"1', enableQueryControl: true }]]);

    // A full page at the end of a part: the next page starts the next part
    sdk.query.mockClear();
    sdk.pages = [{ resources: [doc("a"), doc("b")] }, { resources: [] }];
    page = await raw.query("ORDER BY name DESC LIMIT 2");
    expect([uuids(page), page.continuationToken]).toEqual([["a", "b"], token(1)]);
    page = await raw.query(`ORDER BY name DESC LIMIT 2 OFFSET "${page.continuationToken}"`);
    expect([uuids(page), page.continuationToken]).toEqual([[], undefined]);
    // Descending: the documents without the field last
    expect(calls()).toEqual([
      [true, { maxItemCount: 2, continuationToken: undefined, enableQueryControl: true }],
      [false, { maxItemCount: 2, continuationToken: undefined }]
    ]);

    // Without order there is one part
    sdk.pages = [{ resources: [doc("a")], continuationToken: "next" }];
    page = await raw.query("LIMIT 1");
    expect(page.continuationToken).toBe(token(0, "next"));
    for (const bad of [
      "next",
      token(1, "x"),
      token(-1),
      Buffer.from('{"a":1}').toString("base64url"),
      token(0, 5 as any)
    ]) {
      await expect(raw.query(`LIMIT 1 OFFSET "${bad}"`)).rejects.toBeInstanceOf(InvalidPageTokenError);
    }
  }

  @test async queriesSortedOnSeveralFieldsAreSortedByTheStore() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repo = store.getRepository(useModel("WebdaTest/Task"));
    const rows = [
      { uuid: "s1", name: "b", count: 1 },
      { uuid: "s2", name: "a", count: 2 },
      { uuid: "s3", name: "b", count: 3 },
      { uuid: "s4", count: 0 }
    ];
    for (const row of rows) await repo.create(row as any);
    sdk.query.mockClear();
    const walked: string[] = [];
    let token: string | undefined;
    do {
      const page = await repo.query(`ORDER BY name ASC, count DESC LIMIT 3${token ? ` OFFSET "${token}"` : ""}`);
      walked.push(...page.results.map((item: any) => item.uuid));
      token = page.continuationToken;
    } while (token);
    expect(walked).toEqual(["s4", "s2", "s3", "s1"]);
    expect(sdk.query.mock.calls.every(([{ query }]) => !/ORDER BY/.test(query))).toBe(true);
    // The query of a client is refused past what it may read
    await expect(
      runWithScanBudget(new ScanBudget({ maxItems: 2, maxTime: 60000 }), () =>
        repo.query("ORDER BY name ASC, count DESC")
      )
    ).rejects.toBeInstanceOf(ScanLimitError);
    for (const row of rows) await repo.delete(row.uuid);
    // Every page of the matches is read, as long as the budget of a client allows
    const raw = (repo as any).repository;
    const doc = (uuid: string) => raw.document(new (useModel("WebdaTest/Task"))({ uuid, name: uuid }));
    sdk.pages = [{ resources: [doc("p2")], continuationToken: "more" }, { resources: [doc("p1")] }];
    expect((await raw.query("ORDER BY name ASC, count DESC")).results.map((item: any) => item.uuid)).toEqual([
      "p1",
      "p2"
    ]);
    sdk.pages = Array.from({ length: 4 }, () => ({ resources: [], continuationToken: "more" }));
    await expect(
      runWithScanBudget(new ScanBudget({ maxItems: 2000, maxTime: 60000 }), () =>
        raw.query("ORDER BY name ASC, count DESC")
      )
    ).rejects.toBeInstanceOf(ScanLimitError);
    sdk.pages = [];
  }

  @test inequalityLeavesAbsentValuesOut() {
    const { query, parameters } = cosmosQuery(new QL.QueryValidator("name != 'x'").getQuery());
    expect(query).toBe(
      'SELECT * FROM c WHERE (IS_DEFINED(c["value"]["name"]) AND NOT IS_NULL(c["value"]["name"]) AND ' +
        '(NOT IS_STRING(c["value"]["name"]) OR c["value"]["name"] != @p0))'
    );
    expect(parameters).toEqual([{ name: "@p0", value: "x" }]);
  }

  @test emptyBooleanQueriesPreserveTheirMeaning() {
    for (const [filter, expected] of [
      [new QL.BooleanExpression(true), "true"],
      [new QL.BooleanExpression(false), "false"],
      [new QL.AndExpression([]), "true"],
      [new QL.OrExpression([]), "false"]
    ] as const) {
      expect(cosmosQuery({ filter } as any).query).toBe(`SELECT * FROM c WHERE ${expected}`);
    }
  }

  @test async limitZeroUninitializedClientAndStop() {
    const store = useDynamicService<CosmosStore>("Cosmos");
    const repo = store.getRepository(useModel("WebdaTest/Task"));
    expect(await repo.query("LIMIT 0")).toEqual({ results: [] });

    // Repository accessed before store.init() throws ServiceUnavailable
    const uninit = new CosmosStore(
      "UninitCosmos",
      new CosmosStoreParameters().load({
        endpoint: "https://example.documents.azure.com:443/",
        key: "key",
        database: "db",
        container: "items"
      })
    );
    const uninitRepo = uninit.getRepository(useModel("WebdaTest/Task"));
    await expect(uninitRepo.get("missing")).rejects.toThrow(/CosmosStore is not initialized/);

    // stop() disposes and clears client reference
    await store.stop();
    expect((store as any).client).toBeUndefined();
    await store.init();
  }
}
