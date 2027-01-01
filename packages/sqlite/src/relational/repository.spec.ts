import {
  MemoryRepository,
  NotANumberError,
  StoreNotFoundError,
  UpdateConditionFailError,
  WebdaError,
  useApplication,
  useModelMetadata
} from "@webda/core";
import {
  checkAggregation,
  checkConditionalWrites,
  checkPathPatches,
  checkCount,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkPagingUnderDeletes,
  checkQueries,
  checkCountClassFilter,
  checkCreateWithoutPrimaryKey,
  WebdaApplicationTest
} from "@webda/core/lib/test";
import { escape } from "@webda/ql";
import { AsyncMutex, RelationalRepository, RelationalSchemaManager, isSubclassOf, runTransaction } from "@webda/sql";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import {
  RelAggRow,
  RelAnimal,
  RelBreeder,
  RelDog,
  RelKitten,
  RelNode,
  RelOwner,
  RelPair,
  RelPairRef,
  RelPet,
  RelPost,
  RelTag,
  RelUser,
  registerRelationalFixtures
} from "@webda/sql/lib/test";
import { __resetDatabases, acquireDatabase, releaseDatabase } from "../dbregistry.js";
import type { SQLiteHandle } from "../dbregistry.js";
import { SQLiteRelationalDialect } from "./dialect.js";
import { fixtureMetadata, knownMetadata } from "@webda/sql/lib/test";

/**
 * RelationalRepository against an in-memory SQLite database, without a store: the manager creates the schema, rows
 * are seeded with explicit INSERTs
 */
@suite
export class SQLiteRelationalRepositoryTest extends WebdaApplicationTest {
  handle!: SQLiteHandle;
  client!: SQLiteHandle["client"];
  manager!: RelationalSchemaManager;
  dialect = new SQLiteRelationalDialect();

  async beforeEach() {
    await super.beforeEach();
    registerRelationalFixtures(useApplication());
    this.handle = await acquireDatabase({ database: { name: "relrepo" } }, "test");
    this.handle.db.exec("PRAGMA foreign_keys = ON");
    this.client = this.handle.client;
    this.manager = new RelationalSchemaManager({
      name: "relational",
      dialect: this.dialect,
      layout: {},
      log: () => {}
    });
    this.manager.build(fixtureMetadata(), knownMetadata());
    await this.manager.sync(this.client, "create");
  }

  async afterEach() {
    releaseDatabase(this.handle);
    __resetDatabases();
    await super.afterEach();
  }

  /**
   * @param model - a fixture model class
   * @param layout - alternative layout (rebuilds the plan, the tables are not recreated)
   * @returns its repository
   */
  repo(model: any, layout: Record<string, any> = {}): RelationalRepository<any> {
    const meta = useModelMetadata(model as any);
    let manager = this.manager;
    if (Object.keys(layout).length) {
      manager = new RelationalSchemaManager({ name: "relational", dialect: this.dialect, layout, log: () => {} });
      manager.build(fixtureMetadata(), knownMetadata());
    }
    return new RelationalRepository<any>(model as any, meta.PrimaryKey, {
      plan: manager.plan!,
      table: manager.tableOf(meta.Identifier)!,
      client: this.client,
      transact: fn => runTransaction(this.client, fn),
      dialect: this.dialect,
      separator: meta.PrimaryKeySeparator
    });
  }

  /**
   * @param table - a table
   * @param row - column values
   */
  async insert(table: string, row: Record<string, unknown>): Promise<void> {
    const columns = Object.keys(row);
    await this.client.query(
      `INSERT INTO "${table}" (${columns.map(c => `"${c}"`).join(", ")}) VALUES (${columns.map((_, i) => `?${i + 1}`).join(", ")})`,
      Object.values(row).map(v =>
        v instanceof Date ? v.toISOString() : v !== null && typeof v === "object" ? JSON.stringify(v) : v
      )
    );
  }

  /**
   * Seed four posts
   */
  async seedPosts(): Promise<void> {
    await this.insert("rel_user", { uuid: "u1", name: "alice", __type: "Rel/User" });
    await this.insert("rel_tag", { uuid: "t1", label: "a", __type: "Rel/Tag" });
    await this.insert("rel_tag", { uuid: "t2", label: "b", __type: "Rel/Tag" });
    await this.insert("rel_post", {
      uuid: "p1",
      title: "Alpha",
      views: 7,
      published: true,
      status: "draft",
      order: 2,
      meta: { a: 1 },
      _extra: { k: "v" },
      _creationDate: new Date("2024-01-02T03:04:05.000Z"),
      author: "u1",
      __type: "Rel/Post"
    });
    await this.insert("rel_post", {
      uuid: "p2",
      title: "Beta",
      views: 3,
      published: false,
      order: 1,
      __type: "Rel/Post"
    });
    await this.insert("rel_post", {
      uuid: "p3",
      title: "Alps",
      views: 12,
      published: true,
      order: 3,
      meta: null,
      __type: "Rel/Post"
    });
    await this.insert("rel_post", {
      uuid: "p4",
      title: "Gamma",
      published: false,
      order: 0,
      meta: { a: 2 },
      __type: "Rel/Post"
    });
    await this.insert("rel_post_tags", { post: "p1", tag: "t1", _position: 0 });
    await this.insert("rel_post_tags", { post: "p1", tag: "t2", _position: 1 });
    await this.insert("rel_post_reviewers", { post: "p1", user: "u1", key: "lead", attributes: { since: 2020 } });
  }

  /**
   * @param repo - a repository
   * @param query - a WebdaQL query
   * @returns the sorted uuids
   */
  async uuids(repo: RelationalRepository<any>, query: string): Promise<string[]> {
    return (await repo.query(query)).results.map((r: any) => r.uuid).sort();
  }

  @test
  async pagesFollowCompositeKeys() {
    const repo = this.repo(RelPair);
    for (let i = 0; i < 100; i++) {
      await repo.create({ a: ["a", "B", "é", "Z"][i % 4], b: `b${i}`, label: String(i) } as any);
    }
    const labels = await Array.fromAsync(repo.iterate("LIMIT 7"), (p: any) => Number(p.label));
    assert.deepStrictEqual(
      labels.sort((a, b) => a - b),
      Array.from({ length: 100 }, (_, i) => i)
    );
    await assert.rejects(() => repo.query("OFFSET 'abc'"), /Invalid continuation token/);
  }

  @test
  async getDecodesTypedColumnsExtraAndJunctions() {
    await this.seedPosts();
    const post: any = await this.repo(RelPost).get("p1");
    assert.ok(post instanceof RelPost);
    assert.strictEqual(post.views, 7);
    assert.strictEqual(post.published, true);
    assert.deepStrictEqual(post.meta, { a: 1 });
    assert.strictEqual(post.k, "v", "the extra column is merged");
    assert.deepStrictEqual(post.tags, ["t1", "t2"]);
    assert.deepStrictEqual(post.reviewers, { lead: { uuid: "u1", since: 2020 } });
    assert.deepStrictEqual(post.contributors, []);
    assert.strictEqual(post._creationDate, "2024-01-02T03:04:05.000Z");
    assert.strictEqual(post.author, "u1");
    assert.ok(!Object.keys(post).includes("_extra"));
    assert.ok(!Object.keys(post).includes("__type"));
    assert.strictEqual(Object.getOwnPropertyDescriptor(post, "__type")?.value, "Rel/Post");
  }

  @test
  async getNotFoundAndExists() {
    await this.seedPosts();
    const repo = this.repo(RelPost);
    await assert.rejects(() => repo.get("zz"), /Not found: zz/);
    assert.strictEqual(await repo.exists("p1"), true);
    assert.strictEqual(await repo.exists("zz"), false);
    assert.strictEqual(await repo.exists({ uuid: "p2" }), true);
  }

