import { UuidModel, WebdaError, useApplication, useCore, useRepository } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import * as WebdaQL from "@webda/ql";
import { RelPair } from "@webda/sql/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { __resetDatabases } from "./dbregistry.js";
import { SQLiteRelationalParameters, SQLiteRelationalStore } from "./sqliterelationalstore.service.js";

class RwOrg extends UuidModel {
  name?: string;
  tier?: string;
  employees?: number;
  active?: boolean;
  parent?: string;
  meta?: Record<string, any>;
}

class RwTag extends UuidModel {
  name?: string;
}

class RwAuthor extends UuidModel {
  name?: string;
  email?: string;
  score?: number;
  verified?: boolean;
  bio?: string;
  org?: string;
  meta?: Record<string, any>;
  tags?: string[];
  posts?: any[];
  mappedPosts?: any[];
}

class RwPost extends UuidModel {
  name?: string;
  title?: string;
  published?: boolean;
  views?: number;
  author?: string;
  reviewer?: string;
  ticket?: string;
  keyRef?: string;
  meta?: Record<string, any>;
}

class RwPerson extends UuidModel {
  name?: string;
  org?: string;
}

class RwVipPerson extends RwPerson {
  level?: number;
}

class RwTicket extends UuidModel {
  name?: string;
  vip?: string;
}

class RwKeyPair extends RelPair {}

class RwKeyRef extends UuidModel {
  name?: string;
  pair?: string;
}

const RW_MODELS = ["Rw/Org", "Rw/Tag", "Rw/Author", "Rw/Post", "Rw/Person", "Rw/KeyPair", "Rw/KeyRef"];

const str = { type: "string" };

function buildMeta(
  identifier: string,
  properties: Record<string, any>,
  options: {
    required?: string[];
    primaryKey?: string[];
    separator?: string;
    relations?: Record<string, any>;
    ancestors?: string[];
    subclasses?: any[];
  } = {}
): any {
  return {
    Identifier: identifier,
    Import: "",
    Plural: `${identifier.split("/").pop()}s`,
    Schemas: { Stored: { type: "object", properties, required: options.required ?? ["uuid"] } },
    Relations: options.relations ?? {},
    Ancestors: options.ancestors ?? [],
    Subclasses: options.subclasses ?? [],
    PrimaryKey: options.primaryKey ?? ["uuid"],
    ...(options.separator ? { PrimaryKeySeparator: options.separator } : {}),
    Events: [],
    Reflection: {},
    Actions: {},
    Aliases: []
  };
}

