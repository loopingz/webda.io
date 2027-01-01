import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as k8s from "@kubernetes/client-node";
import * as WebdaQL from "@webda/ql";
import {
  checkPagingUnderDeletes,
  checkAggregation,
  checkConditionalWrites,
  checkPathPatches,
  checkProtectedWrites,
  checkCriticalAttributes,
  checkCount,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkQueries,
  checkCreateWithoutPrimaryKey,
  checkCompareAndSet,
  checkModelIsolation,
  checkStoredTypes,
  checkTimestamps,
  WebdaApplicationTest
} from "@webda/core/lib/test";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  runWithScanBudget,
  ScanBudget,
  ScanLimitError,
  ServiceParameters,
  StoreNotFoundError,
  UpdateConditionFailError,
  useModel
} from "@webda/core";
import { FakeApiServer } from "../../test/apiserver.js";
import { getKubernetesApiClient } from "../utils/client.js";
import { KubernetesCrdExporter } from "../services/crdexporter.service.js";
import { describeNames, KubernetesRepository, toLabelValue } from "./kubernetesrepository.js";
import { KubernetesStore, KubernetesStoreParameters } from "./kubernetesstore.service.js";
import { CustomResources, WriteTracker } from "./resources.js";

/** A model without metadata */
class Row {
  uuid: string;
  [key: string]: any;
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/** Rows covering numbers, booleans, strings, missing fields, nulls and type mismatches (as the Postgres spec) */
const PARITY_ROWS = [
  { uuid: "r1", n: 1, s: "x", b: true, tags: ["x", 1] },
  { uuid: "r2", n: 5, s: "abc", b: false, tags: ["y"] },
  { uuid: "r3" },
  { uuid: "r4", n: "abc", s: 1, b: "true", tags: "x" },
  { uuid: "r5", s: null }
];
/** Queries whose results must be the same on every store */
const PARITY_QUERIES = [
  "n < 2",
  "n <= 1",
  "n = 1",
  "n != 1",
  "n > 1",
  "n >= 5",
  "n IN [1, 5]",
  "n = 'abc'",
  "b = TRUE",
  "b = FALSE",
  "b != TRUE",
  "s = 'x'",
  "s != 'x'",
  "s = 1",
  "s LIKE 'a%'",
  "s IS NULL",
  "n IS NOT NULL",
  "tags CONTAINS 'x'",
  "n < 2 OR b = TRUE"
];

/**
 * Simple model used to exercise the repository without the application metadata
 */
class Item {
  static Metadata = { Identifier: "Test/Item", Subclasses: [] as any[] };
  uuid: string;
  name?: string;
  count?: number;
  ready?: boolean;
  tags?: string[];
  items?: { id: string; value: number }[];
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/**
 * Subclass to verify the class filter
 */
class SubItem extends Item {
  static Metadata = { Identifier: "Test/SubItem", Subclasses: [] as any[] };
}
Item.Metadata.Subclasses.push(SubItem);

const GROUP = "test.webda.io";

/**
 * Wait until the condition holds
 * @param condition - checked every 5ms
 */
async function until(condition: () => boolean): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 5000) throw new Error("Timeout waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/**
 * Tests against an in-memory Kubernetes API server
 */
@suite
export class KubernetesStoreTest extends WebdaApplicationTest {
  declare api: FakeApiServer;
  declare config: any;
  declare store: KubernetesStore;
  declare repo: KubernetesRepository<any>;
  declare sub: KubernetesRepository<any>;

  async beforeEach() {
    await super.beforeEach();
    this.api = new FakeApiServer();
    this.config = await this.api.start();
    this.store = await this.registerService(
      new KubernetesStore(
        "k8s",
        this.parameters({ models: ["Webda/User"], statusFields: { "Webda/User": ["_mfaAttempts"] } })
      )
    )
      .resolve()
      .init();
    this.repo = this.repository(Item);
    this.sub = this.repository(SubItem);
  }

  async afterEach() {
    for (const name of ["cluster", "installer", "other"]) {
      delete this.webda.getServices()[name];
    }
    await this.api.stop();
  }

  /**
   * Store parameters on the fake API server
   * @param params - other parameters
   * @returns the parameters
   */
  parameters(params: any): KubernetesStoreParameters {
    return new KubernetesStoreParameters().load({ config: this.config, group: GROUP, ...params });
  }

  /**
   * A repository on the `items` resources
   * @param model - the model
   * @param options - fields mapping
   * @returns the repository
   */
  repository(model: any, options: any = {}): KubernetesRepository<any> {
    const resources = new CustomResources(getKubernetesApiClient({ config: this.config }, k8s.CustomObjectsApi), {
      group: GROUP,
      version: "v1",
      plural: "items",
      kind: "Item",
      namespace: "default"
    });
    return new KubernetesRepository(model, ["uuid"], resources, options).setTableRoot(Item as any);
  }

  /**
   * Stored resource of an item
   * @param name - the resource name
   * @returns the resource
   */
  stored(name: string): any {
    return this.api.resources.get(`${GROUP}/items/default/${name}`);
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(ServiceParameters.getStartReads(this.store.getParameters() as any).sort(), [
      "aggregationFallback",
      "config",
      "conflictTimeout",
      "context",
      "group",
      "installCrds",
      "labelFields",
      "maxGroups",
      "models",
      "namespace",
      "scope",
      "serverFieldsFromSpec",
      "statusFields",
      "strict",
      "timeout",
      "typeCheck",
      "version",
      "watch"
    ]);
  }

  @test
  async compositeKeyNames() {
    const resources = new CustomResources(getKubernetesApiClient({ config: this.config }, k8s.CustomObjectsApi), {
      group: GROUP,
      version: "v1",
      plural: "items",
      kind: "Item",
      namespace: "default"
    });
    const repo: any = new KubernetesRepository(Row as any, ["a", "b"], resources, {}, ".").setTableRoot(Row as any);
    await repo.create(new Row({ a: "x", b: "y", n: 1 }));
    assert.ok(this.stored("x.y"));
    // A resource created outside the store, whose name is not a key of the model
    await resources.create({
      apiVersion: `${GROUP}/v1`,
      kind: "Item",
      metadata: { name: "x.y.z" },
      spec: { n: 2 }
    } as any);
    assert.deepStrictEqual(
      (await repo.query("")).results.map((r: any) => [r.a, r.b]),
      [["x", "y"]]
    );
    assert.throws(() => repo.parseUID("x.y.z"), /Invalid UID/);
    // The separator inside a value is escaped, which is not a Kubernetes name: the write is refused
    await assert.rejects(() => repo.create(new Row({ a: "x.1", b: "y" })), /Invalid primary key/);
    // Nor is a resource named with the fields joined the one of the key: names have no former form
    await resources.create({
      apiVersion: `${GROUP}/v1`,
      kind: "Item",
      metadata: { name: "x.1.y" },
      spec: { a: "x.1", b: "y" }
    } as any);
    await assert.rejects(() => repo.get({ a: "x.1", b: "y" }), /Invalid primary key/);
    const former: any[] = [];
    for await (const entry of repo.formerUIDs()) former.push(entry);
    assert.deepStrictEqual(former, []);
  }

  @test
  params() {
    assert.throws(() => new KubernetesStoreParameters().load({}), /A group is required/);
    const params = new KubernetesStoreParameters().load({ group: GROUP });
    assert.strictEqual(params.version, "v1");
    assert.strictEqual(params.namespace, "default");
    assert.strictEqual(params.scope, "Namespaced");
    assert.strictEqual(params.timeout, 10000);
    assert.strictEqual(params.installCrds, false);
    assert.strictEqual(toLabelValue("a.b-c_d"), "a.b-c_d");
    assert.strictEqual(toLabelValue(12), "12");
    assert.strictEqual(toLabelValue(true), "true");
    assert.strictEqual(toLabelValue("a b"), undefined);
    assert.strictEqual(toLabelValue("-a"), undefined);
    assert.strictEqual(toLabelValue("a".repeat(64)), undefined);
    assert.strictEqual(toLabelValue({}), undefined);
    // Tracked writes are consumed once and expire
    const tracker = new WriteTracker(10);
    tracker.record("a", "1");
    tracker.record("a", undefined);
    assert.strictEqual(tracker.consume("a", "1"), true);
    assert.strictEqual(tracker.consume("a", "1"), false);
    assert.strictEqual(tracker.consume("a", undefined), false);
    tracker.record("b", "2");
    // A sweep keeps the entries not expired yet
    (tracker as any).nextSweep = 0;
    tracker.record("kept", "1");
    assert.strictEqual(tracker.consume("b", "2"), true);
    tracker.record("b", "2");
    const now = Date.now();
    while (Date.now() < now + 15);
    tracker.record("c", "3");
    assert.strictEqual(tracker.consume("b", "2"), false, "expired");
    assert.strictEqual(tracker.consume("c", "3"), true);
  }

  @test
  async aggregationConformance() {
    await checkAggregation(this.repository(Item) as any, { native: false });
  }

  @test
  async protectedWrites() {
    for (const options of [{}, { statusFields: ["_balance", "_rights"], labelFields: ["note"] }]) {
      await checkProtectedWrites(model => this.repository(model, options) as any);
      this.api.resources.clear();
    }
  }

  @test
  async pathPatches() {
    for (const options of [{}, { statusFields: ["meta"], labelFields: ["note"] }]) {
      await checkPathPatches(this.repository(Item, options) as any, { data: index => ({ uuid: `path${index}` }) });
      this.api.resources.clear();
    }
  }

  @test
  async criticalAttributes() {
    // Stored in the spec, or in the status as the fields only the application writes
    for (const options of [{}, { serverFields: ["__token", "credential"] }]) {
      await checkCriticalAttributes(model => this.repository(model, options) as any);
      this.api.resources.clear();
    }
  }

  @test({ timeout: 30000 })
  async conditionalWrites() {
    // Status and spec are two resources of the API: a condition covers the one it is written with
    for (const options of [{}, { statusFields: ["counter"], labelFields: ["note"] }]) {
      await checkConditionalWrites(this.repository(Item, options) as any, {
        data: index => ({ uuid: `cond${index}` })
      });
      this.api.resources.clear();
    }
  }

  @test
  async modelIsolation() {
    /** A model sharing the resources without extending the other one */
    class Other extends Item {
      static Metadata = { Identifier: "Test/Other", Subclasses: [] as any[] };
    }
    await checkModelIsolation(this.repo as any, this.repository(Other) as any, {
      data: index => ({ uuid: `iso${index}` })
    });
    await checkStoredTypes(
      this.repo as any,
      {
        seed: async (name, { uuid, __type, ...spec }) => {
          await this.repo.create({ uuid });
          const resource = this.stored(name);
          Object.assign(resource, { spec });
          resource.metadata.labels = {};
          resource.metadata.annotations = __type === undefined ? {} : { "webda.io/model": __type };
        },
        type: async name => this.stored(name).metadata.annotations["webda.io/model"]
      },
      { data: index => ({ uuid: `type${index}` }) }
    );
  }

  @test
  async storedTypeOfAFailingServer() {
    const repository: any = this.repository(Item);
    repository.resources = {
      get: async () => {
        throw new Error("Unavailable");
      }
    };
    await assert.rejects(() => repository.storedTypeAt("x"), /Unavailable/);
  }

  @test
  async countConformance() {
    await checkCount(this.repository(Item) as any, { native: false });
  }

  @test
  async queryConformance() {
    await checkQueries(this.repository(Item) as any);
  }

  @test
  async valueConformance() {
    await checkIncrements(this.repository(Item) as any, { data: index => ({ uuid: `inc${index}` }) });
    await checkEmptyValues(this.repository(Item) as any, { data: index => ({ uuid: `empty${index}` }) });
  }

  @test
  async upsertAndErrorConformance() {
    await checkUpserts(this.repository(Item) as any);
    await checkErrors(this.repository(Item) as any, { data: index => ({ uuid: `err${index}` }) });
  }

  @test
  async crud() {
    const item = await this.repo.create({ uuid: "i1", name: "first", count: 1 });
    assert.ok(item instanceof Item);
    await assert.rejects(() => this.repo.create({ uuid: "i1" }), /Already exists: i1/);
    // create without save does not persist
    await this.repo.create({ uuid: "i2" }, false);
    assert.strictEqual(await this.repo.exists("i2"), false);
    assert.strictEqual(await this.repo.exists("i1"), true);
    // The key is the name, the model in an annotation and a label
    assert.deepStrictEqual(this.stored("i1").spec, { name: "first", count: 1 });
    assert.strictEqual(this.stored("i1").metadata.annotations["webda.io/model"], "Test/Item");
    assert.strictEqual(this.stored("i1").metadata.labels["webda.io/model"], "Test.Item");
    for (const operation of [() => this.repo.create({ uuid: "Not_A_Name" }), () => this.repo.get("../secrets/a")]) {
      await assert.rejects(
        operation,
        (err: any) => err.getResponseCode?.() === 400 && /Invalid primary key: a Kubernetes name/.test(err.message)
      );
    }

    const got = await this.repo.get("i1");
    assert.ok(got instanceof Item);
    assert.strictEqual(got.name, "first");
    assert.strictEqual(got.uuid, "i1");
    assert.strictEqual(got.__type, "Test/Item");
    assert.ok(!Object.keys(got).includes("__type"));
    await assert.rejects(() => this.repo.get("unknown"), /Not found: unknown/);

    await this.repo.update({ uuid: "i1", name: "second", count: 1 }, "name", "first");
    assert.strictEqual((await this.repo.get("i1")).name, "second");
    await assert.rejects(
      () => this.repo.update({ uuid: "i1", name: "third" }, "name", "first"),
      UpdateConditionFailError
    );
    await assert.rejects(() => this.repo.update({ uuid: "unknown", name: "third" }), StoreNotFoundError);

    await this.repo.patch("i1", { count: 5 } as any);
    await this.repo.patch("i1", { name: "patched" }, "count", 5);
    let current = await this.repo.get("i1");
    assert.strictEqual(current.count, 5);
    assert.strictEqual(current.name, "patched");
    await assert.rejects(() => this.repo.patch("i1", { name: "no" }, "count", 3), UpdateConditionFailError);

    await this.repo.removeAttribute("i1", "name");
    assert.strictEqual((await this.repo.get("i1")).name, undefined);
    // An absent field is expected with undefined
    await this.repo.patch("i1", { name: "once" }, "name", undefined);
    await assert.rejects(() => this.repo.patch("i1", { name: "twice" }, "name", undefined), UpdateConditionFailError);
    await assert.rejects(() => this.repo.removeAttribute("i1", "count", "count", 1), UpdateConditionFailError);
    await assert.rejects(() => this.repo.removeAttribute("unknown", "count"), StoreNotFoundError);

    await this.repo.incrementAttributes("i1", ["count", { property: "count", value: 2 }] as any);
    assert.strictEqual((await this.repo.get("i1")).count, 8);
    await this.repo.incrementAttributes("i1", { count: -3 } as any);
    current = await this.repo.get("i1");
    assert.strictEqual(current.count, 5);
    await assert.rejects(() => this.repo.incrementAttributes("unknown", ["count"] as any), StoreNotFoundError);
    await assert.rejects(
      () => this.repo.incrementAttributes("i1", ["count"] as any, "count", 0),
      UpdateConditionFailError
    );

    await assert.rejects(() => this.repo.delete("i1", "count", 0), UpdateConditionFailError);
    await this.repo.delete("i1", "count", 5);
    assert.strictEqual(await this.repo.exists("i1"), false);
    await assert.rejects(() => this.repo.delete("i1", "count", 5), UpdateConditionFailError);
    // Deleting an unknown item without condition is silent
    await this.repo.delete("i1");
  }

  @test
  async collections() {
    await this.repo.create({ uuid: "c1" });
    await this.repo.upsertItemToCollection("c1", "items", { id: "a", value: 1 });
    await this.repo.upsertItemToCollection("c1", "items", { id: "b", value: 2 });
    await this.repo.upsertItemToCollection("c1", "items", { id: "b2", value: 3 }, 1, "id", "b");
    assert.deepStrictEqual((await this.repo.get("c1")).items, [
      { id: "a", value: 1 },
      { id: "b2", value: 3 }
    ]);
    await this.repo.upsertItemToCollection("c1", "items", { id: "a2", value: 4 }, 0);
    await assert.rejects(
      () => this.repo.upsertItemToCollection("c1", "items", { id: "x", value: 0 }, 1, "id", "b"),
      UpdateConditionFailError
    );
    await assert.rejects(
      () => this.repo.upsertItemToCollection("unknown", "items", { id: "x", value: 0 }),
      StoreNotFoundError
    );

    await assert.rejects(
      () => this.repo.deleteItemFromCollection("c1", "items", 0, "id", "a"),
      UpdateConditionFailError
    );
    await this.repo.deleteItemFromCollection("c1", "items", 0, "id", "a2");
    assert.deepStrictEqual((await this.repo.get("c1")).items, [{ id: "b2", value: 3 }]);
    await this.repo.deleteItemFromCollection("c1", "items", 0);
    assert.deepStrictEqual((await this.repo.get("c1")).items, []);
    await assert.rejects(() => this.repo.deleteItemFromCollection("unknown", "items", 0), StoreNotFoundError);
  }

  @test
  async statusAndLabels() {
    const repo = this.repository(Item, { statusFields: ["ready", "count"], labelFields: ["name", "ready"] });
    await repo.create({ uuid: "s1", name: "web", count: 1, ready: true });
    await repo.create({ uuid: "s2", name: "db", ready: false });
    let resource = this.stored("s1");
    assert.deepStrictEqual(resource.spec, { name: "web" });
    assert.deepStrictEqual(resource.status, { count: 1, ready: true });
    assert.strictEqual(resource.metadata.labels.name, "web");
    assert.strictEqual(resource.metadata.labels.ready, "true");
    const item = await repo.get("s1");
    assert.strictEqual(item.count, 1);
    assert.strictEqual(item.ready, true);

    // A status change only writes the status
    const generation = resource.metadata.generation;
    this.api.requests = [];
    await repo.incrementAttributes("s1", ["count"] as any);
    assert.deepStrictEqual(
      this.api.requests.map(r => `${r.method} ${r.path.split("/").slice(-2).join("/")}`),
      ["GET items/s1", "PUT s1/status"]
    );
    resource = this.stored("s1");
    assert.strictEqual(resource.status.count, 2);
    assert.strictEqual(resource.metadata.generation, generation);

    // The status keys the model does not own are kept, and not loaded
    this.stored("s1").status.observedGeneration = 7;
    await repo.incrementAttributes("s1", ["count"] as any);
    assert.deepStrictEqual(this.stored("s1").status, { count: 3, ready: true, observedGeneration: 7 });
    assert.strictEqual((await repo.get("s1")).observedGeneration, undefined);

    // A spec change bumps the generation and updates the labels
    await repo.patch("s1", { name: "front" });
    resource = this.stored("s1");
    assert.strictEqual(resource.metadata.generation, generation + 1);
    assert.strictEqual(resource.metadata.labels.name, "front");
    await repo.removeAttribute("s1", "name");
    assert.strictEqual(this.stored("s1").metadata.labels.name, undefined);
    await assert.rejects(() => repo.patch("s1", { name: "not a label" }), /Invalid value of the label field 'name'/);

    // Equality on label fields is filtered by the API server
    this.api.requests = [];
    let res = await repo.query("ready = FALSE AND name IN ['db', 'web']");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["s2"]
    );
    assert.strictEqual(this.api.requests[0].query.get("labelSelector"), "ready=false,name in (db,web)");
    // Other conditions are evaluated in memory
    this.api.requests = [];
    res = await repo.query("ready = FALSE OR count > 1");
    assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), ["s1", "s2"]);
    assert.strictEqual(this.api.requests[0].query.get("labelSelector"), null);
  }

  @test
  async conflicts() {
    const repo = this.repository(Item);
    await repo.create({ uuid: "x", count: 0 });
    // Concurrent read-modify-writes conflict and are sent again, whatever their number: no increment is lost
    await Promise.all(Array.from({ length: 24 }, () => repo.incrementAttributes("x", ["count"] as any)));
    assert.strictEqual((await repo.get("x")).count, 24);
    // A write of a resource that keeps changing stops after its time
    const limited = this.repository(Item, { conflictTimeout: 100 });
    this.api.failures = Array.from({ length: 1000 }, () => ({ method: "PUT", code: 409 }));
    await assert.rejects(
      () => limited.patch("x", { name: "a" }),
      (err: any) => err.code === 409
    );
    assert.ok(this.api.failures.length < 999, "the write should be sent again during its time");
    // Once is sent again
    this.api.failures = [{ method: "PUT", code: 409 }];
    await limited.patch("x", { name: "b" });
    assert.strictEqual((await repo.get("x")).name, "b");
    // A delete with a condition retries when the object changed in between
    this.api.failures = [{ method: "DELETE", code: 409 }];
    await repo.delete("x", "count", 24);
    assert.strictEqual(await repo.exists("x"), false);
    // Other errors are not retried
    this.api.failures = [500];
    await assert.rejects(
      () => repo.get("x"),
      (err: any) => err.code === 500
    );
  }

  @test
  async queryIsNull() {
    for (const [uuid, extra] of [
      ["null", { name: null }],
      ["missing", {}],
      ["set", { name: "set" }]
    ] as const) {
      await this.repo.create({ uuid, ...extra });
    }
    const uuids = async (query: string) => (await this.repo.query(query)).results.map(r => r.uuid).sort();
    assert.deepStrictEqual(await uuids("name IS NULL"), ["missing", "null"]);
    assert.deepStrictEqual(await uuids("name IS NOT NULL"), ["set"]);
    assert.deepStrictEqual(await uuids("name IS NULL AND uuid = 'null'"), ["null"]);
  }

  @test
  async bulkStatements() {
    for (let i = 0; i < 6; i++) {
      await this.repo.create({ uuid: `b${i}`, name: i % 2 ? "odd" : "even", count: i });
    }
    await this.sub.create({ uuid: "s1", name: "odd", count: 100 });
    const events = new EventRepository(Item as any, ["uuid"], this.repo as any);
    const seen: string[] = [];
    for (const name of ["Delete", "Deleted", "Patch", "Patched", "Update", "Updated", "PartialUpdated"]) {
      events.on(name as any, () => seen.push(name));
    }
    // query / iterate are SELECT only
    for (const statement of ["DELETE", "UPDATE SET name = 'x'", "SELECT name"]) {
      await assert.rejects(() => this.repo.query(statement), WebdaQL.WebdaQLError, statement);
    }
    // UPDATE: several fields, dotted target, bound parameters; the WHERE field changes
    assert.strictEqual(
      await events.updateMany("UPDATE SET name = :n, profile.level = :l WHERE name = 'odd' AND count < :max", {
        n: "even",
        l: 3,
        max: 10
      }),
      3
    );
    const b1: any = await this.repo.get("b1");
    assert.strictEqual(b1.name, "even");
    assert.deepStrictEqual(b1.profile, { level: 3 });
    assert.strictEqual(((await this.sub.get("s1")) as any).name, "odd");
    // LIMIT
    assert.strictEqual(await events.updateMany("UPDATE SET count = 0 WHERE count > 0 AND count < 3 LIMIT 5"), 2);
    assert.strictEqual(await events.updateMany("UPDATE SET name = 'limited' WHERE count < 100 LIMIT 1"), 1);
    assert.strictEqual((await this.repo.query("name = 'limited'")).results.length, 1);
    assert.strictEqual((await this.repo.query("count = 0")).results.length, 3);
    await assert.rejects(() => events.updateMany("UPDATE SET uuid = 'x'"), /primary key/);
    await assert.rejects(() => events.updateMany("UPDATE SET __type = 'x'"), /reserved field/);
    // DELETE with LIMIT, with WHERE, without WHERE (the subclass repository only sees its own rows)
    assert.strictEqual(await events.deleteMany("DELETE WHERE count = ? LIMIT 2", [0]), 2);
    assert.strictEqual(await events.deleteMany("DELETE WHERE count >= 3 AND count < 100"), 3);
    assert.strictEqual(await this.sub.deleteMany("DELETE"), 1);
    assert.strictEqual((await this.repo.query("")).results.length, 1);
    assert.strictEqual(await events.deleteMany("DELETE LIMIT 0"), 0);
    assert.deepStrictEqual(seen, [], "bulk statements emit no per-object event");
  }

  @test
  async queryParityWithMemory() {
    const repo = this.repository(Row);
    const memory = new MemoryRepository<any>(Row as any, ["uuid"]);
    for (const row of PARITY_ROWS) {
      await repo.create({ ...row });
      await memory.create(new Row({ ...row }));
    }
    const uuids = async (r: any, q: string) => (await r.query(q)).results.map((o: any) => o.uuid).sort();
    for (const query of PARITY_QUERIES) {
      assert.deepStrictEqual(await uuids(repo, query), await uuids(memory, query), query);
    }
  }

  @test
  async parentWritesKeepTheChildType() {
    await this.sub.create({ uuid: "s1", name: "a" });
    await this.sub.create({ uuid: "s2", name: "b" });
    await this.sub.create({ uuid: "s3", name: "c" });
    // Plain data (ModelRef.update), with a forged `__type` key, and an instance read through the parent
    await this.repo.update({ uuid: "s1", name: "plain" });
    await this.repo.update({ uuid: "s2", name: "forged", __type: "Test/Item" });
    await this.repo.update(await this.repo.get("s3"));
    assert.deepStrictEqual((await this.sub.query("")).results.map((r: any) => r.uuid).sort(), ["s1", "s2", "s3"]);
    assert.strictEqual(((await this.sub.get("s1")) as any).name, "plain");
    assert.deepStrictEqual(
      ["s1", "s2", "s3"].map(name => this.stored(name).metadata.annotations["webda.io/model"]),
      ["Test/SubItem", "Test/SubItem", "Test/SubItem"]
    );
    // An instance of a class writes its own type
    await this.repo.update(new Item({ uuid: "s1" }));
    assert.deepStrictEqual((await this.sub.query("")).results.map((r: any) => r.uuid).sort(), ["s2", "s3"]);
  }

  @test
  async query() {
    for (let i = 0; i < 10; i++) {
      await this.repo.create({ uuid: `q${i}`, name: `name${i}`, count: i, tags: i % 2 ? ["odd"] : ["even"] });
    }
    await this.sub.create({ uuid: "s1", name: "sub", count: 100 });
    // A resource created with kubectl (no model annotation) belongs to the root model
    this.api.resources.set(`${GROUP}/items/default/legacy`, {
      apiVersion: `${GROUP}/v1`,
      kind: "Item",
      metadata: { name: "legacy", namespace: "default", resourceVersion: "1" },
      spec: { count: 200 }
    });

    let res = await this.repo.query("count >= 5 AND count < 8");
    assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), ["q5", "q6", "q7"]);
    res = await this.repo.query("tags CONTAINS 'odd' ORDER BY count DESC LIMIT 2");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q9", "q7"]
    );
    assert.strictEqual(res.continuationToken, "2");
    res = await this.repo.query(`tags CONTAINS 'odd' ORDER BY count DESC LIMIT 2 OFFSET '${res.continuationToken}'`);
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q5", "q3"]
    );
    res = await this.repo.query("name LIKE 'name1%'");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q1"]
    );
    res = await this.repo.query("FALSE");
    assert.strictEqual(res.results.length, 0);
    // Parent sees subclasses and resources without model
    res = await this.repo.query("count >= 100");
    assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), ["legacy", "s1"]);
    assert.ok(res.results.find(r => r.uuid === "s1") instanceof SubItem);
    // Subclass only sees its own resources
    res = await this.sub.query("");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["s1"]
    );

    // Iterate goes through all pages
    const all = [];
    for await (const item of this.repo.iterate("count < 10 LIMIT 3")) {
      all.push(item.uuid);
    }
    assert.strictEqual(all.length, 10);
    // The list is paginated
    this.api.requests = [];
    await (this.repo as any).resources.listAll(undefined, 4);
    assert.deepStrictEqual(
      this.api.requests.map(r => r.query.get("continue")),
      [null, "4", "8"]
    );
  }

  @test
  async queryWithinAScanBudget() {
    for (let i = 0; i < 10; i++) {
      await this.repo.create({ uuid: `q${i}`, name: `name${i}`, count: i });
    }
    // Pages of 4 resources
    const resources = (this.repo as any).resources;
    const listAll = resources.listAll.bind(resources);
    let wait = 0;
    resources.listAll = (selector: any, _size: any, goesOn: any) =>
      listAll(selector, 4, (read: number) => {
        if (wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
        goesOn?.(read);
      });
    const within = (limits: { maxItems: number; maxTime: number }, query: string) =>
      runWithScanBudget(new ScanBudget(limits), () => this.repo.query(query));
    try {
      assert.strictEqual((await within({ maxItems: 100, maxTime: 60_000 }, "count >= 0")).results.length, 10);
      // The last request of a list is not followed by another one
      assert.strictEqual((await within({ maxItems: 9, maxTime: 60_000 }, "LIMIT 2")).results.length, 2);
      // More resources than a query reads: refused before the next request
      this.api.requests = [];
      await assert.rejects(
        () => within({ maxItems: 7, maxTime: 60_000 }, "LIMIT 2"),
        (err: any) =>
          err instanceof ScanLimitError &&
          err.message === "More than 7 resources, or 60000 ms, to list: use a narrower query"
      );
      assert.strictEqual(this.api.requests.length, 2);
      // A list that takes longer than a query may
      wait = 3;
      this.api.requests = [];
      await assert.rejects(() => within({ maxItems: 100, maxTime: 1 }, "count >= 0"), ScanLimitError);
      assert.strictEqual(this.api.requests.length, 1);
      wait = 0;
      // A query of the application lists them all
      assert.strictEqual((await this.repo.query("count >= 0")).results.length, 10);
    } finally {
      delete resources.listAll;
    }
    // Each request of a list asks for what is left when it is sent
    let size: any;
    resources.listAll = (selector: any, pageSize: any, goesOn: any) => {
      size = pageSize;
      return listAll(selector, pageSize, goesOn);
    };
    try {
      await within({ maxItems: 700, maxTime: 60_000 }, "LIMIT 2");
      assert.deepStrictEqual([size(0), size(500), size(699), size(700)], [500, 200, 1, 1]);
    } finally {
      delete resources.listAll;
    }
    this.api.requests = [];
    assert.strictEqual((await resources.listAll(undefined, (read: number) => (read ? 2 : 6))).length, 10);
    assert.deepStrictEqual(
      this.api.requests.map(request => request.query.get("limit")),
      ["6", "2", "2"]
    );
    // The queries run with one budget share what they may list, and the pages of one query list once
    const budget = new ScanBudget({ maxItems: 15, maxTime: 60_000 });
    this.api.requests = [];
    const first = await runWithScanBudget(budget, () => this.repo.query("count >= 0 LIMIT 4"));
    assert.strictEqual(first.results.length, 4);
    // What is listed is counted, not what is evaluated after it
    assert.strictEqual(budget.used, 10);
    const second = await runWithScanBudget(budget, () =>
      this.repo.query(`count >= 0 LIMIT 4 OFFSET "${first.continuationToken}"`)
    );
    assert.deepStrictEqual(
      [...first.results, ...second.results].map((item: any) => item.uuid),
      ["q0", "q1", "q2", "q3", "q4", "q5", "q6", "q7"]
    );
    assert.deepStrictEqual([budget.used, this.api.requests.length], [10, 1]);
    // Another query lists no more than what is left, and is refused when more follows
    const other = this.repository(Item);
    this.api.requests = [];
    await assert.rejects(() => runWithScanBudget(budget, () => other.query("LIMIT 2")), ScanLimitError);
    assert.deepStrictEqual(
      this.api.requests.map(request => request.query.get("limit")),
      ["5"]
    );
    // Once nothing is left, a request still reads something
    budget.take(100);
    this.api.requests = [];
    await assert.rejects(() => runWithScanBudget(budget, () => this.repository(Item).query("LIMIT 1")), ScanLimitError);
    assert.deepStrictEqual(
      this.api.requests.map(request => request.query.get("limit")),
      ["1"]
    );
  }

  @test
  async pagesSurviveDeletes() {
    await checkPagingUnderDeletes(this.repository(Item) as any);
  }

  @test
  async rootModels() {
    const User = useModel("Webda/User");
    class Child extends CoreModel {}
    class Loose extends CoreModel {}
    // Ancestors can be listed by identifier, the ones the store does not hold are skipped
    this.registerModel(Child as any, "Test/Child", {
      Identifier: "Test/Child",
      Ancestors: ["Test/NotStored", "Webda/User"]
    } as any);
    assert.strictEqual(this.store.getRootModel(useModel("Test/Child")), User);
    // Partial metadata: no ancestors nor subclasses
    this.registerModel(Loose as any, "Test/Loose", {
      Identifier: "Test/Loose",
      Plural: "Looses",
      PrimaryKey: ["uuid"],
      Schemas: {}
    } as any);
    assert.throws(() => this.store.getRootModel(useModel("Test/Loose")), /Test\/Loose is not handled by the store k8s/);
    const crd = this.store.getCrd(useModel("Test/Loose"));
    assert.strictEqual(crd.metadata.name, "looses.test.webda.io");
    assert.strictEqual(
      crd.spec.versions[0].schema.openAPIV3Schema.properties!.spec["x-kubernetes-preserve-unknown-fields"],
      true
    );
  }

  @test
  async repositoryEdgeCases() {
    const repo = this.repository(Item, { statusFields: ["ready"], labelFields: ["name"], conflictTimeout: 30 });
    // A resource created without status (e.g. with kubectl): a spec change does not write the status
    this.api.resources.set(`${GROUP}/items/default/bare`, {
      apiVersion: `${GROUP}/v1`,
      kind: "Item",
      metadata: { name: "bare", namespace: "default", resourceVersion: "1" },
      spec: { count: 1 }
    });
    this.api.requests = [];
    await repo.patch("bare", { count: 2 });
    assert.deepStrictEqual(
      this.api.requests.map(r => `${r.method} ${r.path.split("/").slice(-2).join("/")}`),
      ["GET items/bare", "PUT items/bare"]
    );
    assert.strictEqual(this.stored("bare").spec.count, 2);
    assert.strictEqual(this.stored("bare").status, undefined);

    // An API error while reading the object to change is not a missing object
    this.api.failures = [500];
    await assert.rejects(
      () => repo.patch("bare", { count: 3 }),
      (err: any) => err.code === 500
    );
    // A model without metadata is named after its resources
    await assert.rejects(
      () => this.repository(Row).upsertItemToCollection("missing", "items", { id: "a" }),
      (err: any) => err instanceof StoreNotFoundError && /items/.test(err.message)
    );

    // Deleting a missing object is a no-op, unless a condition was expected to hold
    await repo.delete("missing");
    await assert.rejects(() => repo.delete("missing", "count", 2), UpdateConditionFailError);
    // Deleted by someone else between the condition check and the delete
    this.api.failures = [{ method: "DELETE", code: 404 }];
    await assert.rejects(() => repo.delete("bare", "count", 2), UpdateConditionFailError);
    // Without condition, it is then done
    this.api.failures = [{ method: "DELETE", code: 404 }];
    await repo.delete("bare");
    // Other errors are thrown, and a conflict once its time is over
    this.api.failures = [{ method: "DELETE", code: 500 }];
    await assert.rejects(
      () => repo.delete("bare"),
      (err: any) => err.code === 500
    );
    this.api.failures = Array.from({ length: 1000 }, () => ({ method: "DELETE", code: 409 }));
    await assert.rejects(
      () => repo.delete("bare"),
      (err: any) => err.code === 409
    );
    this.api.failures = [];
    assert.strictEqual(await repo.exists("bare"), true);

    // Only values valid as labels, with = or IN, are filtered by the API server
    await repo.create({ uuid: "web", name: "web" });
    for (const [query, selector, results] of [
      ["name = 'not a label'", null, []],
      ["name != 'web'", null, []],
      ["name IS NULL", null, ["bare"]],
      ["name IN ['not a label', 'web']", null, ["web"]],
      ["name IN ['db', 'web']", "name in (db,web)", ["web"]]
    ] as const) {
      this.api.requests = [];
      const res = await repo.query(query);
      assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), results, query);
      assert.strictEqual(this.api.requests[0].query.get("labelSelector"), selector, query);
    }
    // Bound parameters
    this.api.requests = [];
    const res = await repo.query("name = :name", { name: "web" });
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["web"]
    );
    assert.strictEqual(this.api.requests[0].query.get("labelSelector"), "name=web");
  }

  @test
  async storeIntegration() {
    const User = useModel("Webda/User");
    const repo = this.store.getRepository(User);
    assert.ok(repo instanceof EventRepository);
    assert.strictEqual(this.store.getRepository(User), repo, "repository should be cached");
    const user = await repo.create(<any>{ uuid: "u1", displayName: "u1@webda.io", _mfaAttempts: 2 });
    assert.strictEqual((await repo.get("u1" as any)).displayName, "u1@webda.io");
    assert.strictEqual(user.uuid, "u1");
    const res = await repo.query("displayName = 'u1@webda.io'");
    assert.strictEqual(res.results.length, 1);
    const resource = this.api.resources.get(`${GROUP}/users/default/u1`)!;
    assert.strictEqual(resource.kind, "User");
    assert.strictEqual(resource.spec.displayName, "u1@webda.io");
    assert.strictEqual(resource.status._mfaAttempts, 2);
    assert.deepStrictEqual(
      this.store.getCrds().map(crd => crd.metadata.name),
      ["users.test.webda.io"]
    );
    assert.throws(() => this.store.getRootModel(useModel("Webda/Ident")), /not handled by the store k8s/);
    await this.store.__clean();
    assert.strictEqual(this.api.list(GROUP, "users").length, 0);
  }

  /**
   * Repository of the reservations: `_owner` and `_paid` are written by the application, `secret` is server-only,
   * `rank` belongs to a subclass and `badge` is a behavior
   * @param params - other parameters of the store
   * @returns the store and the repository
   */
  async reservations(params: any = {}): Promise<{ store: KubernetesStore; repo: any; root: any; vip: any }> {
    class Reservation extends CoreModel {
      /** @returns the attributes a client cannot write */
      static getProtectedAttributes() {
        return ["_paid"];
      }
    }
    class VipReservation extends Reservation {}
    const string = { type: "string" };
    const metadata = (name: string, extra: any, others: any) =>
      ({
        Identifier: `Test/${name}`,
        Plural: `${name}s`,
        PrimaryKey: ["uuid"],
        Ancestors: [],
        Subclasses: [],
        Relations: { behaviors: [{ attribute: "badge", behavior: "Test/Badge" }] },
        Schemas: {
          Stored: {
            type: "object",
            properties: {
              uuid: string,
              name: string,
              _owner: { type: "string", readOnly: true },
              secret: string,
              ...extra
            }
          },
          ServerOnly: { type: "object", properties: { secret: { serverOnly: true } } }
        },
        ...others
      }) as any;
    this.registerModel(
      VipReservation as any,
      "Test/VipReservation",
      metadata("VipReservation", { rank: { type: "string", readOnly: true } }, { Ancestors: [Reservation] })
    );
    this.registerModel(
      Reservation as any,
      "Test/Reservation",
      metadata("Reservation", {}, { Subclasses: [VipReservation] })
    );
    const store = await this.registerService(
      new KubernetesStore("other", this.parameters({ models: ["Test/Reservation"], ...params }))
    )
      .resolve()
      .init();
    return { store, repo: store.getRepository(Reservation as any), root: Reservation, vip: VipReservation };
  }

  /**
   * A resource written by a user, with no model annotation
   * @param name - its name
   * @param spec - its spec
   * @param annotations - its annotations
   * @returns the stored resource
   */
  applied(name: string, spec: any, annotations?: any): any {
    const resource: any = {
      apiVersion: `${GROUP}/v1`,
      kind: "Reservation",
      metadata: {
        name,
        namespace: "default",
        generation: 1,
        resourceVersion: `${++this.api.resourceVersion}`,
        ...(annotations ? { annotations } : {})
      },
      spec
    };
    this.api.resources.set(`${GROUP}/reservations/default/${name}`, resource);
    return resource;
  }

  @test
  async specIsTheInputOfAUser() {
    const { store, repo, root, vip } = await this.reservations();
    const logs: string[] = [];
    this.stub(store, "log").callsFake((level: any, ...args: any[]) => void logs.push([level, ...args].join(" ")));
    this.applied(
      "mine",
      JSON.parse(
        `{"name":"n","_owner":"admin","_paid":true,"secret":"s","badge":{},"rank":"gold","uuid":"other",` +
          `"__type":"Test/VipReservation","$serializer":{"type":"Map"},"value":{"name":"x"},"__proto__":{"a":1},"toString":"x"}`
      )
    );
    const mine = await repo.get("mine");
    assert.ok(!(mine instanceof vip), "the spec does not choose the model");
    assert.strictEqual(mine.uuid, "mine");
    assert.strictEqual(mine.name, "n");
    for (const field of ["_owner", "_paid", "secret", "badge", "rank", "$serializer"]) {
      assert.strictEqual(mine[field], undefined, field);
    }
    assert.strictEqual(typeof mine.toString, "function");
    // Reported once per generation
    await repo.get("mine");
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /^WARN Test\/Reservation mine: ignored fields of the spec: "_owner", "_paid", "secret"/);
    this.api.resources.get(`${GROUP}/reservations/default/mine`)!.metadata.generation = 2;
    assert.strictEqual((await repo.query("_owner = 'admin'")).results.length, 0);
    assert.strictEqual(logs.length, 2);

    // A spec that is not an object, a key equal to the name and names of any size
    this.applied("text", "abc");
    this.applied("none", null);
    this.applied("list", ["a"]);
    for (const name of ["text", "none", "list"]) assert.deepStrictEqual(Object.keys(await repo.get(name)), ["uuid"]);
    this.applied("same", { uuid: "same", name: "n" });
    await repo.get("same");
    assert.strictEqual(logs.length, 2);
    assert.strictEqual(describeNames(["a".repeat(100)]).length, 65);
    assert.match(describeNames(Array.from({ length: 12 }, (_, i) => `f${i}`)), /"f9" and 2 more$/);

    // The number of remembered resources is bounded
    const raw: any = store.createRepository(root);
    raw.reported = new Map(Array.from({ length: 1000 }, (_, i) => [`r${i}`, 1]));
    await raw.get("mine");
    assert.deepStrictEqual([...raw.reported.keys()], ["mine"]);
  }

  @test
  async serverFieldsAreStoredInTheStatus() {
    const { store, repo, vip } = await this.reservations();
    assert.deepStrictEqual(store.getServerFields(useModel("Test/Reservation")).sort(), [
      "_owner",
      "_paid",
      "badge",
      "rank",
      "secret"
    ]);
    await repo.create({ uuid: "r1", name: "n", _owner: "user1", _paid: true });
    const stored = () => this.api.resources.get(`${GROUP}/reservations/default/r1`)!;
    assert.deepStrictEqual(stored().spec, { name: "n" });
    assert.deepStrictEqual(stored().status, { _owner: "user1", _paid: true });
    const read = await repo.get("r1");
    assert.strictEqual(read._owner, "user1");
    assert.strictEqual(read._paid, true);
    // A user replacing the spec cannot change them
    stored().spec = { name: "m", _owner: "admin" };
    assert.strictEqual((await repo.get("r1"))._owner, "user1");
    // The ones of a subclass are found whatever the repository
    await store.getRepository(vip).create({ uuid: "v1", name: "n", rank: "gold" } as any);
    assert.strictEqual((await repo.get("v1")).rank, "gold");
    // The definition keeps them
    const schema = store.getCrds()[0].spec.versions[0];
    assert.deepStrictEqual(schema.subresources, { status: {} });
    const { spec, status } = schema.schema.openAPIV3Schema.properties!;
    // Still declared in the spec, else the API server drops the values of the earlier versions
    assert.deepStrictEqual(Object.keys(spec.properties!).sort(), [
      "_owner",
      "_paid",
      "badge",
      "name",
      "rank",
      "secret"
    ]);
    assert.match(spec.properties!._owner.description!, /^Deprecated/);
    assert.deepStrictEqual(Object.keys(status.properties!).sort(), ["_owner", "_paid", "badge", "rank", "secret"]);
    assert.strictEqual(status["x-kubernetes-preserve-unknown-fields"], true);
  }

  @test
  canonicalTypes() {
    assert.strictEqual(this.sub.canonicalType(), "Test/Item");
    assert.strictEqual(this.sub.canonicalType("Test/SubItem"), "Test/SubItem");
    assert.strictEqual(this.sub.canonicalType("Test/Unknown"), undefined);
    // Without table root
    const alone = new KubernetesRepository(SubItem as any, ["uuid"], (this.sub as any).resources);
    assert.strictEqual(alone.canonicalType(), "Test/SubItem");
    // An ancestor of the root names the root
    const store = this.store.createRepository(useModel("Webda/User"));
    assert.strictEqual(store.canonicalType("Webda/CoreModel"), "Webda/User");
  }

  @test
  async concurrentStatusWrites() {
    const { store, repo } = await this.reservations({});
    // An operator changes the status between the creation and the write of the server fields
    const resources = (store.createRepository(useModel("Test/Reservation")) as any).resources;
    const { create } = CustomResources.prototype;
    const meanwhile = this.stub(CustomResources.prototype, "create").callsFake(async function createThenTouch(
      body: any
    ) {
      const created = await create.call(this, body);
      await resources.replaceStatus({ ...created, status: { conditions: [] } });
      return created;
    });
    await repo.create({ uuid: "r1", name: "n", _owner: "user1", _paid: 0 });
    meanwhile.restore();
    const stored = () => this.api.resources.get(`${GROUP}/reservations/default/r1`)!;
    assert.deepStrictEqual(stored().status, { conditions: [], _owner: "user1", _paid: 0 });
    // No increment of a server field is lost
    await Promise.all(Array.from({ length: 10 }, () => repo.incrementAttributes("r1", ["_paid"])));
    assert.strictEqual(stored().status._paid, 10);
  }

  @test
  async statusThatCannotBeWritten() {
    const { store } = await this.reservations();
    const repo: any = store.createRepository(useModel("Test/Reservation"));
    const { resources } = repo;
    const { replaceStatus } = resources;
    const key = (name: string) => `${GROUP}/reservations/default/${name}`;
    await repo.create({ uuid: "kept", name: "a", _owner: "user1" });
    for (const outdated of [
      // The definition drops the fields it does not declare
      async (body: any) => ({ ...body, status: {} }),
      // It has no status subresource
      async () => {
        throw new k8s.ApiException(404, "not found", undefined, {});
      }
    ]) {
      resources.replaceStatus = outdated;
      await assert.rejects(
        () => repo.create({ uuid: "new", _owner: "user1" }),
        /The CustomResourceDefinition reservations.test.webda.io does not keep the status fields/
      );
      assert.ok(!this.api.resources.has(key("new")), "no resource without its owner");
      await assert.rejects(() => repo.patch("kept", { name: "b", _owner: "user2" }), /does not keep the status fields/);
      assert.deepStrictEqual(this.api.resources.get(key("kept"))!.spec, { name: "a" }, "the spec is put back");
    }
    // Changed by somebody else meanwhile: left as it is
    resources.replaceStatus = async () => {
      this.api.resources.get(key("kept"))!.spec = { name: "c" };
      throw new Error("Unavailable");
    };
    await assert.rejects(() => repo.patch("kept", { name: "b", _owner: "user2" }), /Unavailable/);
    assert.deepStrictEqual(this.api.resources.get(key("kept"))!.spec, { name: "c" });
    // Deleted meanwhile, and the clean up failing: the first error is the one reported
    resources.replaceStatus = async () => {
      this.api.resources.delete(key("kept"));
      throw new k8s.ApiException(404, "gone", undefined, {});
    };
    await assert.rejects(() => repo.patch("kept", { name: "b", _owner: "user2" }), StoreNotFoundError);
    resources.replaceStatus = async () => {
      this.api.failures = [{ method: "DELETE", code: 500 }];
      throw new Error("Unavailable");
    };
    await assert.rejects(() => repo.create({ uuid: "left", _owner: "user1" }), /Unavailable/);
    resources.replaceStatus = replaceStatus;
  }

  @test
  async serverFieldsOfFormerVersions() {
    // Written in the spec by the earlier versions
    const former = { name: "n", _owner: "user1" };
    let { repo } = await this.reservations();
    this.applied("old", former);
    assert.strictEqual((await repo.get("old"))._owner, undefined);
    ({ repo } = await this.reservations({ serverFieldsFromSpec: true }));
    const old = await repo.get("old");
    assert.strictEqual(old._owner, "user1");
    // Saving copies them, the status wins from then on
    await repo.update(old);
    const stored = this.api.resources.get(`${GROUP}/reservations/default/old`)!;
    assert.deepStrictEqual(stored.spec, former);
    assert.strictEqual(stored.status._owner, "user1");
    stored.spec = { name: "n", _owner: "admin" };
    assert.strictEqual((await repo.get("old"))._owner, "user1");
  }

  @test
  async compareAndSet() {
    const User = useModel("Webda/User");
    const repo = this.store.getRepository(User);
    await checkCompareAndSet(repo, { uuid: "cas" });
    // The status is not written atomically
    assert.strictEqual(await repo.compareAndSet!("cas" as any, ["_mfaAttempts"], "1", "2"), undefined);
    const inner: any = (repo as any).repository;
    // Written meanwhile: compared again
    await repo.patch("cas" as any, { displayName: "one" } as any);
    const write = inner.write.bind(inner);
    let writes = 0;
    const conflicts = this.stub(inner, "write").callsFake(async (...args: any[]) => {
      if (writes++ === 0) throw new k8s.ApiException(409, "Conflict", "", {});
      return write(...args);
    });
    assert.strictEqual(await repo.compareAndSet!("cas" as any, ["displayName"], "one", "two"), true);
    assert.strictEqual(writes, 2);
    conflicts.restore();
    const failing = this.stub(inner, "write").callsFake(async () => {
      throw new Error("Unavailable");
    });
    await assert.rejects(() => repo.compareAndSet!("cas" as any, ["displayName"], "two", "three"), /Unavailable/);
    failing.restore();
    const reading = this.stub(inner, "read").callsFake(async () => {
      throw new Error("Unavailable");
    });
    await assert.rejects(() => repo.compareAndSet!("cas" as any, ["displayName"], "two", "three"), /Unavailable/);
    reading.restore();
  }

  @test
  async timestamps() {
    const User = useModel("Webda/User");
    await checkTimestamps(this.store.getRepository(User), User, { data: i => ({ displayName: `dates${i}@webda.io` }) });
  }

  @test
  async createWithoutPrimaryKeyPersistsGeneratedUuid() {
    const User = useModel("Webda/User");
    await checkCreateWithoutPrimaryKey([this.store.getRepository(User)], {
      data: i => ({ displayName: `gen${i}@webda.io` }),
      readStored: async key => {
        const resource = this.api.resources.get(`${GROUP}/users/default/${key}`);
        return resource ? { ...resource.spec, uuid: resource.metadata.name } : undefined;
      }
    });
  }

  @test
  async clusterScope() {
    const store = await this.registerService(
      new KubernetesStore(
        "cluster",
        this.parameters({
          models: ["Webda/User"],
          scope: "Cluster",
          version: "v2",
          statusFields: { "Webda/User": ["_mfaAttempts"] }
        })
      )
    )
      .resolve()
      .init();
    const repo = store.getRepository(useModel("Webda/User"));
    await repo.create(<any>{ uuid: "c1", displayName: "c1@webda.io" });
    assert.ok(this.api.resources.has(`${GROUP}/users//c1`));
    assert.strictEqual((await repo.get("c1" as any)).displayName, "c1@webda.io");
    assert.strictEqual(this.api.requests.at(-1)!.path, `/apis/${GROUP}/v2/users/c1`);
    assert.strictEqual(store.getCrds()[0].spec.scope, "Cluster");
    // List, replace and status writes are cluster wide too
    assert.deepStrictEqual(
      (await repo.query("")).results.map(u => u.uuid),
      ["c1"]
    );
    await repo.patch("c1" as any, <any>{ displayName: "c1b@webda.io", _mfaAttempts: 3 });
    assert.deepStrictEqual(
      this.api.requests.slice(-2).map(r => `${r.method} ${r.path}`),
      [`PUT /apis/${GROUP}/v2/users/c1`, `PUT /apis/${GROUP}/v2/users/c1/status`]
    );
    assert.strictEqual(this.api.resources.get(`${GROUP}/users//c1`)!.status._mfaAttempts, 3);
    assert.deepStrictEqual(
      store.getRbacGrants().map(g => g.namespace),
      [undefined, undefined]
    );
    await repo.delete("c1" as any);
    assert.strictEqual(await repo.exists("c1" as any), false);
  }

  @test
  async installCrds() {
    const store = this.registerService(
      new KubernetesStore(
        "installer",
        this.parameters({ models: ["Webda/User"], installCrds: true, labelFields: { "Webda/User": ["displayName"] } })
      )
    ).resolve();
    await store.init();
    const crd = this.api.resources.get("apiextensions.k8s.io/customresourcedefinitions//users.test.webda.io")!;
    assert.ok(crd, "the CRD is created");
    const schema = crd.spec.versions[0].schema.openAPIV3Schema;
    // The typed client kept the x-kubernetes keys
    assert.strictEqual(schema.properties.spec["x-kubernetes-preserve-unknown-fields"], true);
    assert.strictEqual(crd.spec.versions[0].additionalPrinterColumns[0].jsonPath, ".spec.displayName");
    // A second install replaces it
    await store.installCrds();
    assert.ok(this.api.requests.some(r => r.method === "PUT" && r.path.endsWith("/users.test.webda.io")));
    // Only a missing definition is created
    this.api.failures = [500];
    await assert.rejects(
      () => store.installCrds(),
      (err: any) => err.code === 500
    );
    assert.strictEqual(this.api.requests.at(-1)!.method, "GET");
  }

  @test
  async watch() {
    const external = new CustomResources(getKubernetesApiClient({ config: this.config }, k8s.CustomObjectsApi), {
      group: GROUP,
      version: "v1",
      plural: "users",
      kind: "User",
      namespace: "default"
    });
    const resource = (name: string, spec: any) => ({
      apiVersion: `${GROUP}/v1`,
      kind: "User",
      metadata: { name, annotations: { "webda.io/model": "Webda/User" } },
      spec
    });
    // Another root model of the store
    class Gadget extends CoreModel {}
    this.registerModel(Gadget as any, "Test/Gadget", {
      Identifier: "Test/Gadget",
      Plural: "Gadgets",
      PrimaryKey: ["uuid"],
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      Schemas: { Stored: { type: "object", properties: { uuid: { type: "string" } } } }
    } as any);
    // Known before the watch starts: no event
    await external.create(resource("before", { displayName: "before@webda.io" }));
    const store = await this.registerService(
      new KubernetesStore(
        "watcher",
        this.parameters({
          models: ["Webda/User", "Test/Gadget"],
          watch: true,
          statusFields: { "Webda/User": ["_mfaAttempts"] }
        })
      )
    )
      .resolve()
      .init();
    const repo = store.getRepository(useModel("Webda/User"));
    const events: string[] = [];
    for (const name of ["Created", "Updated", "Deleted"]) {
      repo.on(name as any, (evt: any) =>
        events.push(
          `${name}:${evt.object_id}${evt.object ? `:${evt.object.displayName}:${evt.object.constructor.name}` : ""}`
        )
      );
    }
    // Writes of the application: no event from the watch (the repository emits its own)
    events.length = 0;
    await repo.create(<any>{ uuid: "own", displayName: "own@webda.io" });
    await repo.patch("own" as any, <any>{ displayName: "own2@webda.io", _mfaAttempts: 1 });
    await repo.delete("own" as any);
    const ownEvents = [...events];
    // Changes made by others
    const created = await external.create(resource("ext", { displayName: "ext@webda.io" }));
    await until(() => events.length > ownEvents.length);
    const replaced = await external.replace({ ...created, spec: { displayName: "ext2@webda.io" } });
    await until(() => events.length > ownEvents.length + 1);
    // Metadata and foreign status changes are not changes of the object
    const labeled = await external.replace({ ...replaced, metadata: { ...replaced.metadata, labels: { a: "b" } } });
    await external.replaceStatus({ ...labeled, status: { conditions: [] } });
    await external.delete("ext");
    await until(() => events.length > ownEvents.length + 2);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepStrictEqual(events.slice(ownEvents.length), [
      "Created:ext:ext@webda.io:User",
      "Updated:ext:ext2@webda.io:User",
      "Deleted:ext"
    ]);
    // The application's own writes emitted their usual events only once
    assert.deepStrictEqual(
      ownEvents.filter(e => e.startsWith("Created") || e.startsWith("Deleted")),
      ["Created:own:own@webda.io:User", "Deleted:own"]
    );
    // Without model, a resource holds an object of the root model
    events.length = 0;
    await external.create({
      ...resource("untyped", { displayName: "untyped@webda.io" }),
      metadata: { name: "untyped" }
    });
    await until(() => events.length === 1);
    // An object of a model stored in other resources cannot be loaded: reported, no event
    const warnings: string[] = [];
    const log = store.log.bind(store);
    (store as any).log = (level: string, ...args: any[]) => {
      if (level === "WARN") warnings.push(args.map(String).join(" "));
    };
    try {
      await external.create({
        ...resource("misplaced", { displayName: "misplaced@webda.io" }),
        metadata: { name: "misplaced", annotations: { "webda.io/model": "Test/Gadget" } }
      });
      await until(() => warnings.length === 1);
    } finally {
      (store as any).log = log;
    }
    assert.match(warnings[0], /Watch of Webda\/User failed.*'Test\/Gadget' does not belong to Webda\/User/);
    await external.delete("untyped");
    await until(() => events.length === 2);
    assert.deepStrictEqual(events, ["Created:untyped:untyped@webda.io:User", "Deleted:untyped"]);
    events.length = 0;
    events.push("Deleted:ext");
    await store.stop();
    // Watcher error callbacks (watcher.ts lines 116, 132 and kubernetesstore.service.ts line 280)
    await store.startWatchers();
    const w0 = (store as any).watchers[0];
    // Already watching
    await store.startWatchers();
    assert.strictEqual((store as any).watchers[0], w0);
    const origReposOf = w0.repositoriesOf.bind(w0);
    w0.repositoriesOf = () => {
      throw new Error("w0 error");
    };
    await w0.onChange({ metadata: { name: "err1" } }, true);
    await w0.onDelete({ metadata: { name: "err1" } });
    w0.repositoriesOf = origReposOf;
    await store.stop();
    // Stopped: no more event
    await external.create(resource("after", { displayName: "after@webda.io" }));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.strictEqual(events.at(-1), "Deleted:ext");
    delete this.webda.getServices()["watcher"];
  }

  @test
  async crdExport() {
    const target = mkdtempSync(join(tmpdir(), "webda-crds-"));
    try {
      const exporter = new KubernetesCrdExporter("exporter", new ServiceParameters().load({}));
      await exporter.crdExport(target);
      assert.deepStrictEqual(readdirSync(target), ["users.test.webda.io.yaml"]);
      const content = readFileSync(join(target, "users.test.webda.io.yaml"), "utf8");
      assert.match(content, /kind: CustomResourceDefinition/);
      assert.match(content, /x-kubernetes-preserve-unknown-fields: true/);
      assert.match(content, /subresources:\n\s+status: \{\}/);
      // Two stores defining the same resources differently
      this.registerService(new KubernetesStore("other", this.parameters({ models: ["Webda/User"] }))).resolve();
      await assert.rejects(() => exporter.crdExport(target), /The stores k8s and other define users.test.webda.io/);

      // Repository and Store error propagation paths (lines 275-276, 353, 376, 391, 486 of kubernetesrepository.ts and 371 of kubernetesstore.service.ts)
      const rawRepo = this.store.createRepository(useModel("Webda/User"));
      const origRes = (rawRepo as any).resources;
      let statusAttempts = 0;
      (rawRepo as any).resources = {
        ...origRes,
        replace: async (r: any) => r,
        get: async () => ({ metadata: { name: "u1" }, spec: {}, status: {} }),
        replaceStatus: async () => {
          statusAttempts++;
          if (statusAttempts === 1) throw new k8s.ApiException(409, "conflict", undefined, {});
          throw new Error("status 500");
        },
        create: async () => {
          throw new Error("create 500");
        }
      };
      (rawRepo as any).statusFields = ["_mfaAttempts"];
      await assert.rejects(
        () =>
          (rawRepo as any).write(
            { metadata: { name: "u1", labels: {}, annotations: {} }, spec: {}, status: { _mfaAttempts: 0 } },
            { uuid: "u1", displayName: "changed@webda.io", _mfaAttempts: 1 }
          ),
        /status 500/
      );
      await assert.rejects(() => rawRepo.create({ uuid: "u-err" }), /create 500/);

      const origRead = (rawRepo as any).read.bind(rawRepo);
      (rawRepo as any).read = async () => ({ metadata: { name: "u1" }, spec: { uuid: "u1" } });
      await assert.rejects(
        () =>
          (rawRepo as any).mutate(
            "u1",
            async () => {
              throw new Error("custom mutate error");
            },
            { missing: "store" }
          ),
        /custom mutate error/
      );
      (rawRepo as any).read = async () => {
        throw new Error("read 500");
      };
      await assert.rejects(() => rawRepo.exists("u1" as any), /read 500/);
      await assert.rejects(() => rawRepo.delete("u1" as any, "email" as any, "a@b.c"), /read 500/);
      (rawRepo as any).read = origRead;
      (rawRepo as any).resources = origRes;

      const origGetResources = this.store.getResources.bind(this.store);
      let delCount = 0;
      this.store.getResources = (() => ({
        listAll: async () => [{ metadata: { name: "a" } }, { metadata: { name: "b" } }],
        delete: async () => {
          delCount++;
          if (delCount === 1) throw new k8s.ApiException(404, "not found", undefined, {});
          throw new Error("clean 500");
        }
      })) as any;
      try {
        await assert.rejects(() => this.store.__clean(), /clean 500/);
      } finally {
        this.store.getResources = origGetResources;
      }
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  }
}
