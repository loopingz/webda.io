import { suite, test } from "@webda/test";
import * as assert from "assert";
import { setImmediate } from "node:timers/promises";
import { Model } from "../model.model.js";
import { ModelNotFoundError } from "../errors.js";
import { JunctionLink } from "../relations.js";
import { MemoryRepository } from "./memory.js";
import { registerRepository } from "./hooks.js";
import {
  checkConcurrentCreations,
  checkFormerKeys,
  checkSharedFormerKeys,
  JoinedKeyRecord,
  OtherJoinedKeyRecord,
  OwnJoinedKeyRecord
} from "./conformance.js";
import { EventRepository } from "./event.js";
import { ModelTypeResolver, setTypeResolver, useTypeResolver } from "../types-resolver.js";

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
      await assert.rejects(() => repo.delete(key, "count", 1), /UpdateCondition not met/);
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
  async formerKeyHeldByAnotherModel() {
    const fields = ["first", "second"];
    for (const events of [false, true]) {
      const storage = new Map<string, string>();
      await checkSharedFormerKeys(model => {
        const repo = new MemoryRepository<any>(model, fields, "_", storage);
        return events ? new EventRepository<any>(model, fields, repo) : repo;
      });
      assert.strictEqual(storage.size, 0);
    }
  }

  /**
   * A store that yields between the reads and before the writes, as a database does
   */
  @test
  async concurrentCreations() {
    const fields = ["first", "second"];
    const storage = new Map<string, string>();
    class Yielding extends MemoryRepository<any> {
      uid(located: any): string {
        return this.getPrimaryKey(located).toString();
      }
      async storedTypeAt(key: any) {
        await setImmediate();
        return super.storedTypeAt(key);
      }
      async get(key: any) {
        return this.readAt(key, async located => {
          await setImmediate();
          return super.get(located);
        });
      }
      async exists(key: any) {
        return this.existsAt(key, async located => super.exists(located));
      }
      async create(data: any) {
        return this.createAt(data, async located => {
          await setImmediate();
          if (storage.has(this.uid(located))) throw new Error(`Already exists: ${this.uid(located)}`);
          storage.set(this.uid(located), this.serialize(data));
          return data;
        });
      }
      async delete(key: any, field?: any, condition?: any) {
        await this.writeAt(key, async located => super.delete(located, field, condition));
      }
    }
    const build = (model: any) => new Yielding(model, fields, "_", storage);
    await checkSharedFormerKeys(build);
    await checkConcurrentCreations([1, 2, 3].map(() => build(OwnJoinedKeyRecord)));
    // The record inserted between the two reads of an entry is the one of the key
    const repo: any = build(OwnJoinedKeyRecord);
    const key = { first: "a_b", second: "c" };
    const { readEntry } = repo;
    const insertAfterRead = () => {
      repo.readEntry = async (at: any) => {
        repo.readEntry = readEntry;
        try {
          return await readEntry.call(repo, at);
        } finally {
          await build(OwnJoinedKeyRecord).create(new OwnJoinedKeyRecord({ ...key, count: 1 }));
        }
      };
    };
    insertAfterRead();
    assert.deepStrictEqual(await repo.rowOf(key), { type: "Test/OwnJoinedKeyRecord", own: true });
    await repo.delete(key);
    insertAfterRead();
    assert.strictEqual((await repo.get(key)).count, 1);
    await repo.delete(key);
    assert.strictEqual(storage.size, 0);
    // An entry which keeps changing is left to the write
    let type = 0;
    repo.readEntry = async () => {
      throw new ModelNotFoundError("a_b_c");
    };
    repo.storedTypeAt = async () => (type++ % 2 ? null : "Test/OwnJoinedKeyRecord");
    assert.strictEqual(await repo.exists(key), false);
    assert.strictEqual(type, 6);
    // Another creation keeps coming in the other entry: this one ends, and leaves nothing
    const busy: any = build(OwnJoinedKeyRecord);
    busy.entryAt = async () => ({ record: new OwnJoinedKeyRecord(key) });
    await assert.rejects(() => busy.create(new OwnJoinedKeyRecord(key)), /Already exists/);
    assert.strictEqual(storage.size, 0);
  }

  /**
   * Two creators of a framework record, one of which saw the first key taken by the record of another model
   */
  @test
  async concurrentSecondKeys() {
    const storage = new Map<string, string>();
    (OwnJoinedKeyRecord as any).StorageNamespace = "Check";
    try {
      const build = (model: any): any =>
        new EventRepository<any>(model, ["first"], new MemoryRepository<any>(model, ["first"], "_", storage));
      const [one, two, other] = [build(OwnJoinedKeyRecord), build(OwnJoinedKeyRecord), build(OtherJoinedKeyRecord)];
      const record = () => new OwnJoinedKeyRecord({ first: "k" });
      const inner = one.repository;
      const { create } = inner;
      // The first key is freed and taken before the second one is written
      await other.create(new OtherJoinedKeyRecord({ first: "k" }));
      inner.create = async (...args: any[]) => {
        inner.create = create;
        const [res] = await Promise.allSettled([create.apply(inner, args)]);
        await other.delete("k");
        const { rowAt } = one;
        one.rowAt = async (...at: any[]) => {
          one.rowAt = rowAt;
          const row = await rowAt.apply(one, at);
          return row ?? { record: false, type: "Test/OtherJoinedKeyRecord" };
        };
        assert.strictEqual(res.status, "rejected");
        throw (res as PromiseRejectedResult).reason;
      };
      const seconds = one.secondRepository;
      const secondCreate = seconds.create;
      seconds.create = async (...args: any[]) => {
        seconds.create = secondCreate;
        await two.create(record());
        return secondCreate.apply(seconds, args);
      };
      await assert.rejects(() => one.create(record()), /Already exists/);
      assert.deepStrictEqual([...storage.keys()], ["k"]);
      await one.delete("k");
      // The second key is written while the first one is about to be
      inner.create = async (...args: any[]) => {
        inner.create = create;
        await other.create(new OtherJoinedKeyRecord({ first: "k" }));
        await two.create(record());
        await other.delete("k");
        return create.apply(inner, args);
      };
      await assert.rejects(() => one.create(record()), /Already exists/);
      assert.strictEqual(storage.size, 1);
      await one.delete("k");
      assert.strictEqual(await one.exists("k"), false);
      // The first key keeps being taken by the record itself: the creation ends
      one.tryCreate = async () => undefined;
      await assert.rejects(() => one.create(record()), /Already exists/);
    } finally {
      delete (OwnJoinedKeyRecord as any).StorageNamespace;
    }
  }

  /**
   * The type of a record is written by the store only
   */
  @test
  async typeIsNotAnAttribute() {
    const storage = new Map<string, string>();
    const inner = new MemoryRepository<any>(OwnJoinedKeyRecord as any, ["first"], "_", storage);
    const repo: any = new EventRepository<any>(OwnJoinedKeyRecord as any, ["first"], inner);
    await repo.create(new OwnJoinedKeyRecord({ first: "k", count: 1 }));
    const before = storage.get("k");
    for (const call of [
      () => repo.compareAndSet("k", ["__type"], "Test/OwnJoinedKeyRecord", "Test/OtherJoinedKeyRecord"),
      () => repo.removeAttribute("k", "__type"),
      () => repo.incrementAttributes("k", ["__type"]),
      () => repo.incrementAttributes("k", [{ property: "__type", value: 1 }]),
      () => repo.incrementAttributes("k", { __type: 1 }),
      () => repo.upsertItemToCollection("k", "__type", "x"),
      () => repo.deleteItemFromCollection("k", "__type", 0)
    ]) {
      await assert.rejects(call, /'__type' is written by the store/);
    }
    assert.strictEqual(storage.get("k"), before);
  }

  /**
   * A row of a type the application does not know may be the record of the key, at either of its entries: it is
   * reported, never answered as missing nor written over
   */
  @test
  async unknownTypeAtAnEntry() {
    const previous = useTypeResolver();
    setTypeResolver(new ModelTypeResolver([OwnJoinedKeyRecord, OtherJoinedKeyRecord] as any[]));
    try {
      const key: any = { first: "a_b", second: "c" };
      for (const entry of ["a_b_c", "a%5Fb_c"]) {
        const storage = new Map([[entry, JSON.stringify({ ...key, __type: "Gone/Model" })]]);
        const inner = new MemoryRepository<any>(OwnJoinedKeyRecord as any, ["first", "second"], "_", storage);
        const repo = new EventRepository<any>(OwnJoinedKeyRecord as any, ["first", "second"], inner);
        assert.deepStrictEqual(await repo.rowOf(key), { type: "Gone/Model", own: true });
        for (const call of [
          () => repo.get(key),
          () => repo.exists(key),
          () => repo.patch(key, { count: 1 }),
          () => repo.delete(key),
          () => repo.create(new OwnJoinedKeyRecord(key)),
          () => repo.compareAndSet(key, ["label"], "a", "b")
        ]) {
          await assert.rejects(call, /Gone\/Model/);
        }
        assert.deepStrictEqual([...storage.keys()], [entry]);
      }
    } finally {
      setTypeResolver(previous);
    }
  }

  @test
  async rowOfAKey() {
    const { storage, repo } = this.prefilled();
    const key = { follower: "a_b", following: "c" };
    assert.strictEqual(await repo.rowOf(key), undefined);
    assert.strictEqual(await repo.rowOf({ follower: "a", following: "b" }), undefined);
    storage.set("a_b", JSON.stringify({ follower: "a", following: "b" }));
    assert.deepStrictEqual(await repo.rowOf({ follower: "a", following: "b" }), { type: null, own: true });
    storage.set("a_b_c", JSON.stringify({ follower: "a", following: "b_c" }));
    storage.set("a%5Fb_c", JSON.stringify({ follower: "a%5Fb", following: "c" }));
    assert.deepStrictEqual(await repo.rowOf(key), { type: null, own: false });
    storage.set("a_b_c", JSON.stringify(key));
    assert.deepStrictEqual(await repo.rowOf(key), { type: null, own: true });
    // A store which does not tell the types
    repo.storedTypeAt = async () => undefined;
    assert.deepStrictEqual(await repo.rowOf(key), { type: null, own: true });
    repo.readEntry = async () => {
      throw new Error("down");
    };
    await assert.rejects(() => repo.rowOf(key), /down/);
    assert.deepStrictEqual(
      ["a_b_c", "a%5Fb_c", "a_b"].map(uid => repo.isKeyOf(key, uid)),
      [true, true, false]
    );
    // One entry: the canonical one
    repo.formerKeys = false;
    assert.strictEqual(await repo.rowOf(key), undefined);
    assert.strictEqual(await repo.locate(key), key);
    assert.strictEqual(repo.isKeyOf(key, "a_b_c"), false);
    await assert.rejects(
      () =>
        repo.setAt(key, async () => {
          throw new Error("down");
        }),
      /down/
    );
  }

  @test
  async conditionalWriteWithoutFreeEntry() {
    const { repo } = this.prefilled(["a", "b_c"], ["a%5Fb", "c"]);
    const set = async () => assert.fail("nothing to write");
    assert.strictEqual(await repo.setAt({ follower: "a_b", following: "c" }, set), false);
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
