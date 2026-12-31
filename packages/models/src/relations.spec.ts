import { UuidModel } from "./model.model.js";
import {
  ModelLink,
  ModelLinksArray,
  ModelLinksSimpleArray,
  ModelRelated,
  ModelRefCustomMap,
  JunctionLink,
  ModelRef,
  ModelParent,
  type ModelMapped,
  type ModelsMapped
} from "./relations";
import { MemoryRepository } from "./repositories/memory";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { PrimaryKeyEquals, WEBDA_PLURAL, WEBDA_PRIMARY_KEY, WEBDA_STORAGE } from "./storable";
import { registerRepository } from "./repositories/hooks";
import { changesOf, clearChanges, forUpdate } from "./tracking";

class TestSimpleModel extends UuidModel {
  name: string;
  age: number;

  constructor(data?: { name?: string; age?: number; uuid?: string }) {
    super(data);
    this.name = data?.name || "";
    this.age = data?.age || 0;
  }
  [WEBDA_PLURAL]?: string | undefined;
}

TestSimpleModel.registerSerializer();

/**
 * A model shaped exactly like `@webda/content-mapper`'s output for
 *
 * ```ts
 * class TestLinkedModel extends UuidModel {
 *   title: string;
 *   createdAt: Date;
 *   parent: BelongTo<TestSimpleModel>;
 *   tags: ModelLinksSimpleArray<TestSimpleModel>;
 * }
 * ```
 *
 * Vitest does not run the content mapper, so the generated accessors are
 * written out here: each value lives in `WEBDA_STORAGE`, behind a
 * non-enumerable prototype accessor.
 */
class TestLinkedModel extends UuidModel {
  title: string;
  get createdAt(): Date {
    return this[WEBDA_STORAGE]["createdAt"];
  }
  set createdAt(value: string | number | Date) {
    this[WEBDA_STORAGE]["createdAt"] = value !== undefined && value !== null ? new Date(value) : value;
  }
  get parent(): ModelParent<TestSimpleModel> {
    return this[WEBDA_STORAGE]["parent"];
  }
  set parent(value: any) {
    if (value instanceof ModelLink) {
      this[WEBDA_STORAGE]["parent"] = value;
    } else if (value != null) {
      const inst: ModelParent<TestSimpleModel> = this[WEBDA_STORAGE]["parent"] || new ModelLink(TestSimpleModel);
      inst.set(value as any);
      this[WEBDA_STORAGE]["parent"] = inst;
    } else {
      this[WEBDA_STORAGE]["parent"] = value;
    }
  }
  get tags(): ModelLinksSimpleArray<TestSimpleModel> {
    return this[WEBDA_STORAGE]["tags"];
  }
  set tags(value: any) {
    if (value instanceof ModelLinksSimpleArray) {
      this[WEBDA_STORAGE]["tags"] = value;
    } else if (value != null) {
      const inst: ModelLinksSimpleArray<TestSimpleModel> =
        this[WEBDA_STORAGE]["tags"] || new ModelLinksSimpleArray(TestSimpleModel);
      inst.set(value as any);
      this[WEBDA_STORAGE]["tags"] = inst;
    } else {
      this[WEBDA_STORAGE]["tags"] = value;
    }
  }
}
TestLinkedModel.registerSerializer();