function registerWebdaQLModels(): void {
  const app = useApplication();
  if ((app.getModels()["Rw/Post"] as unknown) === RwPost) {
    return;
  }
  const defs: Array<[string, any, any]> = [
    [
      "Rw/Org",
      RwOrg,
      buildMeta(
        "Rw/Org",
        {
          uuid: str,
          name: str,
          tier: str,
          employees: { type: "integer" },
          active: { type: "boolean" },
          parent: str,
          meta: { type: "object" }
        },
        {
          relations: {
            links: [{ attribute: "parent", model: "Rw/Org", type: "LINK" }],
            queries: [{ attribute: "vips", model: "Rw/VipPerson", targetAttribute: "org" }]
          }
        }
      )
    ],
    ["Rw/Tag", RwTag, buildMeta("Rw/Tag", { uuid: str, name: str })],
    [
      "Rw/Author",
      RwAuthor,
      buildMeta(
        "Rw/Author",
        {
          uuid: str,
          name: str,
          email: str,
          score: { type: "number" },
          verified: { type: "boolean" },
          bio: str,
          org: str,
          meta: { type: "object" },
          tags: { type: "array", items: str }
        },
        {
          relations: {
            links: [
              { attribute: "org", model: "Rw/Org", type: "LINK" },
              { attribute: "tags", model: "Rw/Tag", type: "LINKS_SIMPLE_ARRAY" }
            ],
            queries: [{ attribute: "posts", model: "Rw/Post", targetAttribute: "author" }],
            maps: [
              {
                attribute: "mappedPosts",
                model: "Rw/Post",
                targetLink: "author",
                targetAttributes: ["name", "published"]
              }
            ]
          }
        }
      )
    ],
    [
      "Rw/Post",
      RwPost,
      buildMeta(
        "Rw/Post",
        {
          uuid: str,
          name: str,
          title: str,
          published: { type: "boolean" },
          views: { type: "integer" },
          author: str,
          reviewer: str,
          ticket: str,
          keyRef: str,
          meta: { type: "object" }
        },
        {
          relations: {
            parent: { attribute: "author", model: "Rw/Author" },
            links: [
              { attribute: "reviewer", model: "Rw/Author", type: "LINK" },
              { attribute: "ticket", model: "Rw/Ticket", type: "LINK" },
              { attribute: "keyRef", model: "Rw/KeyRef", type: "LINK" }
            ]
          }
        }
      )
    ],
    [
      "Rw/Person",
      RwPerson,
      buildMeta(
        "Rw/Person",
        { uuid: str, name: str, org: str },
        {
          subclasses: [RwVipPerson],
          relations: { links: [{ attribute: "org", model: "Rw/Org", type: "LINK" }] }
        }
      )
    ],
    [
      "Rw/VipPerson",
      RwVipPerson,
      buildMeta(
        "Rw/VipPerson",
        { uuid: str, name: str, org: str, level: { type: "integer" } },
        {
          ancestors: ["Rw/Person"],
          relations: { links: [{ attribute: "org", model: "Rw/Org", type: "LINK" }] }
        }
      )
    ],
    [
      "Rw/Ticket",
      RwTicket,
      buildMeta(
        "Rw/Ticket",
        { uuid: str, name: str, vip: str },
        {
          relations: {
            links: [{ attribute: "vip", model: "Rw/VipPerson", type: "LINK" }]
          }
        }
      )
    ],
    [
      "Rw/KeyPair",
      RwKeyPair,
      buildMeta(
        "Rw/KeyPair",
        { a: str, b: str, label: str },
        { required: ["a", "b"], primaryKey: ["a", "b"], separator: "_" }
      )
    ],
    [
      "Rw/KeyRef",
      RwKeyRef,
      buildMeta(
        "Rw/KeyRef",
        { uuid: str, name: str, pair: str },
        {
          relations: {
            links: [{ attribute: "pair", model: "Rw/KeyPair", type: "LINK" }]
          }
        }
      )
    ]
  ];
  for (const [id, clazz, meta] of defs) {
    app.addModel(id, clazz, meta);
    clazz.registerSerializer(true, id);
  }
}

@suite
export class RelationalWebdaQLTest extends WebdaApplicationTest {
  store!: SQLiteRelationalStore;
  extraStores: string[] = [];

  async beforeEach() {
    await super.beforeEach();
    registerWebdaQLModels();
    this.store = await this.makeStore("relql", {
      database: { name: "relql" },
      models: [...RW_MODELS, "Rw/Ticket"]
    });
  }

  async afterEach() {
    await this.store?.stop();
    for (const name of this.extraStores) {
      delete useCore().getServices()[name];
    }
    this.extraStores = [];
    __resetDatabases();
    await super.afterEach();
  }

  async makeStore(name: string, params: Record<string, any>): Promise<SQLiteRelationalStore> {
    if (name !== "relql") {
      this.extraStores.push(name);
    }
    const store = new SQLiteRelationalStore(name, new SQLiteRelationalParameters().load(params));
    this.registerService(store as any, name);
    return store.resolve().init();
  }