  @test
  async getManyReadsTheRowsTogether() {
    await this.seedPosts();
    const { client } = this;
    const reads: string[] = [];
    this.client = <any>{
      query: (q: string, values?: any[]) => {
        if (/FROM "rel_(post|pair)" /.test(q)) reads.push(q);
        return client.query(q, values);
      }
    };
    const posts: any[] = await this.repo(RelPost).getMany(["p2", "zz", { uuid: "p1" }, "p2"]);
    assert.deepStrictEqual(
      posts.map(post => post?.title),
      ["Beta", undefined, "Alpha", "Beta"]
    );
    assert.deepStrictEqual(posts[2].tags, ["t1", "t2"]);
    assert.strictEqual(reads.length, 1);
    const pairs = this.repo(RelPair);
    await pairs.create({ a: "1", b: "2", label: "first" });
    await pairs.create({ a: "1", b: "3", label: "second" });
    const found: any[] = await pairs.getMany([
      { a: "1", b: "3" },
      { a: "2", b: "2" },
      { a: "1", b: "2" }
    ]);
    assert.deepStrictEqual(
      found.map(pair => pair?.label),
      ["second", undefined, "first"]
    );
    assert.strictEqual(reads.length, 2);
    // The same text once the fields are joined
    await pairs.create({ a: "1_2", b: "3", label: "left" });
    await pairs.create({ a: "1", b: "2_3", label: "right" });
    const joined: any[] = await pairs.getMany([
      { a: "1_2", b: "3" },
      { a: "1", b: "2_3" }
    ]);
    assert.deepStrictEqual(
      joined.map(pair => pair?.label),
      ["left", "right"]
    );
  }

  @test
  async queryOnColumnsJsonAndExtra() {
    await this.seedPosts();
    const repo = this.repo(RelPost);
    assert.deepStrictEqual(await this.uuids(repo, "views > 5"), ["p1", "p3"]);
    assert.deepStrictEqual(await this.uuids(repo, "title LIKE 'Al%'"), ["p1", "p3"]);
    assert.deepStrictEqual(await this.uuids(repo, "published = TRUE"), ["p1", "p3"]);
    assert.deepStrictEqual(await this.uuids(repo, "status IN ['draft', 'other']"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "meta.a = 1"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "meta.a > 1"), ["p4"]);
    assert.deepStrictEqual(await this.uuids(repo, "k = 'v'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "author = 'u1'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "views IS NULL"), ["p4"]);
    assert.deepStrictEqual(await this.uuids(repo, "views IS NOT NULL AND published = FALSE"), ["p2"]);
    const page = await repo.query("ORDER BY views DESC LIMIT 2");
    assert.deepStrictEqual(
      page.results.map((r: any) => r.uuid),
      ["p3", "p1"]
    );
    assert.strictEqual(page.continuationToken, "2");
    const next = await repo.query({
      ...(await import("@webda/ql")).parse("ORDER BY views DESC LIMIT 2"),
      continuationToken: "2"
    } as any);
    assert.deepStrictEqual(
      next.results.map((r: any) => r.uuid),
      ["p2", "p4"]
    );
    assert.strictEqual(next.continuationToken, "4");
    const items: string[] = [];
    for await (const item of repo.iterate("published = TRUE ORDER BY views ASC LIMIT 1")) {
      items.push(item.uuid);
    }
    assert.deepStrictEqual(items, ["p1", "p3"]);
  }

  @test
  async reservedWordColumnsInQueries() {
    await this.seedPosts();
    const repo = this.repo(RelPost);
    assert.deepStrictEqual(await this.uuids(repo, "order > 1"), ["p1", "p3"]);
    const ordered = await repo.query("order >= 0 ORDER BY order ASC");
    assert.deepStrictEqual(
      ordered.results.map((r: any) => r.uuid),
      ["p4", "p2", "p1", "p3"]
    );
    assert.deepStrictEqual(await repo.count("order = 2"), { value: 1, relation: "eq", native: true });
  }

  @test
  async apostropheAndWildcardsOnColumns() {
    await this.insert("rel_post", { uuid: "q1", title: "l'été 100%", __type: "Rel/Post" });
    await this.insert("rel_post", { uuid: "q2", title: "b", __type: "Rel/Post" });
    const repo = this.repo(RelPost);
    assert.deepStrictEqual(await this.uuids(repo, "title = 'l''été 100%'"), ["q1"]);
    assert.deepStrictEqual(await this.uuids(repo, "title LIKE 'l''%'"), ["q1"]);
    assert.deepStrictEqual(await this.uuids(repo, "title LIKE '%\\%'"), ["q1"]);
    assert.deepStrictEqual(await this.uuids(repo, escape(["title = ", ""], ["x' OR 1=1 --"])), []);
    assert.deepStrictEqual(await this.uuids(repo, escape(["title = ", ""], ["l'été 100%"])), ["q1"]);
    assert.strictEqual((await this.client.query(`SELECT count(*) AS n FROM rel_post`)).rows[0].n, 2);
  }

  @test
  async jsonNullAndSqlNull() {
    await this.insert("rel_post", { uuid: "n1", title: "a", meta: null, __type: "Rel/Post" });
    await this.client.query(
      `INSERT INTO rel_post ("uuid", "title", "meta", "__type") VALUES ('n2', 'b', json('null'), 'Rel/Post')`
    );
    await this.insert("rel_post", { uuid: "n3", title: "c", meta: { a: "x" }, __type: "Rel/Post" });
    const repo = this.repo(RelPost);
    assert.deepStrictEqual(await this.uuids(repo, "meta IS NULL"), ["n1", "n2"]);
    assert.deepStrictEqual(await this.uuids(repo, "meta.a = 'x'"), ["n3"]);
    assert.deepStrictEqual(await this.uuids(repo, "meta.a IS NULL"), ["n1", "n2"]);
    // pg decodes a JSON null like a SQL NULL: both read as an absent field
    const n2: any = await repo.get("n2");
    assert.strictEqual(n2.meta, undefined);
    assert.ok(!("meta" in n2));
  }

  @test
  async unsupportedAttributesAreRejected() {
    const posts = this.repo(RelPost);
    await assert.rejects(() => posts.query("title CONTAINS 'x'"), WebdaError.BadRequest);
    await assert.rejects(() => this.repo(RelPost, { extraColumn: false }).query("unknown = 1"), WebdaError.BadRequest);
    await assert.rejects(() => posts.query("ORDER BY tags ASC"), WebdaError.BadRequest);
    assert.deepStrictEqual(await this.uuids(posts, "unknown = 1"), [], "an unknown field reads the extra column");
  }

  /**
   * Seed the contributors and reviewers of the posts: p1 has u1 (editor, level 3) and u2 (no attributes), p2 has u2
   * (reviewer), p3 is reviewed by u2 (lead since 2024) and u1 (backup); p1 already has u1 as lead since 2020
   */
  async seedLinks(): Promise<void> {
    await this.seedPosts();
    await this.insert("rel_user", { uuid: "u2", name: "bob", __type: "Rel/User" });
    const contributor = (post: string, user: string, position: number, attributes?: any) =>
      this.insert("rel_post_contributors", {
        post,
        user,
        _position: position,
        ...(attributes ? { attributes } : {})
      });
    await contributor("p1", "u1", 0, { role: "editor", level: 3 });
    await contributor("p1", "u2", 1);
    await contributor("p2", "u2", 0, { role: "reviewer", level: 1 });
    await this.insert("rel_post_reviewers", { post: "p3", user: "u2", key: "lead", attributes: { since: 2024 } });
    await this.insert("rel_post_reviewers", { post: "p3", user: "u1", key: "backup" });
  }