@suite
class RelationsTest {
  @test
  async modelRef() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    const model = new TestSimpleModel();
    model.setPrimaryKey("test");
    await repo.create(model);
    await model.ref().patch({ name: "Test" });
    assert.strictEqual((await model.ref().get()).name, "Test");
    assert.deepStrictEqual(model.ref().getPrimaryKey(), model.getPrimaryKey());
    assert.deepStrictEqual(model.ref().toJSON(), "test");
  }

  @test
  async modelLink() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    const model = new TestSimpleModel({ name: "Test", age: 10 });
    model.setPrimaryKey("test");
    await repo.create(model);
    const link = new ModelLink(TestSimpleModel).set("test");
    assert.ok(PrimaryKeyEquals(link.getPrimaryKey(), model.getPrimaryKey()));
    assert.ok((await link.get()) instanceof TestSimpleModel);
    assert.strictEqual(link.toJSON(), "test");
    assert.strictEqual(link.toString(), "test");
    link.set("test2");
    assert.ok(!PrimaryKeyEquals(link.getPrimaryKey(), model.getPrimaryKey()));
    await assert.rejects(() => link.get(), /Not found/);
  }

  @test
  async getOrNull() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    const model = new TestSimpleModel({ name: "Test", age: 10 });
    model.setPrimaryKey("test");
    await repo.create(model);
    // The object when it exists
    assert.strictEqual((await TestSimpleModel.ref("test").getOrNull())?.name, "Test");
    assert.ok((await new ModelLink(TestSimpleModel).set("test").getOrNull()) instanceof TestSimpleModel);
    // null when it does not, where get() rejects
    assert.strictEqual(await TestSimpleModel.ref("missing").getOrNull(), null);
    assert.strictEqual(await new ModelLink(TestSimpleModel).set("missing").getOrNull(), null);
    // A link that points to nothing has nothing to return
    assert.strictEqual(await new ModelLink(TestSimpleModel).getOrNull(), null);
    // Any other failure is not "missing"
    repo.get = async () => {
      throw new Error("Connection lost");
    };
    await assert.rejects(() => TestSimpleModel.ref("test").getOrNull(), /Connection lost/);
    await assert.rejects(() => new ModelLink(TestSimpleModel).set("test").getOrNull(), /Connection lost/);
  }

  @test
  async modelLinksArray() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    const model = new TestSimpleModel({ name: "Test", age: 10, uuid: "test" });
    await repo.create(model);
    const model2: any = forUpdate(await repo.create(new TestSimpleModel({ name: "Test2", age: 20, uuid: "test2" })));
    const changed = () => Object.keys(changesOf(model2)!.patch).sort();

    const links = new ModelLinksArray<TestSimpleModel, { status: "OK" | "NOK" }>(repo, [], model2);
    links.add({
      uuid: "test",
      status: "OK"
    });
    assert.deepStrictEqual(changed(), []);
    links.remove("test");
    assert.ok(links.length === 0);
    assert.deepStrictEqual(changed(), []);
    model2["fake"] = links;
    clearChanges(model2);
    // Links changed in place are found when the changes are asked
    model2["fake"].add({
      uuid: "test",
      status: "OK"
    });
    assert.deepStrictEqual(changed(), ["fake"]);
    clearChanges(model2);
    links.toJSON();
    model2["fake2"] = links;
    delete model2["fake"];
    model2["fake2"].remove(links[0]);
    assert.deepStrictEqual(changed(), ["fake", "fake2"]);
    assert.strictEqual(changesOf(model2)!.patch.fake, undefined);
    assert.ok(links.length === 0);
  }

  @test
  async modelLinksSimpleArray() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    const model = new TestSimpleModel({ name: "Test", age: 10, uuid: "test" });
    model.setPrimaryKey("test");
    await repo.create(model);
    const model2: any = forUpdate(await repo.create(new TestSimpleModel({ name: "Test2", age: 20, uuid: "test2" })));
    const changed = () => Object.keys(changesOf(model2)!.patch).sort();
    const links = new ModelLinksSimpleArray<TestSimpleModel>(TestSimpleModel);
    links.add(model);
    assert.deepStrictEqual(changed(), []);
    links.remove("test");
    assert.ok(links.length === 0);
    assert.deepStrictEqual(changed(), []);
    model2["fake"] = links;
    clearChanges(model2);
    for (const change of [
      () => model2["fake"].add("test"),
      () => model2["fake"].unshift("test", "test2"),
      () => model2["fake"].shift(),
      () => model2["fake"].pop()
    ]) {
      assert.deepStrictEqual(changed(), []);
      change();
      assert.deepStrictEqual(changed(), ["fake"]);
      clearChanges(model2);
    }
    links.toJSON();
    model2["fake2"] = links;
    delete model2["fake"];
    model2["fake2"].remove(links[0]);
    assert.deepStrictEqual(changed(), ["fake", "fake2"]);
    assert.ok(links.length === 0);
  }

  @test
  async modelRefErrors() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);

    // ModelRef without repository (get throws synchronously since it's not async)
    const ref = new ModelRef<TestSimpleModel>("test" as any);
    assert.throws(() => ref.get(), /Relation repository is not initialized/);

    // ModelLink without key set
    const link = new ModelLink(TestSimpleModel);
    // 0 and false are keys
    for (const key of [0, false]) {
      const numbered: any = new ModelLink(TestSimpleModel).set(key as any);
      assert.strictEqual(numbered.getPrimaryKey(), key);
      assert.strictEqual(numbered.toJSON(), key);
      assert.strictEqual(numbered.toString(), String(key));
      assert.strictEqual(new ModelRef(key as any, undefined as any).getPrimaryKey(), key);
      assert.strictEqual(await numbered.getOrNull(), null);
    }
    assert.strictEqual(await new ModelLink(TestSimpleModel).set("").getOrNull(), null);
    assert.throws(() => link.getPrimaryKey(), /Relation key is not initialized/);
    assert.throws(() => link.toJSON(), /Relation key is not initialized/);
    assert.throws(() => link.toString(), /Relation key is not initialized/);
    await assert.rejects(() => link.get(), /Relation key is not initialized/);

    // ModelLink.set with a storable instance (isStorable path)
    const model = new TestSimpleModel({ uuid: "s1", name: "Storable" });
    link.set(model);
    assert.strictEqual(link.getPrimaryKey(), "s1");

    // ModelLink.set with a PrimaryKeyType object (not string, not Storable)
    link.set({ uuid: "pk-obj" } as any);
    assert.deepStrictEqual(link.getPrimaryKey(), { uuid: "pk-obj" });

    // ModelRef without key - getPrimaryKey error
    const noKeyRef = new ModelRef<TestSimpleModel>(undefined as any, repo as any);
    assert.throws(() => noKeyRef.getPrimaryKey(), /Relation key is not initialized/);
  }

  /**
   * A OneToMany field is a query helper: it must not be persisted, and a model
   * carrying one must survive a store round trip (get and query).
   */
  @test
  async modelRelatedIsNotPersisted() {
    class TestOwnerModel extends UuidModel {
      name: string = "";
      children = new ModelRelated<TestSimpleModel, TestOwnerModel, any>(TestSimpleModel, this, "name");
    }
    TestOwnerModel.registerSerializer();
    registerRepository(TestSimpleModel, new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]));
    const repo = new MemoryRepository<typeof TestOwnerModel>(TestOwnerModel, ["uuid"]);
    registerRepository(TestOwnerModel, repo);

    await repo.create(new TestOwnerModel().load({ uuid: "owner1", name: "Owner" } as any));
    assert.ok(!repo.serialize((await repo.get("owner1")) as any).includes("children"));

    const loaded = await repo.get("owner1");
    assert.strictEqual(loaded.name, "Owner");
    assert.ok(loaded.children instanceof ModelRelated);
    assert.ok(loaded.children.getQuery().includes("owner1"), "relation is bound to the loaded instance");
    assert.strictEqual((await repo.query("")).results.length, 1);
  }

  /**
   * Values held by generated accessors live in `WEBDA_STORAGE`, which neither
   * `for...in` nor `Object.keys` reach. A link set at creation must still be
   * stored as its primary key, be queryable, and come back as a link.
   */
  @test
  async accessorLinksAreStored() {
    registerRepository(TestSimpleModel, new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]));
    const repo = new MemoryRepository<typeof TestLinkedModel>(TestLinkedModel, ["uuid"]);
    registerRepository(TestLinkedModel, repo);

    await repo.create({
      uuid: "t1",
      title: "Task",
      createdAt: "2026-01-01T00:00:00.000Z",
      parent: "p1",
      tags: ["s1", "s2"]
    } as any);
    await repo.create({ uuid: "t2", title: "Other", parent: "p2" } as any);

    const stored = JSON.parse((repo as any).storage.get("t1")).value;
    assert.strictEqual(stored.parent, "p1");
    assert.deepStrictEqual(stored.tags, ["s1", "s2"]);
    assert.strictEqual(stored.createdAt, "2026-01-01T00:00:00.000Z");

    assert.deepStrictEqual(
      (await repo.query("parent = ?", ["p1"])).results.map(r => r.uuid),
      ["t1"]
    );

    const loaded = (await repo.get("t1")) as TestLinkedModel;
    assert.ok(loaded.parent instanceof ModelLink);
    assert.strictEqual(loaded.parent.getPrimaryKey(), "p1");
    assert.ok(loaded.tags instanceof ModelLinksSimpleArray);
    assert.deepStrictEqual(loaded.tags.toJSON(), ["s1", "s2"]);
    assert.ok(loaded.createdAt instanceof Date);
    assert.strictEqual(loaded.createdAt.toISOString(), "2026-01-01T00:00:00.000Z");

    // A patch goes through the same serializer
    await repo.patch("t1", { parent: "p2" } as any);
    assert.deepStrictEqual((await repo.query("parent = ?", ["p2"])).results.map(r => r.uuid).sort(), ["t1", "t2"]);
  }

  @test
  async modelRelated() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);

    const parent = new TestSimpleModel({ uuid: "parent1", name: "Parent" });
    await repo.create(parent);
    await repo.create(new TestSimpleModel({ uuid: "child1", name: "Child1" }));

    const related = new ModelRelated<TestSimpleModel, TestSimpleModel, any>(TestSimpleModel, parent, "name");

    // toJSON returns undefined
    assert.strictEqual(related.toJSON(), undefined);

    // getQuery
    const query = related.getQuery();
    assert.ok(query.includes("parent1"));

    // query
    const result = await related.query();
    assert.ok(result.results);

    // iterate
    const items: TestSimpleModel[] = [];
    for await (const item of related.iterate("")) {
      items.push(item);
    }
  }

  /**
   * The reverse side of a list of links: the models whose list holds the key
   */
  @test
  async modelRelatedOverAListOfLinks() {
    class Tagged extends TestLinkedModel {
      static Metadata: any = {
        Relations: {
          parent: { attribute: "parent", model: "Test/Simple" },
          links: [{ attribute: "tags", model: "Test/Simple", type: "LINKS_SIMPLE_ARRAY" }]
        }
      };
    }
    Tagged.registerSerializer();
    registerRepository(TestSimpleModel, new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]));
    const repo = new MemoryRepository<typeof Tagged>(Tagged, ["uuid"]);
    registerRepository(Tagged, repo);
    const tag = new TestSimpleModel({ uuid: "it's", name: "tag" });
    await repo.create({ uuid: "first", title: "first", parent: "p1", tags: ["it's", "other"] } as any);
    await repo.create({ uuid: "second", title: "second", parent: "it's", tags: ["other"] } as any);
    await repo.create({ uuid: "third", title: "third", parent: "p1", tags: ["other", "it's"] } as any);

    const tagged = new ModelRelated<Tagged, TestSimpleModel, any>(Tagged, tag, "tags");
    assert.strictEqual(tagged.getQuery(), `tags CONTAINS "it's"`);
    assert.deepStrictEqual((await tagged.query()).results.map(item => item.uuid).sort(), ["first", "third"]);
    assert.deepStrictEqual(
      (await tagged.query("title = ?" as any, ["third"])).results.map(item => item.uuid),
      ["third"]
    );
    const found: string[] = [];
    for await (const item of tagged.iterate("" as any)) found.push(item.uuid);
    assert.deepStrictEqual(found.sort(), ["first", "third"]);
    // A single link is still compared
    const children = new ModelRelated<Tagged, TestSimpleModel, any>(Tagged, tag, "parent");
    assert.strictEqual(children.getQuery(), `parent = "it's"`);
    assert.deepStrictEqual(
      (await children.query()).results.map(item => item.uuid),
      ["second"]
    );
  }

  /**
   * A mapped list holds the copied attributes and the uuid of each model, and is read-only
   */
  @test
  modelsMappedType() {
    class Staff extends UuidModel {
      name: string;
      role: string;
      employer: ModelLink<TestSimpleModel>;
    }
    const staff: ModelsMapped<Staff, "employer", "name" | "uuid"> = [{ uuid: "s1", name: "Ada" }];
    const item: ModelMapped<Staff, "name"> = staff[0];
    assert.deepStrictEqual([item.uuid, item.name], ["s1", "Ada"]);
    // @ts-expect-error - an attribute that is not copied
    assert.strictEqual(item.role, undefined);
    const add = () => {
      // @ts-expect-error - the list is kept by the store
      staff.push({ uuid: "s2", name: "Bob" });
    };
    assert.ok(add);
    // @ts-expect-error - "name" is not a link of Staff
    const wrong: ModelsMapped<Staff, "name", "name"> = [];
    assert.deepStrictEqual(wrong, []);

    // A copied link is its JSON form: the key of its target, or its stored data
    class Member extends UuidModel {
      sponsor?: ModelLink<TestSimpleModel>;
      partners: ModelLinksSimpleArray<TestSimpleModel>;
      clients: ModelLinksArray<TestSimpleModel, { since: number }>;
      rivals: Record<string, ModelRefCustomMap<TestSimpleModel, { since: number }>>;
      hired: Date;
      employer: ModelLink<TestSimpleModel>;
    }
    const members: ModelsMapped<Member, "employer", "sponsor" | "partners" | "clients" | "rivals" | "hired"> = [
      {
        uuid: "m1",
        partners: ["c2"],
        clients: [{ uuid: "c2", since: 1 }],
        rivals: { c3: { since: 2 } },
        hired: new Date(0)
      },
      { uuid: "m2", sponsor: "c2", partners: [], clients: [], rivals: {}, hired: new Date(0) }
    ];
    const sponsor: string | undefined = members[1].sponsor;
    assert.strictEqual(sponsor, "c2");
    assert.strictEqual(members[0].clients[0].since, 1);
    assert.strictEqual(members[0].hired.getTime(), 0);
    const read = () => {
      // @ts-expect-error - a key, not a link
      members[1].sponsor.get();
      // @ts-expect-error - a link is not what an item holds
      const link: ModelsMapped<Member, "employer", "sponsor">[number]["sponsor"] = new ModelLink(TestSimpleModel);
      return link;
    };
    assert.ok(read);
  }

  @test
  async modelRelatedEscapesPrimaryKey() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    // Keys with quotes and backslashes must survive the WebdaQL literal unescaping
    for (const key of ["o'brien", 'say "hi"', "back\\\\slash", 'it\'s \\ "odd"']) {
      const parent = new TestSimpleModel({ uuid: key, name: "Parent" });
      await repo.create(parent);
      await repo.create(new TestSimpleModel({ uuid: `child-${key}`, name: key }));
      const related = new ModelRelated<TestSimpleModel, TestSimpleModel, any>(TestSimpleModel, parent, "name");
      const result = await related.query();
      assert.deepStrictEqual(
        result.results.map(r => r.uuid),
        [`child-${key}`],
        `relation query for key ${key}`
      );
    }
  }

  @test
  async modelLinksArrayComprehensive() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);

    await repo.create(new TestSimpleModel({ name: "A", age: 10, uuid: "a" }));
    await repo.create(new TestSimpleModel({ name: "B", age: 20, uuid: "b" }));
    await repo.create(new TestSimpleModel({ name: "C", age: 30, uuid: "c" }));

    const links = new ModelLinksArray<TestSimpleModel, { status: string }>(repo, [
      { uuid: "a", status: "active" } as any,
      { uuid: "b", status: "inactive" } as any
    ]);

    // Proxy indexed access (get)
    assert.strictEqual(links[0].getPrimaryKey(), "a");
    assert.strictEqual(links[1].getPrimaryKey(), "b");

    // push
    const newLen = links.push({ uuid: "c", status: "pending" } as any);
    assert.strictEqual(newLen, 3);
    assert.strictEqual(links.length, 3);

    // push with existing ModelRefCustom (instanceof path)
    const existingRef = links.at(0)!;
    links.push(existingRef as any);
    assert.strictEqual(links.length, 4);
    links.pop(); // clean up

    // pop
    const popped = links.pop();
    assert.ok(popped);
    assert.strictEqual(links.length, 2);

    // shift
    const shifted = links.shift();
    assert.ok(shifted);
    assert.strictEqual(links.length, 1);

    // unshift
    links.unshift({ uuid: "a", status: "reactivated" } as any);
    assert.strictEqual(links.length, 2);
    assert.strictEqual(links[0].getPrimaryKey(), "a");

    // splice - remove and add
    const spliced = links.splice(0, 1, { uuid: "c", status: "new" } as any);
    assert.strictEqual(spliced.length, 1);
    assert.strictEqual(links.length, 2);

    // splice - no deletions, no additions (should not dirty)
    const emptyS = links.splice(0, 0);
    assert.strictEqual(emptyS.length, 0);

    // at
    assert.ok(links.at(0));
    assert.strictEqual(links.at(99), undefined);

    // find
    const found = links.find(item => item.getPrimaryKey() === "b");
    assert.ok(found);

    // findIndex
    const idx = links.findIndex(item => item.getPrimaryKey() === "b");
    assert.ok(idx >= 0);

    // includes
    assert.ok(links.includes(links.at(0)!));

    // map
    const mapped = links.map(item => item.getPrimaryKey());
    assert.strictEqual(mapped.length, 2);

    // filter
    const filtered = links.filter(item => item.getPrimaryKey() === "b");
    assert.strictEqual(filtered.length, 1);

    // forEach
    let count = 0;
    links.forEach(() => count++);
    assert.strictEqual(count, 2);

    // some
    assert.ok(links.some(item => item.getPrimaryKey() === "b"));
    assert.ok(!links.some(item => item.getPrimaryKey() === "z"));

    // every
    assert.ok(!links.every(item => item.getPrimaryKey() === "b"));

    // toJSON on the array
    const json = links.toJSON();
    assert.ok(Array.isArray(json));

    // toJSON on individual item (ModelRefCustom.toJSON)
    const itemJson = links.at(0)!.toJSON();
    assert.ok(itemJson);

    // Symbol.iterator
    const iterItems: any[] = [];
    for (const item of links) {
      iterItems.push(item);
    }
    assert.strictEqual(iterItems.length, 2);

    // remove returning false (not found)
    assert.ok(!links.remove("nonexistent" as any));

    // Proxy indexed set
    const prevFirst = links[0];
    links[0] = links[1];
    assert.strictEqual(links[0], links[1]);
    links[0] = prevFirst;

    // Non-numeric proxy set
    (links as any)["customProp"] = "value";
    assert.strictEqual((links as any)["customProp"], "value");

    // Empty pop/shift
    while (links.length > 0) links.pop();
    assert.strictEqual(links.pop(), undefined);
    assert.strictEqual(links.shift(), undefined);
  }

  @test
  async modelLinksSimpleArrayMethods() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);

    await repo.create(new TestSimpleModel({ uuid: "s1", name: "S1" }));
    await repo.create(new TestSimpleModel({ uuid: "s2", name: "S2" }));

    const links = new ModelLinksSimpleArray<TestSimpleModel>(TestSimpleModel, ["s1", "s2"]);

    // at
    assert.ok(links.at(0));
    assert.strictEqual(links.at(0)!.getPrimaryKey(), "s1");
    assert.strictEqual(links.at(99), undefined);

    // find
    const found = links.find(item => item.getPrimaryKey() === "s2");
    assert.ok(found);

    // findIndex
    assert.strictEqual(
      links.findIndex(item => item.getPrimaryKey() === "s2"),
      1
    );

    // map
    const mapped = links.map(item => item.getPrimaryKey());
    assert.deepStrictEqual(mapped, ["s1", "s2"]);

    // filter
    const filtered = links.filter(item => item.getPrimaryKey() === "s1");
    assert.strictEqual(filtered.length, 1);

    // forEach
    let count = 0;
    links.forEach(() => count++);
    assert.strictEqual(count, 2);

    // some
    assert.ok(links.some(item => item.getPrimaryKey() === "s1"));
    assert.ok(!links.some(item => item.getPrimaryKey() === "z"));

    // every
    assert.ok(links.every(item => typeof item.getPrimaryKey() === "string"));

    // Symbol.iterator
    const items: any[] = [];
    for (const item of links) {
      items.push(item);
    }
    assert.strictEqual(items.length, 2);

    // splice
    links.push("s1");
    const spliced = links.splice(0, 1, "s2");
    assert.strictEqual(spliced.length, 1);

    // splice no-op
    const emptyS = links.splice(0, 0);
    assert.strictEqual(emptyS.length, 0);

    // set
    links.set(["s1", "s2"]);
    assert.strictEqual(links.length, 2);

    // set with undefined
    links.set();
    assert.strictEqual(links.length, 0);

    // Proxy indexed set
    links.set(["s1", "s2"]);
    links[0] = links[1];
    assert.strictEqual(links[0].getPrimaryKey(), "s2");

    // Non-numeric proxy set
    (links as any)["custom"] = "test";
    assert.strictEqual((links as any)["custom"], "test");

    // push with ModelRef instance (instanceof ModelRef branch)
    const ref = links.at(0)!;
    links.push(ref as any);
    assert.strictEqual(links.length, 3);

    // push plain key object (not string, not ModelRef, not Storable) - else branch in getModelRef
    links.push({ uuid: "s1" } as any);
    assert.strictEqual(links.length, 4);

    // remove not found
    assert.ok(!links.remove("nonexistent"));
  }

  @test
  async junctionLink() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);

    const junction = new JunctionLink<TestSimpleModel, TestSimpleModel>();
    junction.linkA = new ModelLink(TestSimpleModel).set("a1") as any;
    junction.linkB = new ModelLink(TestSimpleModel).set("b1");

    // getPrimaryKey
    const pk = junction.getPrimaryKey();
    assert.strictEqual(pk.linkA, "a1");
    assert.strictEqual(pk.linkB, "b1");

    // getUUID
    assert.strictEqual(junction.getUUID(), "a1_b1");

    // toProxy
    assert.strictEqual(junction.toProxy(), junction);

    // load
    assert.strictEqual(junction.load({}), junction);

    // WEBDA_PRIMARY_KEY
    assert.deepStrictEqual(junction[WEBDA_PRIMARY_KEY], ["linkA", "linkB"]);
  }

  @test
  async modelRefCustomMap() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);

    // toJSON with data
    const map = new ModelRefCustomMap<TestSimpleModel, { custom: string }>("test" as any, repo as any, {
      custom: "data"
    });
    assert.deepStrictEqual(map.toJSON(), { custom: "data" });

    // toJSON with falsy data (|| {} branch)
    const mapFalsy = new ModelRefCustomMap<TestSimpleModel, any>("test" as any, repo as any, false as any);
    assert.deepStrictEqual(mapFalsy.toJSON(), {});
  }

  @test
  async modelRefCustomSerializesItsCurrentData() {
    const repo = new MemoryRepository<typeof TestSimpleModel>(TestSimpleModel, ["uuid"]);
    registerRepository(TestSimpleModel, repo);
    const data = { uuid: "u1", role: "a" };
    const ref: any = new ModelLinksArray<TestSimpleModel, any>(repo as any, [data]).at(0);
    ref.role = "b";
    ref.since = 2024;
    // What the application changed, not what the reference was built with
    assert.deepStrictEqual(ref.toJSON(), { uuid: "u1", role: "b", since: 2024 });
    assert.strictEqual(JSON.stringify([ref]), '[{"uuid":"u1","role":"b","since":2024}]');
    delete ref.since;
    assert.deepStrictEqual(ref.toJSON(), { uuid: "u1", role: "b" });
    // The data given are left as they were
    assert.deepStrictEqual(data, { uuid: "u1", role: "a" });
    const map: any = new ModelRefCustomMap<TestSimpleModel, any>("u1" as any, repo as any, { role: "a" });
    map.role = "c";
    assert.deepStrictEqual(map.toJSON(), { role: "c" });
    // Data that are not an object are returned as they are
    assert.strictEqual(new ModelRefCustomMap<TestSimpleModel, any>("u1" as any, repo as any, 5 as any).toJSON(), 5);
  }

  @test
  async modelRefUpdateSingleAndCompositePK() {
    const { registerSerializer } = await import("@webda/serialize");
    const { Model } = await import("./model.model.js");
    class ScalarModel extends UuidModel {
      name!: string;
      constructor(data?: any) {
        super(data);
        if (data?.name !== undefined) this.name = data.name;
      }
    }
    registerSerializer(ScalarModel);
    const strRepo = new MemoryRepository<typeof ScalarModel>(ScalarModel, ["uuid"]);
    registerRepository(ScalarModel, strRepo);
    await strRepo.create({ uuid: "abc", name: "old" } as any);
    await strRepo.ref("abc").update({ name: "next" } as any);
    const updatedStr = await strRepo.get("abc");
    assert.strictEqual(updatedStr.name, "next");
    assert.strictEqual((updatedStr as any)["0"], undefined);

    class NumModel extends Model {
      id!: number;
      name!: string;
      constructor(data?: any) {
        super(data);
        if (data?.id !== undefined) this.id = data.id;
        if (data?.name !== undefined) this.name = data.name;
      }
    }
    registerSerializer(NumModel);
    const numRepo = new MemoryRepository<typeof NumModel>(NumModel, ["id"]);
    registerRepository(NumModel, numRepo);
    await numRepo.create({ id: 42, name: "old" } as any);
    await numRepo.ref(42 as any).update({ name: "updated" } as any);
    assert.strictEqual((await numRepo.get(42 as any)).name, "updated");

    class CompModel extends Model {
      tenant!: string;
      id!: string;
      name!: string;
      constructor(data?: any) {
        super(data);
        if (data?.tenant !== undefined) this.tenant = data.tenant;
        if (data?.id !== undefined) this.id = data.id;
        if (data?.name !== undefined) this.name = data.name;
      }
    }
    registerSerializer(CompModel);
    const compRepo = new MemoryRepository<typeof CompModel>(CompModel, ["tenant", "id"]);
    registerRepository(CompModel, compRepo);
    await compRepo.create({ tenant: "t1", id: "i1", name: "old" } as any);
    await compRepo.ref({ tenant: "t1", id: "i1" }).update({ name: "comp" } as any);
    assert.strictEqual((await compRepo.get({ tenant: "t1", id: "i1" })).name, "comp");
  }
}