  async seedBlog(): Promise<void> {
    const orgs = useRepository(RwOrg as any);
    const tags = useRepository(RwTag as any);
    const authors = useRepository(RwAuthor as any);
    const posts = useRepository(RwPost as any);

    await orgs.create({
      uuid: "o_acme",
      name: "Acme",
      tier: "enterprise",
      employees: 500,
      active: true,
      meta: { region: "EU" }
    });
    await orgs.create({
      uuid: "o_beta",
      name: "BetaCorp",
      tier: "enterprise",
      employees: 250,
      active: true,
      meta: { region: "US" }
    });
    await orgs.create({
      uuid: "o_tiny",
      name: "TinyLabs",
      tier: "startup",
      employees: 8,
      active: false,
      meta: { region: "APAC" }
    });

    await tags.create({ uuid: "vip", name: "VIP" });
    await tags.create({ uuid: "core", name: "Core" });

    await authors.create({
      uuid: "a1",
      name: "Alice",
      email: "alice@acme.io",
      score: 95,
      verified: true,
      bio: "Principal engineer",
      org: "o_acme",
      meta: { country: "FR", rank: 1, roles: ["lead", "writer"] },
      tags: ["vip", "core"],
      customBadge: "gold"
    } as any);
    await authors.create({
      uuid: "a2",
      name: "Bob",
      email: "bob@beta.io",
      score: 75,
      verified: true,
      bio: "Staff writer",
      org: "o_beta",
      meta: { country: "US", rank: 2, roles: ["writer"] },
      tags: ["core"],
      customBadge: "silver"
    } as any);
    await authors.create({
      uuid: "a3",
      name: "Carol",
      email: "carol@tiny.io",
      score: 40,
      verified: false,
      org: "o_tiny",
      meta: { country: "JP", rank: 3, roles: ["guest"] },
      tags: []
    } as any);

    await posts.create({
      uuid: "p1",
      name: "Alpha",
      title: "Launch Notes",
      published: true,
      views: 150,
      author: "a1",
      reviewer: "a2",
      meta: { topic: "release" }
    });
    await posts.create({
      uuid: "p2",
      name: "Beta",
      title: "Deep Dive",
      published: false,
      views: 50,
      author: "a1",
      reviewer: "a3",
      meta: { topic: "architecture" }
    });
    await posts.create({
      uuid: "p3",
      name: "Gamma",
      title: "Enterprise Guide",
      published: true,
      views: 200,
      author: "a2",
      reviewer: "a1",
      meta: { topic: "guide" }
    });
    await posts.create({
      uuid: "p4",
      name: "Delta",
      title: "Startup Story",
      published: false,
      views: 10,
      author: "a3",
      meta: { topic: "story" }
    });
    await posts.create({
      uuid: "p5",
      name: "Orphan",
      title: "Unassigned Draft",
      published: false,
      views: 5
    });
  }

  async uuids(repo: any, query: string): Promise<string[]> {
    return (await repo.query(query)).results.map((r: any) => r.uuid).sort();
  }

  async captureSQL<R>(fn: () => Promise<R>): Promise<{ result: R; statements: string[] }> {
    const client = this.store.getHandle()!.client;
    const original = client.query.bind(client);
    const statements: string[] = [];
    client.query = (q: string, values?: any[]) => {
      statements.push(q);
      return original(q, values);
    };
    try {
      const result = await fn();
      return { result, statements };
    } finally {
      client.query = original;
    }
  }

