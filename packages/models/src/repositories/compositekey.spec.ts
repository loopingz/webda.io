import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Model } from "../model.model.js";
import { ModelNotFoundError } from "../errors.js";
import { JunctionLink } from "../relations.js";
import { MemoryRepository } from "./memory.js";
import { registerRepository } from "./hooks.js";
import { checkFormerKeys, JoinedKeyRecord } from "./conformance.js";

/** Composite key model */
class Follow extends Model {
  follower: string;
  following: string;
  /**
   * @param data - initial values
   */
  constructor(data?: Partial<Follow>) {
    super();
    Object.assign(this, data);
  }
}
Follow.registerSerializer();
(Follow as any).Metadata = { Identifier: "Test/Follow", Subclasses: [] };

@suite
class CompositePrimaryKeyTest {
  @test
  async separatorInsideAValue() {
    const repo = new MemoryRepository(Follow, ["follower", "following"]);
    await repo.create(new Follow({ follower: "alice", following: "carol" }));
    await repo.create(new Follow({ follower: "bob", following: "a_b" }));
    // The other records stay readable
    assert.deepStrictEqual((await repo.query("")).results.map((r: any) => `${r.follower}>${r.following}`).sort(), [
      "alice>carol",
      "bob>a_b"
    ]);
    // The record is addressed by its fields and by its string form, and can be deleted
    assert.strictEqual(repo.getUID({ follower: "bob", following: "a_b" }), "bob_a%5Fb");
    assert.deepStrictEqual({ ...(repo.parseUID("bob_a%5Fb") as any) }, { follower: "bob", following: "a_b" });
    assert.ok(await repo.exists({ follower: "bob", following: "a_b" } as any));
    assert.strictEqual(((await repo.get("bob_a%5Fb" as any)) as any).following, "a_b");
    assert.throws(() => repo.parseUID("bob_a_b"), /Invalid UID/);
    await repo.delete({ follower: "bob", following: "a_b" } as any);
    assert.strictEqual((await repo.query("")).results.length, 1);
  }

  @test
  async differentKeysNeverCollide() {
    const repo = new MemoryRepository(Follow, ["follower", "following"]);
    await repo.create(new Follow({ follower: "team_red", following: "carol" }));
    await repo.create(new Follow({ follower: "team", following: "red_carol" }));
    assert.strictEqual((await repo.query("")).results.length, 2);
    assert.strictEqual(((await repo.get({ follower: "team", following: "red_carol" } as any)) as any).follower, "team");
  }

  @test
  async unreadableKeyDoesNotBreakQueries() {
    const storage = new Map<string, string>();
    const repo = new MemoryRepository(Follow, ["follower", "following"], "_", storage);
    await repo.create(new Follow({ follower: "alice", following: "carol" }));
    // A record written with the separator unescaped, as before the encoding
    storage.set("bob_a_b", storage.get("alice_carol")!.replace("alice", "bob").replace("carol", "a_b"));
    const { results } = await repo.query("");
    assert.deepStrictEqual(results.map((r: any) => `${r.follower}>${r.following}`).sort(), ["alice>carol", "bob>a_b"]);
    assert.strictEqual((await repo.query("follower = 'alice'")).results.length, 1);
  }

  /**
   * A store holding records written before the encoding: the fields joined as they are
   * @param keys - the keys of the records
   * @returns the store and a repository on it
   */
  prefilled(...keys: [string, string][]) {
    const storage = new Map<string, string>();
    for (const [follower, following] of keys) {
      storage.set(`${follower}_${following}`, JSON.stringify({ follower, following, count: 1, tags: ["a"] }));
    }
    const repo: any = new MemoryRepository(Follow, ["follower", "following"], "_", storage);
    registerRepository(Follow, repo);
    return { storage, repo };
  }