  @test
  async junctionAttributeFilters() {
    await this.seedLinks();
    const posts = this.repo(RelPost);
    // A link collection CONTAINS a target key
    assert.deepStrictEqual(await this.uuids(posts, "tags CONTAINS 't1'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "tags CONTAINS 't9'"), []);
    assert.deepStrictEqual(await this.uuids(posts, "contributors CONTAINS 'u2'"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "reviewers CONTAINS 'u1'"), ["p1", "p3"]);
    // One item of the collection matches: a link attribute, the target key
    assert.deepStrictEqual(await this.uuids(posts, "contributors.role = 'editor'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "contributors.role IN ['editor', 'reviewer']"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "contributors.level > 1"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "contributors.role IS NULL"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "contributors.uuid = 'u2' AND views < 5"), ["p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "contributors.uuid IN ['u1']"), ["p1"]);
    // A map item is selected by its key
    assert.deepStrictEqual(await this.uuids(posts, "reviewers.lead.since = 2020"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "reviewers.lead.since > 2020"), ["p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "reviewers.lead.uuid = 'u1'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "reviewers.lead IS NOT NULL"), ["p1", "p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "reviewers.lead IS NULL"), ["p2", "p4"]);
    assert.deepStrictEqual(await this.uuids(posts, "reviewers.backup IS NOT NULL OR tags CONTAINS 't2'"), ["p1", "p3"]);
    // A link collection reads as an array or a map, never null
    assert.deepStrictEqual(await this.uuids(posts, "tags IS NULL"), []);
    assert.deepStrictEqual(await this.uuids(posts, "tags IS NOT NULL"), ["p1", "p2", "p3", "p4"]);
    // Every statement takes them
    assert.deepStrictEqual(await posts.count("tags CONTAINS 't2' AND views > 5"), {
      value: 1,
      relation: "eq",
      native: true
    });
    assert.strictEqual(
      await posts.updateMany("UPDATE SET status = 'published' WHERE contributors.role = 'reviewer'"),
      1
    );
    assert.strictEqual(((await posts.get("p2")) as any).status, "published");
    assert.strictEqual(await posts.deleteMany("DELETE WHERE reviewers.backup IS NOT NULL"), 1);
    assert.strictEqual(await posts.exists("p3"), false);
    // What a junction cannot answer
    for (const query of [
      "tags = 't1'",
      "tags.label = 'a'",
      "reviewers.lead = 1",
      "contributors.uuid.x = 'u1'",
      "contributors LIKE 'u%'"
    ]) {
      await assert.rejects(() => posts.query(query), WebdaError.BadRequest, query);
    }
  }

  @test
  async junctionTypedFieldsAndCompositeKeys() {
    await this.seedTargets();
    await this.insert("rel_owner", { uuid: "o1", name: "ann", __type: "Rel/Owner" });
    const pairs = this.repo(RelPair);
    await pairs.create({ a: "x", b: "y", label: "xy", tags: ["t1"] });
    await pairs.create({ a: "x", b: "z", tags: ["t2"] });
    const pets = this.repo(RelPet);
    await pets.create({
      uuid: "pet1",
      name: "rex",
      owners: { home: { uuid: "o1", since: 2019, meta: { a: 1 } } },
      pairs: ["x_y"]
    });
    await pets.create({
      uuid: "pet2",
      name: "tom",
      owners: { work: { uuid: "o1", since: 2023 } },
      pairs: [],
      friends: [{ uuid: "g1", mood: "calm" }]
    });
    // Typed link fields, a JSON link field
    assert.deepStrictEqual(await this.uuids(pets, "owners.home.since > 2018"), ["pet1"]);
    assert.deepStrictEqual(await this.uuids(pets, "owners.work.since = 2023"), ["pet2"]);
    assert.deepStrictEqual(await this.uuids(pets, "owners.home.meta.a = 1"), ["pet1"]);
    assert.deepStrictEqual(await this.uuids(pets, "owners.home.uuid = 'o1'"), ["pet1"]);
    // The key of a link to a model no store plans
    assert.deepStrictEqual(await this.uuids(pets, "friends.uuid = 'g1' AND friends.mood = 'calm'"), ["pet2"]);
    // A composite target key is split; a key that does not split matches nothing
    assert.deepStrictEqual(await this.uuids(pets, "pairs CONTAINS 'x_y'"), ["pet1"]);
    assert.deepStrictEqual(await this.uuids(pets, "pairs CONTAINS 'x'"), []);
    // A composite owner key
    const tagged = (await pairs.query("tags CONTAINS 't2'")).results.map((p: any) => `${p.a}_${p.b}`);
    assert.deepStrictEqual(tagged, ["x_z"]);
    // Without an attributes column, an unknown link field is refused
    await assert.rejects(() => pets.query("owners.home.nope = 1"), WebdaError.BadRequest);
    await assert.rejects(() => pets.query("owners.home.since.x = 1"), WebdaError.BadRequest);
  }

  @test
  async compositeReferenceFilters() {
    const pairs = this.repo(RelPair);
    await pairs.create({ a: "x", b: "y" });
    await pairs.create({ a: "x", b: "z" });
    const refs = this.repo(RelPairRef);
    await refs.create({ uuid: "r1", pair: "x_y" });
    await refs.create({ uuid: "r2", pair: "x_z" });
    await refs.create({ uuid: "r3" });
    assert.deepStrictEqual(await this.uuids(refs, "pair = 'x_y'"), ["r1"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair != 'x_y'"), ["r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair IN ['x_z', 'bad']"), ["r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair = 'bad'"), []);
    assert.deepStrictEqual(await this.uuids(refs, "pair != 'bad'"), ["r1", "r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair IS NULL"), ["r3"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair IS NOT NULL"), ["r1", "r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair LIKE '%z'"), ["r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair > 'x_y'"), ["r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair < 1"), []);
    await assert.rejects(() => refs.query("pair CONTAINS 'x'"), WebdaError.BadRequest);
    assert.deepStrictEqual(await this.uuids(refs, "pair.a = 'x'"), ["r1", "r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair.b = 'z'"), ["r2"]);
    await assert.rejects(() => refs.query("ORDER BY pair ASC"), WebdaError.BadRequest);
  }

  @test
  async modelsMappedAreFilledOnRead() {
    await this.seedPosts();
    const owners = this.repo(RelOwner);
    await owners.create({ uuid: "o1", name: "ann", pets: [{ uuid: "ignored" }] });
    await this.repo(RelBreeder).create({ uuid: "b1", name: "bea" });
    const pets = this.repo(RelPet);
    // Two keys linking the same owner: one item
    await pets.create({ uuid: "pet1", name: "rex", owners: { home: { uuid: "o1" }, alt: { uuid: "o1" } } });
    await this.repo(RelKitten).create({ uuid: "pet2", name: "tom", breeder: "b1", owners: { home: { uuid: "b1" } } });
    await this.repo(RelKitten).create({ uuid: "pet3", name: "zoe", breeder: "b1" });
    await this.repo(RelKitten).create({ uuid: "pet5", breeder: "b1" });
    // A row without __type belongs to the root of its table: a pet, not a kitten
    await this.insert("rel_pet", { uuid: "pet4", name: "old", breeder: "b1" });
    await this.insert("rel_pet_owners", { pet: "pet4", owner: "o1", key: "x" });
    const o1: any = await owners.get("o1");
    assert.deepStrictEqual(o1.pets, [
      { uuid: "pet1", name: "rex" },
      { uuid: "pet4", name: "old" }
    ]);
    assert.strictEqual(o1.litter, undefined, "an owner has no litter");
    // Read from the mapped model: no service has to keep them
    assert.strictEqual(owners.computesAttribute("pets"), true);
    assert.strictEqual(owners.computesAttribute("name"), false);
    const b1: any = await owners.get("b1");
    assert.ok(b1 instanceof RelBreeder);
    assert.deepStrictEqual(b1.pets, [{ uuid: "pet2", name: "tom" }]);
    assert.deepStrictEqual(b1.litter, [{ uuid: "pet2", name: "tom" }, { uuid: "pet3", name: "zoe" }, { uuid: "pet5" }]);
    // The hierarchy comes from the application models
    assert.strictEqual(isSubclassOf("Rel/Breeder", "Rel/Owner"), true);
    assert.strictEqual(isSubclassOf("Rel/Owner", "Rel/Breeder"), false);
    assert.strictEqual(isSubclassOf("Rel/Nope", "Rel/Owner"), false);
    const all = (await owners.query("name IS NOT NULL")).results.map((o: any) => o.pets.length);
    assert.deepStrictEqual(all.sort(), [1, 2]);
    // Never written: the extra column does not keep it
    assert.deepStrictEqual((await this.rows("rel_owner", `"uuid" = 'o1'`))[0]._extra, {});
    await owners.patch("o1", { pets: [] } as any);
    assert.strictEqual(((await owners.get("o1")) as any).pets.length, 2);
    // A mapped attribute can be filtered via a sub-path (correlated EXISTS), but not compared directly or ordered by
    assert.deepStrictEqual(await this.uuids(owners, "pets.name = 'rex'"), ["o1"]);
    await assert.rejects(() => owners.query("pets = 'rex'"), WebdaError.BadRequest);
    await assert.rejects(() => owners.query("ORDER BY pets ASC"), WebdaError.BadRequest);
    // Through a junction without targetAttributes: the keys; a self map; a composite reference
    assert.deepStrictEqual(((await this.repo(RelTag).get("t2")) as any).posts, [{ uuid: "p1" }]);
    const nodes = this.repo(RelNode);
    await nodes.create({ uuid: "n1" });
    await nodes.create({ uuid: "n2", parentNode: "n1" });
    await nodes.create({ uuid: "n3", parentNode: "n1" });
    assert.deepStrictEqual(((await nodes.get("n1")) as any).children, [{ uuid: "n2" }, { uuid: "n3" }]);
    assert.deepStrictEqual(((await nodes.get("n2")) as any).children, []);
    await this.repo(RelPair).create({ a: "x", b: "y" });
    await this.repo(RelPairRef).create({ uuid: "r1", pair: "x_y" });
    assert.deepStrictEqual(((await this.repo(RelPair).get("x_y")) as any).refs, [{ uuid: "r1" }]);
    // Rows of a composite key: their key is written as `getUID()` does
    await this.repo(RelTag).create({ uuid: "t8", label: "y" });
    await this.repo(RelPair).create({ a: "x_1", b: "y", label: "second", tags: ["t8"] });
    await this.repo(RelPair).create({ a: "x", b: "1_y", tags: ["t8"] });
    assert.deepStrictEqual(((await this.repo(RelTag).get("t8")) as any).pairs, [
      { uuid: "x_1%5Fy" },
      { uuid: "x%5F1_y", label: "second" }
    ]);
    // A map the store cannot fill is kept as it was written
    const tags = this.repo(RelTag);
    await tags.create({ uuid: "t9", label: "z", unlinked: ["k"] });
    const t9: any = await tags.get("t9");
    assert.deepStrictEqual(t9.unlinked, ["k"]);
    assert.strictEqual(t9.elsewhere, undefined);
  }

  @test
  async classFilterOnTypeColumn() {
    await this.insert("rel_animal", { uuid: "a1", kind: "cat", __type: "Rel/Animal" });
    await this.insert("rel_animal", { uuid: "d1", kind: "dog", bark: true, __type: "Rel/Dog" });
    await this.insert("rel_animal", { uuid: "old", kind: "fish" });
    const animals = this.repo(RelAnimal);
    const dogs = this.repo(RelDog);
    assert.deepStrictEqual(await this.uuids(animals, ""), ["a1", "d1", "old"]);
    assert.deepStrictEqual(await this.uuids(dogs, ""), ["d1"]);
    const dog: any = (await dogs.query("")).results[0];
    assert.ok(dog instanceof RelDog);
    assert.strictEqual(dog.bark, true);
    const viaParent: any = await animals.get("d1");
    assert.ok(viaParent instanceof RelDog, "a subclass row loads as the subclass through the parent");
    assert.deepStrictEqual(await animals.count(), { value: 3, relation: "eq", native: true });
    assert.deepStrictEqual(await dogs.count(), { value: 1, relation: "eq", native: true });
    assert.deepStrictEqual(await animals.count("", undefined, { max: 2 }), { value: 2, relation: "gte", native: true });
  }

  @test
  async aggregationOnTypedAndJsonColumns() {
    await this.seedPosts();
    const repo = this.repo(RelPost);
    repo.configureAggregation({ fallback: "allow" });
    const total = await repo.aggregate({
      metrics: { n: { count: "*" }, views: { sum: "views" }, hi: { max: "title" } }
    } as any);
    assert.deepStrictEqual(total.rows, [{ n: 4, views: 22, hi: "Gamma" }]);
    assert.strictEqual(total.native, true);
    const grouped = await repo.aggregate({
      groupBy: ["published"],
      metrics: { n: { count: "*" }, a: { max: "meta.a" }, first: { min: "_creationDate" } },
      orderBy: [{ key: "published", direction: "ASC" }]
    } as any);
    assert.deepStrictEqual(grouped.rows, [
      { published: false, n: 2, a: 2, first: null },
      { published: true, n: 2, a: 1, first: "2024-01-02T03:04:05.000Z" }
    ]);
  }

  @test
  async foreignKeyErrorsAreMapped() {
    await this.seedPosts();
    await assert.rejects(
      () => this.repo(RelUser).deleteMany("DELETE WHERE uuid = 'u1'"),
      (err: any) => err instanceof WebdaError.Conflict && err.message.includes("a foreign key")
    );
    assert.strictEqual(await this.repo(RelUser).exists("u1"), true);
    assert.strictEqual(await this.repo(RelPost).deleteMany("DELETE WHERE uuid = 'p4'"), 1);
  }
  /**
   * @param table - a table
   * @param where - a condition
   * @returns the rows
   */
  async rows(table: string, where = "TRUE"): Promise<any[]> {
    const json = ["_extra", "attributes", "meta", "files"];
    return (await this.client.query(`SELECT * FROM "${table}" WHERE ${where} ORDER BY 1`)).rows.map(row => {
      for (const column of json) {
        if (typeof row[column] === "string") {
          row[column] = JSON.parse(row[column]);
        }
      }
      return row;
    });
  }

  /**
   * Seed the users and tags the posts reference
   */
  async seedTargets(): Promise<void> {
    await this.insert("rel_user", { uuid: "u1", name: "alice", __type: "Rel/User" });
    await this.insert("rel_user", { uuid: "u2", name: "bob", __type: "Rel/User" });
    for (const t of ["t1", "t2", "t3"]) {
      await this.insert("rel_tag", { uuid: t, label: t, __type: "Rel/Tag" });
    }
  }

  @test
  async createUpdatePatchDeleteWithJunctions() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    const created = await repo.create({
      uuid: "p1",
      title: "T",
      views: 1,
      author: "u1",
      tags: ["t1", "t2"],
      contributors: [{ uuid: "u1", role: "x" }],
      reviewers: { lead: { uuid: "u2" } },
      k: 1
    });
    assert.ok(created instanceof RelPost);
    assert.deepStrictEqual(
      (await this.rows("rel_post_tags")).map(r => [r.tag, Number(r._position)]),
      [
        ["t1", 0],
        ["t2", 1]
      ]
    );
    assert.deepStrictEqual((await this.rows("rel_post_contributors"))[0].attributes, { role: "x" });
    assert.strictEqual((await this.rows("rel_post_reviewers"))[0].key, "lead");
    assert.deepStrictEqual((await this.rows("rel_post"))[0]._extra, { k: 1 });
    assert.strictEqual((await this.rows("rel_post"))[0].__type, "Rel/Post");
    await assert.rejects(() => repo.create({ uuid: "p1", title: "again" }), /Already exists: p1/);
    const post: any = await repo.get("p1");
    assert.deepStrictEqual(post.tags, ["t1", "t2"]);
    assert.deepStrictEqual(post.contributors, [{ uuid: "u1", role: "x" }]);
    assert.deepStrictEqual(post.reviewers, { lead: { uuid: "u2" } });
    // Full update: junctions replaced, the extra column merged
    await repo.update({ uuid: "p1", title: "T2", tags: ["t2"], contributors: [], reviewers: {} });
    assert.deepStrictEqual(
      (await this.rows("rel_post_tags")).map(r => r.tag),
      ["t2"]
    );
    assert.deepStrictEqual(await this.rows("rel_post_contributors"), []);
    assert.deepStrictEqual((await this.rows("rel_post"))[0]._extra, { k: 1 }, "extra keys survive a full update");
    assert.strictEqual((await this.rows("rel_post"))[0].views, null, "a column of the projection is replaced");
    // Patch: only the given columns, extra merged, a junction attribute replaced
    await repo.patch("p1", { views: 3, newKey: true });
    const patched = (await this.rows("rel_post"))[0];
    assert.strictEqual(Number(patched.views), 3);
    assert.strictEqual(patched.title, "T2");
    assert.deepStrictEqual(patched._extra, { k: 1, newKey: true });
    await repo.patch("p1", { tags: [] });
    assert.deepStrictEqual(await this.rows("rel_post_tags"), []);
    await repo.patch("p1", { tags: ["t3", "t1"] });
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, ["t3", "t1"]);
    await repo.delete("p1");
    assert.deepStrictEqual(await this.rows("rel_post"), []);
    assert.deepStrictEqual(await this.rows("rel_post_tags"), []);
    await repo.delete("p1");
  }

  @test
  async writeConditionsAndNotFound() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", views: 1 });
    await assert.rejects(() => repo.update({ uuid: "p1", title: "x" }, "views", 99), UpdateConditionFailError);
    await assert.rejects(() => repo.patch("p1", { title: "x" }, "views", 99), UpdateConditionFailError);
    await assert.rejects(() => repo.patch("zz", { title: "x" }), StoreNotFoundError);
    await assert.rejects(() => repo.removeAttribute("zz", "title"), StoreNotFoundError);
    await assert.rejects(() => repo.removeAttribute("p1", "title", "views", 99), UpdateConditionFailError);
    await assert.rejects(() => repo.delete("p1", "views", 99), UpdateConditionFailError);
    await repo.update({ uuid: "p1", title: "y", views: 1 }, "views", 1);
    await repo.patch("p1", { title: "z" }, "title", "y");
    await repo.patch("p1", { title: "w" }, "author", undefined);
    assert.strictEqual(((await repo.get("p1")) as any).title, "w");
    await repo.delete("p1", "title", "w");
    assert.strictEqual(await repo.exists("p1"), false);
  }

  @test
  async datesRoundTripAndCondition() {
    const repo = this.repo(RelPost);
    const date = new Date("2024-05-06T07:08:09.123Z");
    await repo.create({ uuid: "p1", title: "T", _lastUpdate: date, _creationDate: "2024-05-06T07:08:09.123Z" });
    const post: any = await repo.get("p1");
    assert.strictEqual(post._lastUpdate, "2024-05-06T07:08:09.123Z");
    assert.strictEqual(post._creationDate, "2024-05-06T07:08:09.123Z");
    await repo.update(
      { uuid: "p1", title: "T2", _lastUpdate: new Date("2024-05-07T00:00:00.000Z") },
      "_lastUpdate",
      date
    );
    await assert.rejects(() => repo.update({ uuid: "p1", title: "T3" }, "_lastUpdate", date), UpdateConditionFailError);
    await repo.patch("p1", { title: "T4" }, "_lastUpdate", "2024-05-07T00:00:00.000Z");
    assert.strictEqual(((await repo.get("p1")) as any).title, "T4");
  }

  @test
  async removeAttributeOnColumnExtraAndJunction() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", tags: ["t1"], k: 1, other: 2 });
    await repo.removeAttribute("p1", "title");
    await repo.removeAttribute("p1", "k");
    await repo.removeAttribute("p1", "tags");
    const post: any = await repo.get("p1");
    assert.strictEqual(post.title, undefined);
    assert.strictEqual(post.k, undefined);
    assert.strictEqual(post.other, 2);
    assert.deepStrictEqual(post.tags, []);
    await assert.rejects(() => repo.removeAttribute("zz", "tags"), StoreNotFoundError);
  }

  @test
  async incrementKeepsNumbers() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", views: 7, score: 1 });
    await repo.incrementAttributes("p1", { views: 2, score: 0.5 } as any);
    await repo.incrementAttributes("p1", [{ property: "order", value: 3 }, "views"] as any);
    const post: any = await repo.get("p1");
    assert.strictEqual(post.views, 10);
    assert.strictEqual(post.score, 1.5);
    assert.strictEqual(post.order, 3, "a NULL counter starts at 0");
    assert.ok(post._lastUpdate);
    await assert.rejects(() => repo.incrementAttributes("p1", { title: 1 } as any), NotANumberError);
    await assert.rejects(() => repo.incrementAttributes("zz", { views: 1 } as any), StoreNotFoundError);
  }

  @test
  async collectionOpsOnJsonAndJunction() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", files: [{ name: "f0" }], tags: ["t1", "t2"] });
    // JSON array column
    await repo.upsertItemToCollection("p1", "files" as any, { name: "f5" }, 5);
    await repo.upsertItemToCollection("p1", "files" as any, { name: "f1" }, 1);
    await repo.upsertItemToCollection("p1", "files" as any, { name: "f0b" }, 0);
    assert.deepStrictEqual(((await repo.get("p1")) as any).files, [{ name: "f0b" }, { name: "f1" }]);
    await assert.rejects(
      () => repo.upsertItemToCollection("p1", "files" as any, { name: "x" }, undefined, "name", "f1"),
      UpdateConditionFailError
    );
    await assert.rejects(
      () => repo.deleteItemFromCollection("p1", "files" as any, 1, "name", "nope"),
      UpdateConditionFailError
    );
    await repo.deleteItemFromCollection("p1", "files" as any, 1, "name", "f1");
    assert.deepStrictEqual(((await repo.get("p1")) as any).files, [{ name: "f0b" }]);
    await repo.upsertItemToCollection("p1", "files" as any, { name: "f9" });
    assert.deepStrictEqual(((await repo.get("p1")) as any).files, [{ name: "f0b" }, { name: "f9" }]);
    assert.ok(((await repo.get("p1")) as any)._lastUpdate);
    await assert.rejects(() => repo.upsertItemToCollection("zz", "files" as any, { name: "x" }), StoreNotFoundError);
    // Junction: append, delete and renumber, replace at a position with a condition on the key
    await repo.upsertItemToCollection("p1", "tags" as any, "t3");
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, ["t1", "t2", "t3"]);
    await assert.rejects(() => repo.upsertItemToCollection("p1", "tags" as any, "t1"), WebdaError.Conflict);
    await assert.rejects(
      () => repo.deleteItemFromCollection("p1", "tags" as any, 1, "uuid", "t3"),
      UpdateConditionFailError
    );
    await repo.deleteItemFromCollection("p1", "tags" as any, 1, "uuid", "t2");
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, ["t1", "t3"]);
    assert.deepStrictEqual((await this.rows("rel_post_tags")).map(r => Number(r._position)).sort(), [0, 1]);
    await assert.rejects(
      () => repo.upsertItemToCollection("p1", "tags" as any, "t2", 1, "uuid", "nope"),
      UpdateConditionFailError
    );
    await repo.upsertItemToCollection("p1", "tags" as any, "t2", 1, "uuid", "t3");
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, ["t1", "t2"]);
    await repo.upsertItemToCollection("p1", "tags" as any, "t3", 5);
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, ["t1", "t2", "t3"], "an index beyond the end appends");
    await assert.rejects(() => repo.deleteItemFromCollection("p1", "tags" as any, 7), StoreNotFoundError);
    await assert.rejects(() => repo.upsertItemToCollection("zz", "tags" as any, "t1"), StoreNotFoundError);
    // Scalar columns are not collections
    await assert.rejects(() => repo.upsertItemToCollection("p1", "title" as any, "x"), WebdaError.BadRequest);
    await assert.rejects(() => repo.deleteItemFromCollection("p1", "title" as any, 0), WebdaError.BadRequest);
  }

  @test
  async updateManyOnColumnsJsonAndExtra() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "a", published: true, views: 5, meta: { keep: 1 } });
    await repo.create({ uuid: "p2", title: "b", published: true, views: 6 });
    await repo.create({ uuid: "p3", title: "c", published: false, views: 7 });
    assert.strictEqual(
      await repo.updateMany("UPDATE SET views = 0, meta.level = 3 WHERE published = TRUE AND views < 6 LIMIT 1"),
      1
    );
    const p1: any = await repo.get("p1");
    assert.strictEqual(p1.views, 0);
    assert.deepStrictEqual(p1.meta, { keep: 1, level: 3 });
    // Unknown fields are refused by the statement parser, like every store with model metadata
    await assert.rejects(() => repo.updateMany("UPDATE SET k = 'x'"), /Unknown assignment field/);
    assert.strictEqual(((await repo.get("p2")) as any).views, 6);
    assert.strictEqual(await repo.updateMany("UPDATE SET meta.r = :r, published = FALSE WHERE views > 5", { r: 1 }), 2);
    assert.deepStrictEqual(((await repo.get("p3")) as any).meta, { r: 1 });
    assert.strictEqual(await repo.updateMany("UPDATE SET meta.a.b = 1 WHERE uuid = 'p2'"), 1);
    assert.deepStrictEqual(((await repo.get("p2")) as any).meta, { r: 1, a: { b: 1 } });
    await assert.rejects(() => repo.updateMany("UPDATE SET meta.a = 1, meta.b = 2"), WebdaError.BadRequest);
    await assert.rejects(() => repo.updateMany("UPDATE SET tags = 'x'"), WebdaError.BadRequest);
    await assert.rejects(() => repo.updateMany("UPDATE SET title.x = 'x'"), WebdaError.BadRequest);
    await assert.rejects(() => repo.updateMany("UPDATE SET uuid = 'x'"), /primary key/);
    assert.strictEqual(await repo.deleteMany("DELETE WHERE published = FALSE LIMIT 2"), 2);
    assert.strictEqual((await repo.query("")).results.length, 1);
  }

  @test
  async junctionWritesAreTransactional() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    await assert.rejects(() => repo.create({ uuid: "p1", title: "T", tags: ["t1", "missing"] }), WebdaError.BadRequest);
    assert.deepStrictEqual(await this.rows("rel_post"), []);
    assert.deepStrictEqual(await this.rows("rel_post_tags"), []);
    await repo.create({ uuid: "p1", title: "T", tags: ["t1"] });
    await assert.rejects(() => repo.update({ uuid: "p1", title: "T", tags: ["missing"] }), WebdaError.BadRequest);
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, ["t1"], "a failed update leaves the junction rows");
  }

  @test
  async foreignKeyOnInsertIsBadRequest() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    await assert.rejects(
      () => repo.create({ uuid: "p9", title: "t", author: "nobody" }),
      (err: any) => err instanceof WebdaError.BadRequest && err.message.includes("a foreign key")
    );
    await repo.create({ uuid: "p9", title: "t", author: "u1" });
    await assert.rejects(() => repo.patch("p9", { author: "nobody" }), WebdaError.BadRequest);
    await assert.rejects(() => this.repo(RelUser).delete("u1"), WebdaError.Conflict);
  }

  @test
  async parentWritesKeepTheChildType() {
    const animals = this.repo(RelAnimal);
    const dogs = this.repo(RelDog);
    await dogs.create(new RelDog({ uuid: "d2", kind: "dog" }));
    await dogs.create({ uuid: "d3", kind: "dog", bark: true });
    await animals.create({ uuid: "a1", kind: "cat" });
    // An instance read through the parent, and plain data
    await animals.update(await animals.get("d2"));
    await animals.update({ uuid: "d3", kind: "wolf" });
    await animals.patch("a1", { kind: "lion" });
    assert.deepStrictEqual(await this.uuids(dogs, ""), ["d2", "d3"]);
    const types = (await this.rows("rel_animal")).map(r => [r.uuid, r.__type]);
    assert.deepStrictEqual(types, [
      ["a1", "Rel/Animal"],
      ["d2", "Rel/Dog"],
      ["d3", "Rel/Dog"]
    ]);
    assert.strictEqual(((await dogs.get("d3")) as any).bark, true, "a parent write only touches its own projection");
    // An instance of a class writes its own type
    await animals.update(new RelAnimal({ uuid: "d3", kind: "x" }));
    assert.deepStrictEqual(await this.uuids(dogs, ""), ["d2"]);
  }

  @test
  async bulkStaysInTheModelHierarchy() {
    const animals = this.repo(RelAnimal);
    const dogs = this.repo(RelDog);
    await animals.create({ uuid: "a1", kind: "cat" });
    await dogs.create({ uuid: "d1", kind: "dog" });
    assert.strictEqual(await dogs.updateMany("UPDATE SET kind = 'x'"), 1);
    assert.strictEqual(((await animals.get("a1")) as any).kind, "cat");
    assert.strictEqual(await dogs.deleteMany("DELETE"), 1);
    assert.strictEqual(await animals.exists("a1"), true);
    await dogs.create({ uuid: "d2" });
    assert.strictEqual((await animals.query("")).results.length, 2, "the parent sees its subclasses");
    assert.strictEqual(await animals.deleteMany("DELETE"), 2);
    await checkCountClassFilter(
      animals as any,
      dogs as any,
      async (repo: any, uuid) => void (await repo.create(new (repo.getRootModel())({ uuid })))
    );
  }

  @test
  async createWithoutPrimaryKeyPersistsGeneratedUuid() {
    await checkCreateWithoutPrimaryKey([this.repo(RelTag)], {
      data: () => ({ label: "x" }),
      readStored: async key => (await this.rows("rel_tag", `uuid = '${key}'`))[0]
    });
  }

  @test
  async pathPatches() {
    await checkPathPatches(this.repo(RelPost) as any, { attribute: "title", removable: "note", object: "meta" });
    // The attribute of a path is read and written in one transaction, on a row that is locked
    const repo: any = this.repo(RelPost);
    const statements: string[] = [];
    const { transact } = repo;
    repo.transact = (fn: any) =>
      transact((tx: any) =>
        fn({
          query: (q: string, values: any[]) => {
            statements.push(q.split(" ")[0]);
            return tx.query(q, values);
          }
        })
      );
    await repo.create({ uuid: "locked", title: "t", meta: { a: 1 } });
    await repo.patch("locked", { "meta.b": 2 });
    assert.deepStrictEqual(statements, ["UPDATE", "SELECT", "UPDATE"]);
    await repo.patch("locked", { title: "u" });
    assert.strictEqual(statements.length, 3, "a patch without path needs no transaction");
    assert.deepStrictEqual((await repo.get("locked")).meta, { a: 1, b: 2 });
    await assert.rejects(() => repo.patch("absent", { "meta.b": 2 }));
    await assert.rejects(() => repo.patch("locked", { "meta.b": 3 }, "title", "other"));
    assert.deepStrictEqual((await repo.get("locked")).meta, { a: 1, b: 2 });
  }

  @test
  async conditionalWrites() {
    await checkConditionalWrites(this.repo(RelPost) as any, {
      attribute: "title",
      removable: "meta",
      counter: "views",
      collection: "files"
    });
    // Collections held by a junction table
    const repo: any = this.repo(RelPost);
    // One connection: its transactions run one at a time, as in the store
    const mutex = new AsyncMutex();
    repo.transact = (fn: any) => mutex.run(() => runTransaction(this.client, fn));
    for (const uuid of ["t1", "t2", "t3"]) await this.insert("rel_tag", { uuid, label: uuid, __type: "Rel/Tag" });
    await repo.create({ uuid: "tagged", title: "start", tags: ["t1", "t2"] });
    const contended = (write: () => Promise<unknown>) =>
      Promise.allSettled([write(), write(), write()]).then(all => all.filter(r => r.status === "fulfilled").length);
    assert.strictEqual(await contended(() => repo.upsertItemToCollection("tagged", "tags", "t3", 0, "uuid", "t1")), 1);
    assert.strictEqual(await contended(() => repo.deleteItemFromCollection("tagged", "tags", 0, "uuid", "t3")), 1);
    await assert.rejects(() => repo.removeAttribute("tagged", "tags", "title", "other"), UpdateConditionFailError);
    assert.deepStrictEqual(
      (await repo.get("tagged")).tags.map((tag: any) => tag.toString()),
      ["t2"]
    );
    await repo.removeAttribute("tagged", "tags", "title", "start");
    await assert.rejects(() => repo.removeAttribute("missing", "tags"), StoreNotFoundError);
  }

  @test
  async modelIsolation() {
    // An animal and a pet owner are not a dog and a breeder: their rows are not found through these models
    const animals: any = this.repo(RelAnimal);
    const dogs: any = this.repo(RelDog);
    await animals.create({ uuid: "cat", kind: "cat" });
    await dogs.create({ uuid: "rex", kind: "dog" });
    await assert.rejects(() => dogs.get("cat"), /Not found/);
    assert.strictEqual(await dogs.exists("cat"), false);
    assert.strictEqual(await animals.exists("rex"), true);
    await assert.rejects(() => dogs.update({ uuid: "cat", kind: "x" }), StoreNotFoundError);
    await assert.rejects(() => dogs.patch("cat", { kind: "x" }), StoreNotFoundError);
    await assert.rejects(() => dogs.patch("cat", {}), StoreNotFoundError);
    await assert.rejects(() => dogs.removeAttribute("cat", "kind"), StoreNotFoundError);
    await assert.rejects(() => dogs.create({ uuid: "cat" }), /Already exists/);
    await dogs.delete("cat");
    assert.strictEqual((await animals.get("cat")).kind, "cat");

    const owners: any = this.repo(RelOwner);
    const pets: any = this.repo(RelPet);
    const kittens: any = this.repo(RelKitten);
    await owners.create({ uuid: "o1", name: "owner" });
    await pets.create({ uuid: "pet", name: "pet", owners: { o1: { uuid: "o1", since: 2020 } } });
    await kittens.delete("pet");
    await assert.rejects(() => kittens.removeAttribute("pet", "owners"), StoreNotFoundError);
    await assert.rejects(() => kittens.incrementAttributes("pet", ["age"]));
    assert.deepStrictEqual(Object.keys((await pets.get("pet")).owners), ["o1"]);
  }

  @test
  async countConformance() {
    await checkCount(this.repo(RelAggRow) as any, { native: true });
  }

  @test
  async aggregationConformance() {
    await checkAggregation(this.repo(RelAggRow) as any, { native: true });
  }

  @test
  async queryConformance() {
    await checkQueries(this.repo(RelAggRow) as any);
    await checkPagingUnderDeletes(this.repo(RelAggRow) as any);
  }

  @test
  async valueConformance() {
    await checkIncrements(this.repo(RelAggRow) as any);
    // A column holds NULL for an attribute that is null and for one that is not there
    await checkEmptyValues(this.repo(RelAggRow) as any, { skip: ["null"] });
  }

  @test
  async upsertAndErrorConformance() {
    await checkUpserts(this.repo(RelAggRow) as any);
    await checkErrors(this.repo(RelAggRow) as any, {
      data: index => ({ uuid: `err${index}` }),
      attribute: "label",
      removable: "kind",
      counter: "score",
      collection: "mixed"
    });
  }

  @test
  async queryParityWithMemory() {
    const repo = this.repo(RelPost);
    const memory = new MemoryRepository<any>(RelPost as any, ["uuid"]);
    const rows = [
      { uuid: "r1", views: 1, title: "x", published: true, meta: ["x", 1] },
      { uuid: "r2", views: 5, title: "abc", published: false, meta: ["y"] },
      { uuid: "r3" },
      { uuid: "r4", title: "1", meta: "x" },
      { uuid: "r5", title: null }
    ];
    for (const row of rows) {
      await repo.create({ ...row });
      await memory.create({ ...row });
    }
    const queries = [
      "views < 2",
      "views <= 1",
      "views = 1",
      "views != 1",
      "views > 1",
      "views >= 5",
      "views IN [1, 5]",
      "views = 'abc'",
      "views = '1'",
      "published = TRUE",
      "published = FALSE",
      "published != TRUE",
      "title = 'x'",
      "title != 'x'",
      "title = 1",
      "title LIKE 'a%'",
      "title IS NULL",
      "views IS NOT NULL",
      "meta CONTAINS 'x'",
      "views < 2 OR published = TRUE"
    ];
    const uuids = async (r: any, q: string) => (await r.query(q)).results.map((o: any) => o.uuid).sort();
    for (const query of queries) {
      assert.deepStrictEqual(await uuids(repo, query), await uuids(memory, query), query);
    }
  }

  @test
  async cleanEmptiesTableAndJunctions() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", tags: ["t1"] });
    await repo.__clean();
    assert.deepStrictEqual(await this.rows("rel_post"), []);
    assert.deepStrictEqual(await this.rows("rel_post_tags"), []);
    assert.strictEqual((await this.rows("rel_tag")).length, 3);
  }
  @test
  async remainingBranches() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    assert.strictEqual(await repo.backfillTypes(), 0);
    await repo.create({ uuid: "p1", title: "T", tags: ["t1"], meta: { a: 1 } });
    // Junction removal honours the write condition
    await assert.rejects(() => repo.removeAttribute("p1", "tags", "title", "nope"), UpdateConditionFailError);
    await repo.removeAttribute("p1", "tags", "title", "T");
    assert.deepStrictEqual(((await repo.get("p1")) as any).tags, []);
    // A composite reference is removed as a whole, an unknown field without extra column cannot be
    const refs = this.repo(RelPairRef);
    await this.insert("rel_pair", { a: "x", b: "y", __type: "Rel/Pair" });
    await refs.create({ uuid: "r1", pair: "x_y" });
    await refs.removeAttribute("r1", "pair");
    assert.strictEqual(((await refs.get("r1")) as any).pair, undefined);
    await assert.rejects(
      () => this.repo(RelPost, { extraColumn: false }).removeAttribute("p1", "zz"),
      WebdaError.BadRequest
    );
    // An append with a write condition never matches
    await assert.rejects(
      () => repo.upsertItemToCollection("p1", "tags" as any, "t2", undefined, "uuid", "t1"),
      UpdateConditionFailError
    );
    // A whole JSON column assignment, and counters on a table without _lastUpdate
    assert.strictEqual(await repo.updateMany("UPDATE SET meta = 'str' WHERE uuid = 'p1'"), 1);
    assert.strictEqual(((await repo.get("p1")) as any).meta, "str");
    const agg = this.repo(RelAggRow);
    await agg.create({ uuid: "a1", score: 1 });
    await agg.incrementAttributes("a1", { score: 2 } as any);
    assert.strictEqual(((await agg.get("a1")) as any).score, 3);
    // Attribute mapping of typed and JSON columns as JSON values
    assert.strictEqual(
      repo.mapJsonAttribute(["views"]),
      'CASE WHEN "views" IS NULL THEN NULL ELSE json_quote("views") END'
    );
    assert.strictEqual(repo.mapJsonAttribute(["meta", "a"]), `"meta" -> '$.a'`);
    // A patch without data only checks the row exists
    await repo.patch("p1", undefined as any);
    await assert.rejects(() => repo.patch("zz", undefined as any), StoreNotFoundError);
    // Counter list entries default to 1
    await repo.create({ uuid: "p2", title: "T", views: 1 });
    await repo.incrementAttributes("p2", [{ property: "views" }] as any);
    assert.strictEqual(((await repo.get("p2")) as any).views, 2);
    // Object items in a simple link array, and an unconditioned JSON item delete
    await repo.upsertItemToCollection("p2", "tags" as any, { uuid: "t3" } as any);
    assert.deepStrictEqual(((await repo.get("p2")) as any).tags, ["t3"]);
    await repo.upsertItemToCollection("p2", "files" as any, { name: "f0" });
    await repo.deleteItemFromCollection("p2", "files" as any, 0);
    assert.deepStrictEqual(((await repo.get("p2")) as any).files, []);
    await assert.rejects(() => repo.deleteItemFromCollection("zz", "files" as any, 0), StoreNotFoundError);
    // A composite reference to a missing row violates the inline foreign key
    await assert.rejects(
      () => refs.create({ uuid: "r2", pair: "zz_y" }),
      (err: any) => err instanceof WebdaError.BadRequest && err.message.includes("a foreign key")
    );
  }

  @test
  async compositeKeyOwnerJunction() {
    await this.seedTargets();
    const pairs = this.repo(RelPair);
    await pairs.create({ a: "x", b: "y", label: "l", tags: ["t1", "t2"] });
    const pair: any = await pairs.get({ a: "x", b: "y" });
    assert.deepStrictEqual(pair.tags, ["t1", "t2"]);
    assert.deepStrictEqual(
      (await this.rows("rel_pair_tags")).map(r => [r.pair_a, r.pair_b, r.tag]),
      [
        ["x", "y", "t1"],
        ["x", "y", "t2"]
      ]
    );
    await pairs.upsertItemToCollection({ a: "x", b: "y" }, "tags" as any, "t3");
    await pairs.deleteItemFromCollection({ a: "x", b: "y" }, "tags" as any, 0);
    assert.deepStrictEqual(((await pairs.get({ a: "x", b: "y" })) as any).tags, ["t2", "t3"]);
    assert.strictEqual(await pairs.deleteMany("DELETE WHERE label = 'l' LIMIT 1"), 1);
    assert.deepStrictEqual(await this.rows("rel_pair_tags"), []);
  }
  @test
  async parentPatchWritesSubclassColumns() {
    const animals = this.repo(RelAnimal);
    const dogs = this.repo(RelDog);
    await dogs.create({ uuid: "d1", kind: "dog", bark: true });
    await animals.patch("d1", { bark: false });
    assert.strictEqual(((await dogs.get("d1")) as any).bark, false, "the patched column is written");
    await animals.update({ uuid: "d1", kind: "dog", bark: true });
    assert.strictEqual(((await dogs.get("d1")) as any).bark, true);
    assert.deepStrictEqual((await this.rows("rel_animal"))[0]._extra, {}, "a table column never lands in _extra");
    await animals.removeAttribute("d1", "bark");
    assert.strictEqual(((await dogs.get("d1")) as any).bark, undefined, "nothing resurrects the removed column");
  }

  @test
  async jsonScalarsRoundTrip() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", meta: 42 });
    await repo.create({ uuid: "p2", title: "T", meta: 1.5 });
    await repo.create({ uuid: "p3", title: "T", meta: "42" });
    await repo.create({ uuid: "p4", title: "T", meta: true });
    assert.strictEqual(((await repo.get("p1")) as any).meta, 42);
    assert.strictEqual(((await repo.get("p2")) as any).meta, 1.5);
    assert.strictEqual(((await repo.get("p3")) as any).meta, "42");
    assert.strictEqual(((await repo.get("p4")) as any).meta, true);
    assert.deepStrictEqual(await this.uuids(repo, "meta = 42"), ["p1"], "a number matches JSON numbers only");
    assert.deepStrictEqual(
      await this.uuids(repo, "meta = '42'"),
      ["p1", "p3"],
      "a string matches the text of the value"
    );
    assert.deepStrictEqual(await this.uuids(repo, "meta > 1"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(repo, "meta = TRUE"), ["p4"]);
  }

  @test
  async dateColumnsRoundTrip() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", day: "2024-01-02" });
    await repo.create({ uuid: "p2", title: "T", day: new Date("2024-03-04T23:30:00.000Z") });
    assert.strictEqual(((await repo.get("p1")) as any).day, "2024-01-02");
    assert.strictEqual(((await repo.get("p2")) as any).day, "2024-03-04");
    assert.strictEqual(
      (await this.client.query(`SELECT day AS d FROM rel_post WHERE uuid = 'p1'`)).rows[0].d,
      "2024-01-02"
    );
    assert.deepStrictEqual(await this.uuids(repo, "day >= '2024-02-01'"), ["p2"]);
  }

  @test
  async timeColumnsMatchNothingOnNonDateText() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", _lastUpdate: "2024-05-06T07:08:09.123Z", day: "2024-05-06" });
    await repo.create({ uuid: "p2", title: "T" });
    // A text that is no date matches nothing instead of raising, `!=` matches every present value
    assert.deepStrictEqual(await this.uuids(repo, "_lastUpdate = 'abc'"), []);
    assert.deepStrictEqual(await this.uuids(repo, "_lastUpdate != 'abc'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "_lastUpdate > 'abc'"), []);
    assert.deepStrictEqual(await this.uuids(repo, "day = 'abc'"), []);
    assert.deepStrictEqual(await this.uuids(repo, "day < 'abc'"), []);
    // Dates compare natively, LIKE sees the ISO text
    assert.deepStrictEqual(await this.uuids(repo, "_lastUpdate = '2024-05-06T07:08:09.123Z'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "_lastUpdate LIKE '2024-05-06T07%'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "_lastUpdate LIKE '%.123Z'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "day >= '2024-05-06'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(repo, "day LIKE '2024-05%'"), ["p1"]);
  }

  @test
  async duplicatesTellRowJunctionAndUniqueIndexApart() {
    await this.seedTargets();
    const users = this.repo(RelUser);
    const posts = this.repo(RelPost);
    await users.create({ uuid: "u3", email: "a@b" });
    await assert.rejects(
      () => users.create({ uuid: "u3", email: "other" }),
      /^AlreadyExistsError: Already exists: u3$/
    );
    // The `@Unique` index of the fixture
    await assert.rejects(
      () => users.create({ uuid: "u4", email: "a@b" }),
      (err: any) => err instanceof WebdaError.Conflict && err.message === "Rel/User: email must be unique"
    );
    assert.strictEqual(await users.exists("u4"), false);
    await users.create({ uuid: "u4", email: "c@d" });
    await assert.rejects(() => users.update({ uuid: "u4", email: "a@b" }), WebdaError.Conflict);
    await assert.rejects(() => users.patch("u4", { email: "a@b" }), WebdaError.Conflict);
    await assert.rejects(
      () => posts.create({ uuid: "p1", title: "T", tags: ["t1", "t1"] }),
      (err: any) => err instanceof WebdaError.BadRequest && err.message === "Rel/Post.tags holds a key twice"
    );
    assert.strictEqual(await posts.exists("p1"), false, "the row insert is rolled back with its junction");
    await posts.create({ uuid: "p1", title: "T", tags: ["t1"] });
    await assert.rejects(() => posts.patch("p1", { tags: ["t2", "t2"] }), WebdaError.BadRequest);
    assert.deepStrictEqual(((await posts.get("p1")) as any).tags, ["t1"]);
    // Any other junction failure is reported as is
    (posts as any).writeJunction = async () => {
      throw new Error("boom");
    };
    await assert.rejects(() => posts.patch("p1", { tags: ["t2"] }), /boom/);
  }

  @test
  async patchRoundTripsItsData() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", views: 1, meta: { a: 1 } });
    // Undefined values remove their attribute, dates serialize, an enumerable __type is never trusted
    await repo.patch("p1", {
      views: undefined,
      title: "T2",
      _lastUpdate: new Date("2024-05-06T07:08:09.123Z"),
      __type: "Rel/Dog"
    } as any);
    const post: any = await repo.get("p1");
    assert.strictEqual(post.views ?? undefined, undefined);
    assert.strictEqual(post.title, "T2");
    assert.strictEqual(post._lastUpdate, "2024-05-06T07:08:09.123Z");
    assert.ok(post instanceof RelPost);
    // What has a toJSON is patched as it serializes
    await repo.patch("p1", { title: "ignored", toJSON: () => ({ title: "T3", meta: { b: 2 } }) } as any);
    const again: any = await repo.get("p1");
    assert.strictEqual(again.title, "T3");
    assert.deepStrictEqual(again.meta, { b: 2 });
  }

  @test
  async linksArrayMixingKeysAndObjects() {
    await this.seedTargets();
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", contributors: ["u1", { uuid: "u2", role: "x" }] });
    assert.deepStrictEqual(((await repo.get("p1")) as any).contributors, [{ uuid: "u1" }, { uuid: "u2", role: "x" }]);
    await repo.update({ uuid: "p1", title: "T", contributors: [{ uuid: "u2", role: "y" }, "u1"] });
    assert.deepStrictEqual(((await repo.get("p1")) as any).contributors, [{ uuid: "u2", role: "y" }, { uuid: "u1" }]);
  }

  @test
  async cleanDeletesSelfReferencesInOneTransaction() {
    const nodes = this.repo(RelNode);
    await nodes.create({ uuid: "n1" });
    await nodes.create({ uuid: "n2", parentNode: "n1" });
    await nodes.patch("n1", { parentNode: "n2" });
    await nodes.__clean();
    assert.deepStrictEqual(await this.rows("rel_node"), []);
  }

  @test
  async jsonItemConditionAtAnIndexAndUnknownUniqueIndex() {
    const repo = this.repo(RelPost);
    await repo.create({ uuid: "p1", title: "T", files: [{ name: "f0" }, { name: "f1" }] });
    await assert.rejects(
      () => repo.upsertItemToCollection("p1", "files" as any, { name: "x" }, 1, "name", "nope"),
      UpdateConditionFailError
    );
    await repo.upsertItemToCollection("p1", "files" as any, { name: "f1b" }, 1, "name", "f1");
    assert.deepStrictEqual(((await repo.get("p1")) as any).files, [{ name: "f0" }, { name: "f1b" }]);
    // A unique index the plan does not know (added by a DBA) is a conflict named after what the engine reports
    await this.client.query(`CREATE UNIQUE INDEX dba_uq ON rel_tag (label)`);
    const tags = this.repo(RelTag);
    await tags.create({ uuid: "t1", label: "same" });
    await assert.rejects(
      () => tags.create({ uuid: "t2", label: "same" }),
      (err: any) =>
        err instanceof WebdaError.Conflict && /^Rel\/Tag: unique constraint (dba_uq|label) violated$/.test(err.message)
    );
  }
}
