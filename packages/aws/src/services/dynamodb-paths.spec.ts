import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { runWithScanBudget, ScanBudget, StoreNotFoundError, UpdateConditionFailError, UuidModel } from "@webda/core";
import { checkPathPatches } from "@webda/core/lib/test/index.js";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { DynamoRepository, DynamoStore, DynamoStoreParameters, itemWrites } from "./dynamodb.service.js";

/** Model with the attributes of the checks */
class PathNote extends UuidModel {
  note?: string;
  extra?: string;
  meta?: any;
}
PathNote.registerSerializer();

/**
 * Whether an attribute holds a map
 * @param value - the value of the attribute
 * @returns true for a map
 */
function isMap(value: any): boolean {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/** What the fake client keeps and how it answers */
interface Fake {
  /** The items by key */
  items: Map<string, any>;
  /** The update expressions received */
  updates: string[];
  /** The number of items read whole */
  reads: number;
  /** Whether removing below what is not a map is refused, as writing below it is */
  strictRemove: boolean;
  /** Called with the item each time it is read whole */
  onRead?: (item: any) => void;
}

/**
 * The commands `DynamoRepository` sends for one item, with the update and condition expressions of a patch
 *
 * As DynamoDB does, an update is refused with a `ValidationException` when two of its paths overlap, and when one goes
 * through a value that is not a map.
 * @param fake - what it keeps
 * @returns the document client
 */
function fakeClient(fake: Fake): any {
  const invalid = (message: string) => Object.assign(new Error(message), { name: "ValidationException" });
  const read = (item: any, path: string, names: any) => {
    let holder = item;
    const keys = path.split(".").map(name => names[name]);
    for (const key of keys.slice(0, -1)) {
      if (!isMap(holder?.[key])) return { reachable: false, value: undefined };
      holder = holder[key];
    }
    return { reachable: true, holder, key: keys.at(-1)!, value: holder?.[keys.at(-1)!] };
  };
  const holds = (condition: string, item: any, names: any, values: any): boolean => {
    if (condition.startsWith("(") && condition.endsWith(")")) {
      return condition
        .slice(1, -1)
        .split(" OR ")
        .some(part => holds(part, item, names, values));
    }
    if (condition.startsWith("NOT ")) return !holds(condition.slice(4), item, names, values);
    let match: RegExpMatchArray | null;
    if ((match = condition.match(/^attribute_(not_)?exists\((.+)\)$/))) {
      return (read(item, match[2], names).value !== undefined) === !match[1];
    }
    if ((match = condition.match(/^attribute_type\((.+), (:\w+)\)$/))) {
      assert.strictEqual(values[match[2]], "M");
      return isMap(read(item, match[1], names).value);
    }
    const [path, value] = condition.split(" = ");
    return read(item, path, names).value === values[value];
  };
  const check = (params: any, key: string) => {
    const { ConditionExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values } = params;
    const item = fake.items.get(key);
    const failed = (ConditionExpression?.split(" AND ") ?? []).some(
      (condition: string) => !holds(condition, item ?? {}, names, values ?? {})
    );
    if (failed) throw new ConditionalCheckFailedException({ message: "condition", $metadata: {} });
  };
  return {
    get: async ({ Key, ProjectionExpression }: any) => {
      const item = structuredClone(fake.items.get(Key.uuid));
      if (!ProjectionExpression) {
        fake.reads++;
        fake.onRead?.(fake.items.get(Key.uuid));
      }
      return { Item: item };
    },
    put: async (params: any) => {
      check(params, params.Item.uuid);
      fake.items.set(params.Item.uuid, params.Item);
    },
    delete: async (params: any) => {
      check(params, params.Key.uuid);
      fake.items.delete(params.Key.uuid);
    },
    update: async (params: any) => {
      const { Key, UpdateExpression: update = "", ExpressionAttributeNames: names } = params;
      const values = params.ExpressionAttributeValues ?? {};
      fake.updates.push(update);
      check(params, Key.uuid);
      const item = structuredClone(fake.items.get(Key.uuid));
      const [, sets = "", removes = ""] = update.match(/^(?:SET (.*?))?(?: ?REMOVE (.*))?$/)!;
      const written: [string, string][] = sets ? sets.split(", ").map((set: string) => set.split(" = ")) : [];
      const removed: string[] = removes ? removes.split(", ") : [];
      const paths = [...written.map(([path]) => path), ...removed].map(path =>
        path.split(".").map(name => names[name])
      );
      for (const path of paths) {
        const inside = paths.some(other => other !== path && other.every((key, i) => key === path[i]));
        if (inside) throw invalid("Two document paths overlap with each other");
      }
      for (const [path, value] of written) {
        const target = read(item, path, names);
        if (!target.reachable) throw invalid("The document path provided in the update expression is invalid");
        target.holder[target.key!] = values[value];
      }
      for (const path of removed) {
        const target = read(item, path, names);
        if (target.reachable) delete target.holder[target.key!];
        else if (fake.strictRemove) throw invalid("The document path provided in the update expression is invalid");
      }
      fake.items.set(Key.uuid, item);
      return { Attributes: item };
    }
  };
}

@suite
class DynamoPathsTest {
  /**
   * Create a repository on a fake client
   * @param strictRemove - whether the client refuses to remove below what is not a map
   * @returns the repository and what the client keeps
   */
  repository(strictRemove: boolean = true): { repo: any; fake: Fake } {
    const fake: Fake = { items: new Map(), updates: [], reads: 0, strictRemove };
    return { repo: new DynamoRepository(PathNote as any, ["uuid"], fakeClient(fake), "table"), fake };
  }

  @test
  async pathPatches() {
    await checkPathPatches(this.repository().repo);
    await checkPathPatches(this.repository(false).repo);
  }

  @test
  async anEmptyTextIsStoredButInAKeyOfAnIndex() {
    const fake: Fake = { items: new Map(), updates: [], reads: 0, strictRemove: true };
    const repo: any = new DynamoRepository(PathNote as any, ["uuid"], fakeClient(fake), "table", {
      owners: { key: "owner" },
      teams: { key: "team", sort: "rank" }
    });
    await repo.create({ uuid: "n", note: "", owner: "", team: "", rank: "", meta: { owner: "" } });
    assert.deepStrictEqual(Object.keys(fake.items.get("n")).sort(), ["meta", "note", "uuid"]);
    assert.deepStrictEqual(fake.items.get("n").meta, { owner: "" });
    await repo.patch("n", { owner: "o", note: "text" });
    await repo.patch("n", { owner: "", note: "", "meta.owner": "" });
    assert.deepStrictEqual(fake.updates.at(-1), "SET #a2 = :v2, #a3.#a4 = :v4 REMOVE #a1");
    const item = fake.items.get("n");
    assert.deepStrictEqual([item.note, "owner" in item, item.meta.owner], ["", false, ""]);
  }

  @test
  async aPatchOfNothing() {
    const { repo, fake } = this.repository();
    await repo.create({ uuid: "n", note: "kept" });
    await repo.patch("n", undefined);
    assert.strictEqual(fake.items.get("n").note, "kept");
  }

  @test
  async aPathIsWrittenByItself() {
    const { repo, fake } = this.repository();
    await repo.create({ uuid: "n", note: "start", meta: { deep: { x: 1, y: 2 }, old: 1 } });
    await repo.patch("n", { "meta.deep.x": 5, "meta.old": undefined, note: "next" });
    // One request, that names the path: nothing else of the attribute is read or written
    assert.deepStrictEqual(fake.updates, ["SET #a1 = :v1, #a4.#a5.#a6 = :v6 REMOVE #a2.#a3"]);
    assert.strictEqual(fake.reads, 0);
    assert.deepStrictEqual(fake.items.get("n").meta, { deep: { x: 5, y: 2 } });
    // The key and the type are never written
    fake.updates.length = 0;
    await repo.patch("n", { uuid: "other", __type: "Other", "uuid.a": 1, "meta.deep.y": 3 });
    assert.deepStrictEqual(fake.updates, ["SET #a1.#a2.#a3 = :v3"]);
  }

  @test
  writesThatOverlap() {
    // A path below an attribute, or below another path, of the same patch is written in its value
    assert.deepStrictEqual(
      itemWrites({ meta: { a: 1 }, "meta.b.c": 2, "other.a": { x: 1 }, "other.a.y": 2, "other.a.x": undefined }),
      [
        { path: ["meta"], value: { a: 1, b: { c: 2 } } },
        { path: ["other", "a"], value: { y: 2 } }
      ]
    );
    assert.deepStrictEqual(itemWrites({ gone: undefined, "gone.a": 1, "left.a": undefined, "left.a.b": undefined }), [
      { path: ["gone"], value: { a: 1 } },
      { path: ["left", "a"], value: undefined }
    ]);
    // An empty text is a value, a function is not
    assert.deepStrictEqual(itemWrites({ "meta.text": "", note: "", "meta.fn": () => {} }), [
      { path: ["note"], value: "" },
      { path: ["meta", "text"], value: "" }
    ]);
  }

  @test
  async whatIsOnTheWayChangesMeanwhile() {
    const { repo, fake } = this.repository();
    await repo.create({ uuid: "n", note: "start", meta: { none: null, kept: 1 } });
    // Another request makes it a map once it was read: its keys are kept, the path is written in it
    fake.onRead = item => {
      fake.onRead = undefined;
      item.meta.none = { other: true };
    };
    await repo.patch("n", { "meta.none.a": 1 });
    assert.deepStrictEqual(fake.items.get("n").meta, { none: { other: true, a: 1 }, kept: 1 });
    assert.strictEqual(fake.updates.length, 3);

    // The condition of the patch does not hold: refused without reading the item
    fake.items.get("n").meta.none = null;
    fake.reads = 0;
    await assert.rejects(() => repo.patch("n", { "meta.none.a": 2 }, "note", "other"), UpdateConditionFailError);
    assert.strictEqual(fake.reads, 0);
    // It no longer holds once the item was read: refused when what is in the way is known to be the same
    fake.onRead = item => {
      fake.onRead = undefined;
      item.note = "changed";
    };
    await assert.rejects(() => repo.patch("n", { "meta.none.a": 2 }, "note", "start"), UpdateConditionFailError);
    assert.strictEqual(fake.reads, 2);
    assert.strictEqual(fake.items.get("n").meta.none, null);

    // The item is deleted once the path was refused
    fake.onRead = () => fake.items.delete("n");
    await assert.rejects(() => repo.patch("n", { "meta.none.a": 2 }), StoreNotFoundError);
    fake.onRead = undefined;
    await assert.rejects(() => repo.patch("n", { "meta.none.a": 2 }), StoreNotFoundError);

    // It keeps changing: the patch gives up
    await repo.create({ uuid: "m", meta: { none: null } });
    fake.onRead = item => (item.meta.none = item.meta.none ? null : {});
    fake.reads = 0;
    await assert.rejects(
      () => repo.patch("m", { "meta.none.a.b": 2 }),
      err => (err as any).name !== undefined
    );
    assert.strictEqual(fake.reads, 3);

    // Any other error is the one of the client
    const failure = Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" });
    (repo as any).client.update = async () => {
      throw failure;
    };
    await assert.rejects(
      () => repo.patch("m", { "meta.a": 1 }),
      err => err === failure
    );
  }

  @test
  async arrayIndexValidationLimitZeroAndPolicy() {
    const { repo } = this.repository();
    // Valid non-negative integer array index segment vs negative/non-integer segments
    await assert.rejects(() => repo.compareAndSet("n", ["items", -1], "a", "b"), /Invalid array index segment/);
    await assert.rejects(() => repo.compareAndSet("n", ["items", 1.5], "a", "b"), /Invalid array index segment/);
    await repo.create({ uuid: "cas", meta: { items: ["a"] } });
    (repo as any).client.update = async () => ({});
    assert.strictEqual(await repo.compareAndSet("cas", ["meta", "items", 0], "a", "b"), true);

    // LIMIT 0 short-circuits without hitting DynamoDB; default limit & GSI key condition use #k0/:k0
    const queries: any[] = [];
    const queryRepo = new DynamoRepository(
      PathNote as any,
      ["uuid"],
      {
        scan: async (p: any) => {
          queries.push(p);
          return { Items: [] };
        },
        query: async (p: any) => {
          queries.push(p);
          return { Items: [] };
        }
      } as any,
      "table",
      { byNote: { key: "note" } }
    );
    const empty = await queryRepo.query("LIMIT 0");
    assert.deepStrictEqual(empty.results, []);
    assert.strictEqual(empty.continuationToken, undefined);
    assert.strictEqual(queries.length, 0);
    await queryRepo.query("");
    await runWithScanBudget(new ScanBudget({ maxItems: 10 }), () => queryRepo.query(""));
    await queryRepo.query("note = 'hello'");
    assert.strictEqual(queries.at(-1).KeyConditionExpression, "#k0 = :k0");
    assert.strictEqual(queries.at(-1).ExpressionAttributeNames["#k0"], "note");

    // DynamoStore IAM policy includes /index/* only when globalIndexes is configured
    const plainStore = new DynamoStore("D", new DynamoStoreParameters().load({ table: "items" }));
    assert.deepStrictEqual(plainStore.getARNPolicy("123", "us-east-1").Resource, [
      "arn:aws:dynamodb:us-east-1:123:table/items"
    ]);
    const indexedStore = new DynamoStore(
      "D",
      new DynamoStoreParameters().load({ table: "items", globalIndexes: { byNote: { partitionKey: "note" } } })
    );
    assert.deepStrictEqual(indexedStore.getARNPolicy("123", "us-east-1").Resource, [
      "arn:aws:dynamodb:us-east-1:123:table/items",
      "arn:aws:dynamodb:us-east-1:123:table/items/index/*"
    ]);
  }
}