  @test
  async recordsOfTheFormerKeyStayWhereTheyAre() {
    for (const [follower, following] of [
      ["john_doe", "x"],
      ["50%", "x"],
      ["a%5Fb", "c_d"]
    ] as [string, string][]) {
      const { storage, repo } = this.prefilled([follower, following]);
      const key = { follower, following };
      const former = `${follower}_${following}`;
      const stored = () => JSON.parse(storage.get(former)!);
      const fields = () => stored().value ?? stored();
      assert.strictEqual((await repo.get(key)).count, 1);
      assert.strictEqual((await repo.get(repo.getUID(key))).count, 1);
      assert.strictEqual(await repo.exists(key), true);
      assert.strictEqual((await repo.ref(key).get()).count, 1);
      await repo.patch(key, { count: 2 });
      assert.strictEqual(fields().count, 2);
      await repo.update(new Follow({ ...key, count: 3, tags: ["a"] } as any));
      assert.strictEqual(fields().count, 3);
      await repo.incrementAttributes(key, ["count"]);
      await repo.setAttribute(key, "label", "l");
      await repo.removeAttribute(key, "label");
      await repo.upsertItemToCollection(key, "tags", "b");
      await repo.deleteItemFromCollection(key, "tags", 0);
      assert.deepStrictEqual([fields().count, fields().tags, fields().label], [4, ["b"], undefined]);
      // Read by a query, changed and saved
      const [found] = (await repo.query("")).results;
      found.count = 9;
      await found.save();
      assert.strictEqual(fields().count, 9);
      await repo.upsert(new Follow({ ...key, count: 10 } as any));
      assert.strictEqual(fields().count, 10);
      await assert.rejects(() => repo.create(new Follow(key)), /Already exists/);
      // Never a second record
      assert.deepStrictEqual([...storage.keys()], [former]);
      await assert.rejects(() => repo.delete(key, "count", 1), /Condition failed/);
      await repo.delete(key, "count", 10);
      assert.strictEqual(storage.size, 0);
      assert.strictEqual(await repo.exists(key), false);
      await assert.rejects(() => repo.get(key), /not found/i);
    }
  }

  @test
  async aFormerKeyIsNotTheOneOfAnotherRecord() {
    const { storage, repo } = this.prefilled(["john_doe", "x"]);
    const other = { follower: "john", following: "doe_x" };
    assert.strictEqual(await repo.exists(other), false);
    await assert.rejects(() => repo.get(other), /not found/i);
    await assert.rejects(() => repo.patch(other, { count: 5 }), /not found/i);
    await repo.delete(other);
    // Both exist once created, each under its own key
    await repo.create(new Follow({ ...other, count: 7 } as any));
    assert.strictEqual(storage.size, 2);
    assert.strictEqual((await repo.get(other)).count, 7);
    assert.strictEqual((await repo.get({ follower: "john_doe", following: "x" })).count, 1);
    // It is still found, and not written twice, once the first one is gone
    await repo.delete({ follower: "john_doe", following: "x" });
    assert.strictEqual((await repo.get(other)).count, 7);
    await assert.rejects(() => repo.create(new Follow(other)), /Already exists/);
    await repo.delete(other);
    assert.strictEqual(storage.size, 0);
  }

  @test
  async anInstanceOfThePreviousVersionSeesTheNewRecords() {
    const { storage, repo } = this.prefilled();
    await repo.create(new Follow({ follower: "john_doe", following: "x" }));
    assert.deepStrictEqual([...storage.keys()], ["john_doe_x"]);
  }

  @test
  async bothPlacesTakenByOtherRecords() {
    const { storage, repo } = this.prefilled(["a", "b_c"], ["a%5Fb", "c"]);
    const key = { follower: "a_b", following: "c" };
    assert.strictEqual(await repo.exists(key), false);
    for (const call of [
      () => repo.get(key),
      () => repo.patch(key, { count: 5 }),
      () => repo.delete(key),
      () => repo.update(new Follow(key))
    ]) {
      await assert.rejects(call, /not found/i);
    }
    await assert.rejects(() => repo.create(new Follow(key)), /Already exists/);
    assert.strictEqual(storage.size, 2);
    for (const raw of storage.values()) assert.strictEqual(JSON.parse(raw).count, 1);
  }