  @test
  async singleHopComparisonsAndFastPath() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);

    // Fast path: single-segment reference emits ZERO LEFT JOINs
    const { result: directRes, statements: directSql } = await this.captureSQL(() => posts.query("author = 'a1'"));
    assert.deepStrictEqual(directRes.results.map((r: any) => r.uuid).sort(), ["p1", "p2"]);
    assert.ok(directSql.some(s => s.startsWith("SELECT") && s.includes(`FROM "rw_post"`)));
    assert.strictEqual(
      directSql.some(s => s.includes("LEFT JOIN")),
      false,
      "single-segment reference must not emit LEFT JOIN"
    );

    // Single-hop operators: =, !=, LIKE, IN, IS NULL, IS NOT NULL, numeric, boolean
    assert.deepStrictEqual(await this.uuids(posts, "author.name = 'Alice'"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.name != 'Alice'"), ["p3", "p4"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.name LIKE 'B%'"), ["p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.name IN ['Alice', 'Carol']"), ["p1", "p2", "p4"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.bio IS NULL"), ["p4", "p5"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.bio IS NOT NULL"), ["p1", "p2", "p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.verified = TRUE"), ["p1", "p2", "p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.verified = FALSE"), ["p4"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.score > 80"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.score >= 75"), ["p1", "p2", "p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.score < 75"), ["p4"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.score <= 75"), ["p3", "p4"]);

    // Two distinct relations to the same target table use separate join aliases
    assert.deepStrictEqual(await this.uuids(posts, "author.name = 'Alice' AND reviewer.name = 'Bob'"), ["p1"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.name = 'Alice' AND reviewer.name = 'Carol'"), ["p2"]);
  }

  @test
  async deduplicatedLeftJoinAndOrderBy() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);

    // Multiple conditions + ORDER BY on author.* must emit exactly ONE LEFT JOIN
    const { result, statements } = await this.captureSQL(() =>
      posts.query("author.verified = TRUE AND author.score >= 75 ORDER BY author.name DESC, views ASC")
    );
    assert.deepStrictEqual(
      result.results.map((r: any) => r.uuid),
      ["p3", "p2", "p1"]
    );
    const selectSql = statements.find(s => s.startsWith("SELECT") && s.includes(`FROM "rw_post"`))!;
    const joinMatches = selectSql.match(/LEFT JOIN/g) ?? [];
    assert.strictEqual(joinMatches.length, 1, `expected 1 LEFT JOIN, got: ${selectSql}`);

    // ORDER BY introduces a join when WHERE only references base-table columns (must qualify base columns!)
    const orderedAsc = await posts.query("views >= 5 ORDER BY author.name ASC, name ASC");
    assert.deepStrictEqual(
      orderedAsc.results.map((r: any) => r.uuid),
      ["p5", "p1", "p2", "p3", "p4"]
    );
    const orderedDesc = await posts.query("views >= 5 ORDER BY author.name DESC, name ASC");
    assert.deepStrictEqual(
      orderedDesc.results.map((r: any) => r.uuid),
      ["p4", "p3", "p1", "p2", "p5"]
    );
  }

  @test
  async multiHopJoinsAndOrderBy() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);

    const { result, statements } = await this.captureSQL(() =>
      posts.query("author.org.tier = 'enterprise' AND author.verified = TRUE ORDER BY author.org.name DESC, views ASC")
    );
    assert.deepStrictEqual(
      result.results.map((r: any) => r.uuid),
      ["p3", "p2", "p1"]
    );
    const selectSql = statements.find(s => s.startsWith("SELECT") && s.includes(`FROM "rw_post"`))!;
    const joinMatches = selectSql.match(/LEFT JOIN/g) ?? [];
    assert.strictEqual(joinMatches.length, 2, `expected 2 deduplicated LEFT JOINs, got: ${selectSql}`);

    // Ascending order by 2-hop org name
    const asc = await posts.query("author.org.tier = 'enterprise' ORDER BY author.org.name ASC, name ASC");
    assert.deepStrictEqual(
      asc.results.map((r: any) => r.uuid),
      ["p1", "p2", "p3"]
    );

    // 4-hop self-referential org hierarchy (at MAX_RELATION_DEPTH = 4)
    const orgs = useRepository(RwOrg as any);
    await orgs.create({ uuid: "n0", name: "Root", tier: "root" });
    await orgs.create({ uuid: "n1", name: "L1", parent: "n0" });
    await orgs.create({ uuid: "n2", name: "L2", parent: "n1" });
    await orgs.create({ uuid: "n3", name: "L3", parent: "n2" });
    await orgs.create({ uuid: "n4", name: "L4", parent: "n3" });
    await orgs.create({ uuid: "n5", name: "L5", parent: "n4" });

    assert.deepStrictEqual(await this.uuids(orgs, "parent.parent.parent.parent.name = 'Root'"), ["n4"]);
  }

  @test
  async jsonExtraJunctionAndCompositeKeysOnJoinedTables() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);

    // JSON columns on joined tables (1-hop & 2-hop)
    assert.deepStrictEqual(await this.uuids(posts, "author.meta.country = 'FR'"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.meta.rank > 1"), ["p3", "p4"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.meta.roles CONTAINS 'lead'"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.org.meta.region = 'US'"), ["p3"]);
    const byCountry = await posts.query("author.meta.country IS NOT NULL ORDER BY author.meta.country ASC, name ASC");
    assert.deepStrictEqual(
      byCountry.results.map((r: any) => r.uuid),
      ["p1", "p2", "p4", "p3"]
    );

    // Extra column on joined table
    assert.deepStrictEqual(await this.uuids(posts, "author.customBadge = 'gold'"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.customBadge = 'silver'"), ["p3"]);

    // Junction on joined table
    assert.deepStrictEqual(await this.uuids(posts, "author.tags CONTAINS 'vip'"), ["p1", "p2"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.tags CONTAINS 'core'"), ["p1", "p2", "p3"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.tags IS NULL"), ["p5"]);
    assert.deepStrictEqual(await this.uuids(posts, "author.tags IS NOT NULL"), ["p1", "p2", "p3", "p4"]);

    // Composite primary/foreign key join
    const pairs = useRepository(RwKeyPair as any);
    const refs = useRepository(RwKeyRef as any);
    await pairs.create({ a: "k1", b: "v1", label: "Zebra" });
    await pairs.create({ a: "k1", b: "v2", label: "Alpha" });
    await refs.create({ uuid: "r1", name: "first", pair: "k1_v1" });
    await refs.create({ uuid: "r2", name: "second", pair: "k1_v2" });
    await refs.create({ uuid: "r3", name: "empty" });

    assert.deepStrictEqual(await this.uuids(refs, "pair.label = 'Alpha'"), ["r2"]);
    assert.deepStrictEqual(await this.uuids(refs, "pair.a = 'k1'"), ["r1", "r2"]);
    const sortedRefs = await refs.query("pair.a = 'k1' ORDER BY pair.label ASC");
    assert.deepStrictEqual(
      sortedRefs.results.map((r: any) => r.uuid),
      ["r2", "r1"]
    );
  }

  @test
  async paginationOnJoinedAndOrderedQueries() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);

    // Cursor pagination (unordered joined query — qualifies afterKey and exactValue!)
    const page1 = await posts.query("author.org.tier = 'enterprise' LIMIT 2");
    assert.deepStrictEqual(
      page1.results.map((r: any) => r.uuid),
      ["p1", "p2"]
    );
    assert.ok(page1.continuationToken, "expected cursor continuationToken");
    const page2 = await posts.query({
      ...WebdaQL.parse("author.org.tier = 'enterprise' LIMIT 2"),
      continuationToken: page1.continuationToken
    } as any);
    assert.deepStrictEqual(
      page2.results.map((r: any) => r.uuid),
      ["p3"]
    );
    assert.strictEqual(page2.continuationToken, undefined);

    // Offset pagination (ordered joined query)
    const ord1 = await posts.query("author.org.tier = 'enterprise' ORDER BY author.org.name DESC, views ASC LIMIT 2");
    assert.deepStrictEqual(
      ord1.results.map((r: any) => r.uuid),
      ["p3", "p2"]
    );
    assert.ok(ord1.continuationToken);
    const ord2 = await posts.query({
      ...WebdaQL.parse("author.org.tier = 'enterprise' ORDER BY author.org.name DESC, views ASC LIMIT 2"),
      continuationToken: ord1.continuationToken
    } as any);
    assert.deepStrictEqual(
      ord2.results.map((r: any) => r.uuid),
      ["p1"]
    );
    assert.strictEqual(ord2.continuationToken, undefined);

    // Async iteration across joined pages
    const seen: string[] = [];
    for await (const item of posts.iterate("author.org.tier = 'enterprise' ORDER BY views DESC LIMIT 1")) {
      seen.push((item as any).uuid);
    }
    assert.deepStrictEqual(seen, ["p3", "p1", "p2"]);
  }

  @test
  async oneToManyAndModelsMappedExists() {
    await this.seedBlog();
    const authors = useRepository(RwAuthor as any);

    // OneToMany (query relation) via correlated EXISTS — no duplicate authors and no LEFT JOIN!
    const { result: publishedAuthors, statements: oneToManySql } = await this.captureSQL(() =>
      authors.query("posts.published = TRUE")
    );
    assert.deepStrictEqual(publishedAuthors.results.map((a: any) => a.uuid).sort(), ["a1", "a2"]);
    const authorSelect = oneToManySql.find(s => s.startsWith("SELECT") && s.includes(`FROM "rw_author"`))!;
    assert.ok(authorSelect.includes("EXISTS (SELECT 1 FROM"), `expected EXISTS subquery, got: ${authorSelect}`);
    assert.strictEqual(authorSelect.includes("LEFT JOIN"), false, `unexpected LEFT JOIN in: ${authorSelect}`);
    assert.deepStrictEqual(await this.uuids(authors, "posts.views >= 200"), ["a2"]);
    assert.deepStrictEqual(await this.uuids(authors, "posts.published = FALSE AND org.tier = 'enterprise'"), ["a1"]);

    // ModelsMapped (map relation) via correlated EXISTS
    assert.deepStrictEqual(await this.uuids(authors, "mappedPosts.published = TRUE"), ["a1", "a2"]);
    assert.deepStrictEqual(await this.uuids(authors, "mappedPosts.name = 'Delta'"), ["a3"]);

    // Multi-hop through OneToMany -> BelongTo/RelateTo
    assert.deepStrictEqual(await this.uuids(authors, "posts.reviewer.name = 'Carol'"), ["a1"]);

    // Mapped / OneToMany without sub-path still fails with BadRequest
    await assert.rejects(() => authors.query("posts = 'p1'"), WebdaError.BadRequest);
    await assert.rejects(() => authors.query("mappedPosts = 'p1'"), WebdaError.BadRequest);
    await assert.rejects(() => authors.query("ORDER BY posts ASC"), WebdaError.BadRequest);
  }

  @test
  async countUpdateManyAndDeleteManyWithRelations() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);
    const authors = useRepository(RwAuthor as any);

    // count() with LEFT JOIN and capped max
    assert.deepStrictEqual(await posts.count("author.org.tier = 'enterprise'"), {
      value: 3,
      relation: "eq",
      native: true
    });
    assert.deepStrictEqual(await posts.count("author.org.tier = 'enterprise'", undefined, { max: 2 }), {
      value: 2,
      relation: "gte",
      native: true
    });
    // count() with OneToMany EXISTS
    assert.deepStrictEqual(await authors.count("posts.published = TRUE"), {
      value: 2,
      relation: "eq",
      native: true
    });

    // updateMany() with relation-path filter (uses correlated EXISTS, never LEFT JOIN)
    const { result: updatedCount, statements: updateSql } = await this.captureSQL(() =>
      posts.updateMany("UPDATE SET published = TRUE WHERE author.org.tier = 'startup'")
    );
    assert.strictEqual(updatedCount, 1);
    assert.ok(updateSql.some(s => s.startsWith("UPDATE") && s.includes("EXISTS (SELECT 1 FROM")));
    assert.strictEqual(
      updateSql.some(s => s.includes("LEFT JOIN")),
      false
    );
    assert.strictEqual(((await posts.get("p4")) as any).published, true);
    assert.strictEqual(((await posts.get("p5")) as any).published, false);

    // updateMany() with OneToMany EXISTS
    assert.strictEqual(await authors.updateMany("UPDATE SET verified = TRUE WHERE posts.views = 10"), 1);
    assert.strictEqual(((await authors.get("a3")) as any).verified, true);

    // deleteMany() with IS NULL relation-path filter (matches both p4 whose author has no bio and p5 with no author)
    assert.strictEqual(await posts.deleteMany("DELETE WHERE author.bio IS NULL"), 2);
    assert.deepStrictEqual(await this.uuids(posts, ""), ["p1", "p2", "p3"]);

    // deleteMany() with multi-hop relation-path filter + LIMIT
    assert.strictEqual(await posts.deleteMany("DELETE WHERE author.org.name = 'Acme' LIMIT 1"), 1);
    assert.deepStrictEqual(await posts.count("author.org.name = 'Acme'"), {
      value: 1,
      relation: "eq",
      native: true
    });

    // deleteMany() with 1-hop relation-path filter
    assert.strictEqual(await posts.deleteMany("DELETE WHERE author.name = 'Bob'"), 1);
    assert.strictEqual(await posts.exists("p3"), false);
  }

  @test
  async ambiguousColumnsAndSharedTableInheritance() {
    await this.seedBlog();
    const posts = useRepository(RwPost as any);

    // Base table and joined tables all share uuid, name, meta, _extra, __type
    const res = await posts.query(
      "name != 'Orphan' AND author.name = 'Alice' AND author.org.name = 'Acme' AND meta.topic = 'release' ORDER BY name ASC, author.name DESC"
    );
    assert.deepStrictEqual(
      res.results.map((r: any) => r.uuid),
      ["p1"]
    );

    // Shared-table inheritance: Ticket.vip targets Rw/VipPerson (subclass in rw_person)
    const persons = useRepository(RwPerson as any);
    const vips = useRepository(RwVipPerson as any);
    const tickets = useRepository(RwTicket as any);
    const orgs = useRepository(RwOrg as any);
    const authors = useRepository(RwAuthor as any);
    const keyPairs = useRepository(RwKeyPair as any);
    const keyRefs = useRepository(RwKeyRef as any);
    await orgs.create({ uuid: "org-vip", name: "VipOrg" });
    await persons.create({ uuid: "per1", name: "Regular", org: "org-vip" });
    await vips.create({ uuid: "vip1", name: "VIP One", level: 5, org: "org-vip" });
    await tickets.create({ uuid: "tk1", name: "NormalRef", vip: "per1" });
    await tickets.create({ uuid: "tk2", name: "VipRef", vip: "vip1" });
    await keyPairs.create({ a: "k1", b: "k2", label: "Composite" });
    await keyRefs.create({ uuid: "kr1", name: "Ref1", pair: "k1_k2" });
    await authors.create({ uuid: "a-vip", name: "VipAuthor", org: "org-vip" });
    await posts.create({ uuid: "p-vip", title: "VipPost", author: "a-vip", ticket: "tk2", keyRef: "kr1" });

    // Reverse mapped query targeting polymorphic subclass filters __type
    assert.deepStrictEqual(await this.uuids(orgs, "vips.name = 'VIP One'"), ["org-vip"]);
    assert.deepStrictEqual(await this.uuids(orgs, "vips.name = 'Regular'"), []);
    // Multi-hop inside reverse mapped EXISTS with polymorphic final hop (posts -> ticket -> vip)
    assert.deepStrictEqual(await this.uuids(authors, "posts.ticket.vip.name = 'VIP One'"), ["a-vip"]);
    assert.deepStrictEqual(await this.uuids(authors, "posts.ticket.vip.name = 'Regular'"), []);
    // Composite-key reference comparison on a joined related table (post -> keyRef -> pair)
    assert.deepStrictEqual(await this.uuids(posts, "keyRef.pair = 'k1_k2'"), ["p-vip"]);
    // Clear FK reference before deleting ticket tk2 below
    await posts.delete("p-vip");

    // Because Rw/Ticket.vip targets Rw/VipPerson, the LEFT JOIN filters __type to Rw/VipPerson only
    assert.deepStrictEqual(await this.uuids(tickets, "vip.name = 'VIP One'"), ["tk2"]);
    assert.deepStrictEqual(await this.uuids(tickets, "vip.name = 'Regular'"), []);
    assert.deepStrictEqual(await this.uuids(tickets, "vip.name IS NULL"), ["tk1"]);
    // Same semantics in correlated EXISTS (deleteMany)
    assert.strictEqual(await tickets.deleteMany("DELETE WHERE vip.name = 'Regular'"), 0);
    assert.strictEqual(await tickets.deleteMany("DELETE WHERE vip.name = 'VIP One'"), 1);
    assert.deepStrictEqual(await this.uuids(tickets, ""), ["tk1"]);
  }

  @test
  async maxDepthUnknownAttributesAndSqlInjectionRejected() {
    await this.seedBlog();
    const orgs = useRepository(RwOrg as any);
    const posts = useRepository(RwPost as any);

    // Exceeding MAX_RELATION_DEPTH (4 hops) throws BadRequest
    await assert.rejects(() => orgs.query("parent.parent.parent.parent.parent.name = 'Root'"), WebdaError.BadRequest);
    await assert.rejects(() => orgs.count("parent.parent.parent.parent.parent.name = 'Root'"), WebdaError.BadRequest);
    await assert.rejects(
      () => orgs.deleteMany("DELETE WHERE parent.parent.parent.parent.parent.name = 'Root'"),
      WebdaError.BadRequest
    );

    // Scalar sub-path on a related column throws BadRequest
    await assert.rejects(() => posts.query("author.name.sub = 'Alice'"), WebdaError.BadRequest);
    await assert.rejects(() => posts.query("ORDER BY author.name.sub ASC"), WebdaError.BadRequest);

    // Reverse mapped relation exceeding MAX_RELATION_DEPTH and non-scalar IS NULL inside EXISTS
    const authors = useRepository(RwAuthor as any);
    await assert.rejects(() => authors.query("posts.author.posts.author.posts.title = 'x'"), WebdaError.BadRequest);
    await authors.query("posts.author.tags IS NULL");

    // Strict store (extraColumn: false) rejects unknown attribute on related table and reverse mapped relation
    const strictStore = await this.makeStore("relql_strict", {
      database: { name: "relql_strict" },
      models: ["Rw/Org", "Rw/Tag", "Rw/Author", "Rw/Post"],
      extraColumn: false
    });
    try {
      const strictPosts = strictStore.getRepository(RwPost as any);
      const strictAuthors = strictStore.getRepository(RwAuthor as any);
      await assert.rejects(() => strictPosts.query("author.doesNotExist = 'x'"), WebdaError.BadRequest);
      await assert.rejects(() => strictAuthors.query("posts.doesNotExist = 'x'"), WebdaError.BadRequest);
    } finally {
      await strictStore.stop();
    }

    // SQL injection attempts in paths are rejected
    await assert.rejects(() => posts.query("author.name'; DROP TABLE rw_post; -- = 'x'"));
    await assert.rejects(() =>
      posts.query({
        type: "SELECT",
        filter: new WebdaQL.ComparisonExpression("=", "author.name'); DROP TABLE rw_post; --", "x")
      } as any)
    );
    await assert.rejects(() =>
      posts.query({
        type: "SELECT",
        filter: new WebdaQL.AndExpression([]),
        orderBy: [{ field: "author.name; DROP TABLE rw_post", direction: "ASC" }]
      } as any)
    );
    // Direct checkPath / duplicateExpression / buildCountSQL / mapJsonAttribute / jsonPath branches
    const rawRepo = (posts as any).repository;
    assert.throws(() => rawRepo.checkPath([]), WebdaError.BadRequest);
    assert.throws(
      () => rawRepo.mapExpressionAttribute(["author", "name; DROP TABLE rw_post"]),
      /Invalid attribute path/
    );
    assert.throws(() => rawRepo.mapExpressionAttribute(["title", "sub"]), WebdaError.BadRequest);
    assert.throws(() => rawRepo.buildCountSQL(WebdaQL.parse("").filter, 0, []), WebdaError.BadRequest);
    assert.ok(rawRepo.duplicateExpression(WebdaQL.parse("title = 'x'").filter));
    assert.strictEqual(
      (await posts.query({ type: "SELECT", filter: new WebdaQL.BooleanExpression(true) } as any)).results.length,
      5
    );
    // Calling mapExpressionAttribute / sortKeys on a related path outside a query planner rejects cleanly
    assert.throws(() => rawRepo.mapExpressionAttribute(["author", "name"]), WebdaError.BadRequest);
    assert.throws(() => rawRepo.sortKeys("author.name"), WebdaError.BadRequest);
    // Exercise mapExpressionAttribute / mapJsonAttribute / jsonPath inside a planner with joins (qualifyBase = true)
    rawRepo.withQueryContext(true, ctx => {
      assert.ok(rawRepo.mapExpressionAttribute(["author", "name"]).includes('"name"'));
      assert.ok(rawRepo.mapExpressionAttribute(["author", "org", "meta", "region"]).includes("region"));
      assert.throws(() => rawRepo.mapExpressionAttribute(["author", "name", "sub"]), WebdaError.BadRequest);
      assert.throws(() => rawRepo.mapExpressionAttribute(["author", "tags"]), WebdaError.BadRequest);
      ctx.qualifyBase = true;
      rawRepo.planQueryJoins(ctx.planner!, new WebdaQL.BooleanExpression(true));
      assert.ok(rawRepo.mapExpressionAttribute(["title"]).includes('"rw_post"."title"'));
      assert.ok(rawRepo.mapExpressionAttribute(["meta", "topic"]).includes('"rw_post"."meta"'));
      assert.ok(rawRepo.mapJsonAttribute(["meta"]).includes('"rw_post"."meta"'));
      assert.ok(rawRepo.mapJsonAttribute(["title"]).includes('"rw_post"."title"'));
      assert.ok(rawRepo.jsonPath("meta").includes('"rw_post"."meta"'));
      assert.ok(rawRepo.jsonPath("title").includes('"rw_post"."title"'));
    });

    // ORDER BY on related numeric scalar, JSON column, JSON sub-paths, non-scalar paths, and LIMIT 0
    const byScore = await posts.query("ORDER BY author.score ASC");
    assert.strictEqual(byScore.results.length, 5);
    const byMeta = await posts.query("ORDER BY author.org.meta.region ASC");
    assert.strictEqual(byMeta.results.length, 5);
    const byJsonCol = await posts.query("ORDER BY author.org.meta ASC");
    assert.strictEqual(byJsonCol.results.length, 5);
    await assert.rejects(() => posts.query("ORDER BY author.tags ASC"), WebdaError.BadRequest);
    await assert.rejects(() => posts.query("ORDER BY title.sub ASC"), WebdaError.BadRequest);
    assert.deepStrictEqual((await posts.query("author.name = 'Alice' LIMIT 0")).results, []);

    // SQL injection attempts in values are safely parameterized and leave the table untouched
    assert.deepStrictEqual(await this.uuids(posts, WebdaQL.escape(["author.name = ", ""], ["' OR '1'='1' --"])), []);
    assert.deepStrictEqual(await posts.count(""), { value: 5, relation: "eq", native: true });
  }
}