  @test
  async conformance() {
    const storage = new Map<string, string>();
    const options = {
      write: async (uid: string, record: JoinedKeyRecord) => storage.set(uid, JSON.stringify(record)),
      has: async (uid: string) => storage.has(uid)
    };
    await checkFormerKeys(new MemoryRepository(JoinedKeyRecord as any, ["first", "second"], "_", storage), options);
    // A store that looks up and writes in separate steps holds the key in its write
    class Stepped extends MemoryRepository<any> {
      uid(located: any): string {
        return this.getPrimaryKey(located).toString();
      }
      stored(located: any): any {
        const raw = storage.get(this.uid(located));
        if (!raw) throw new ModelNotFoundError(this.uid(located));
        return this.deserialize(raw);
      }
      async get(key: any) {
        return this.readAt(key, async located => this.stored(located));
      }
      async exists(key: any) {
        return this.existsAt(key, async located => storage.has(this.uid(located)));
      }
      async patch(key: any, data: any, field?: any, condition?: any) {
        await this.writeAt(key, async located => {
          if (!this.holdsLocated(located, () => this.stored(located))) throw new ModelNotFoundError(this.uid(located));
          await super.patch(located, data, field, condition);
        });
      }
      async delete(key: any, field?: any, condition?: any) {
        await this.writeAt(key, async located => {
          const stored = this.stored(located);
          for (const [name, value] of Object.entries(this.storedKeyFields(located))) {
            if (stored[name] !== value) throw new ModelNotFoundError(this.uid(located));
          }
          await super.delete(located, field, condition);
        });
      }
      async create(data: any) {
        return this.createAt(data, async located => {
          if (storage.has(this.uid(located))) throw new Error("Already exists");
          storage.set(this.uid(located), this.serialize(data));
          return data;
        });
      }
    }
    const stepped = new Stepped(JoinedKeyRecord as any, ["first", "second"], "_", storage);
    await checkFormerKeys(stepped, options);
    // A patch of the key itself writes the record under its new key
    const memory = new MemoryRepository(JoinedKeyRecord as any, ["first", "second"], "_", storage);
    await memory.create(new JoinedKeyRecord({ first: "a_b", second: "c" }) as any);
    await memory.patch({ first: "a_b", second: "c" } as any, { second: "d" } as any);
    assert.strictEqual(await memory.exists({ first: "a_b", second: "d" } as any), true);
    storage.clear();
    // A key with one form, and a record that does not exist
    const plain: any = { first: "a", second: "b" };
    assert.strictEqual(await stepped.exists(plain), false);
    await assert.rejects(() => stepped.delete(plain), /not found/i);
    await stepped.create(new JoinedKeyRecord(plain));
    assert.strictEqual(await stepped.exists(plain), true);
    await stepped.patch(plain, { count: 1 });
    await stepped.delete(plain);
    await assert.rejects(
      () =>
        (stepped as any).writeAt({ first: "a_b", second: "c" }, async (located: any) => {
          assert.deepStrictEqual((stepped as any).storedKeyFields(located), { first: "a_b", second: "c" });
          throw new Error("refused");
        }),
      /refused/
    );
    // The entry taken and no other one free: the first refusal is the answer
    const own: any = { first: "a_b", second: "c" };
    await stepped.create(new JoinedKeyRecord(own));
    await assert.rejects(
      () =>
        (stepped as any).writeAt(own, async () => {
          storage.set("a_b_c", JSON.stringify({ first: "a", second: "b_c" }));
          storage.set("a%5Fb_c", JSON.stringify({ first: "a%5Fb", second: "c" }));
          throw new Error("refused");
        }),
      /refused/
    );
    storage.clear();
    stepped.deserialize = () => {
      throw new Error("broken");
    };
    storage.set("a_b_c", "{}");
    await assert.rejects(() => stepped.exists({ first: "a_b", second: "c" }), /broken/);
    await assert.rejects(
      () =>
        new MemoryRepository(JoinedKeyRecord as any, ["first", "second"], "_", storage).exists({ first: "a" } as any),
      /Missing primary key/
    );
  }

  @test
  async formerKeysAreListed() {
    const { repo } = this.prefilled(["john_doe", "x"], ["plain", "x"], ["50%", "x"]);
    const found: any[] = [];
    for await (const { key, uid, former } of repo.formerUIDs()) found.push([{ ...key }, uid, former]);
    assert.deepStrictEqual(
      found.map(([key, uid, former]) => [key.follower, uid, former]),
      [
        ["john_doe", "john%5Fdoe_x", "john_doe_x"],
        ["50%", "50%25_x", "50%_x"]
      ]
    );
    // A former string that has one reading only is still a key, e.g. in a stored link
    assert.deepStrictEqual({ ...repo.parseUID("50%_x") }, { follower: "50%", following: "x" });
    assert.throws(() => repo.parseUID("john_doe_x"), /Invalid UID/);
    const single: any = new MemoryRepository(Follow, ["follower"]);
    await single.create(new Follow({ follower: "a_b" }));
    for await (const _ of single.formerUIDs()) assert.fail("a single key has one form");
  }

  @test
  separatorsOfTheEscapesAreRefused() {
    for (const separator of ["%", "0", "5", "-7"]) {
      assert.throws(() => new MemoryRepository(Follow, ["follower", "following"], separator), /separator/i);
    }
    assert.ok(new MemoryRepository(Follow, ["follower"], "0"));
  }

  @test
  junctionLinkUuid() {
    const link = new JunctionLink();
    link.linkA = { getPrimaryKey: () => "a_b" } as any;
    link.linkB = { getPrimaryKey: () => "c" } as any;
    assert.strictEqual(link.getUUID(), "a%5Fb_c");
  }
}
