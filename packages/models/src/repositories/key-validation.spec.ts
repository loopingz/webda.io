import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Model } from "../model.model.js";
import { WEBDA_PRIMARY_KEY } from "../storable.js";
import {
  assertKeyLength,
  assertKeyValue,
  InvalidKeyError,
  keyText,
  MAX_KEY_LENGTH,
  UnknownStoredTypeError
} from "../errors.js";
import { ModelLink } from "../relations.js";
import { EventRepository } from "./event.js";
import { MemoryRepository } from "./memory.js";

/** Model keyed by a value its caller chooses */
class Named extends Model {
  [WEBDA_PRIMARY_KEY] = ["name"] as const;
  name: string;
  count?: number;
  items?: any[];
  constructor(data?: Partial<Named>) {
    super();
    Object.assign(this, data);
  }
}
Named.registerSerializer();

/** Composite key model */
class Pair extends Model {
  [WEBDA_PRIMARY_KEY] = ["a", "b"] as const;
  a: string;
  b: string | number;
  constructor(data?: Partial<Pair>) {
    super();
    Object.assign(this, data);
  }
}
Pair.registerSerializer();

/** Composite key model reading its former keys */
class LegacyPair extends Pair {
  /**
   * @param uid - raw key
   * @returns the parsed key
   */
  static parseLegacyUID(uid: string): { a: string; b: string } | undefined {
    return uid.startsWith("old") ? { a: "old", b: uid.substring(3) } : undefined;
  }
}
LegacyPair.registerSerializer();

/** Keys no repository accepts, with the reason */
const REFUSED: [any, RegExp][] = [
  ["", /empty/],
  ["a\nb", /control character/],
  ["a\tb", /control character/],
  ["a\0b", /control character/],
  ["a\u007fb", /control character/],
  ["a\u0085b", /control character/],
  ["a\u2028b", /control character/],
  ["a\ud800b", /malformed text/],
  ["a".repeat(MAX_KEY_LENGTH + 1), /longer than/],
  // 172 characters, 516 bytes
  ["€".repeat(172), /longer than/],
  [Number.NaN, /finite/],
  [Number.POSITIVE_INFINITY, /finite/]
];

@suite
class KeyValidationTest {
  storage: Map<string, string>;

  /**
   * A store repository: the event repository every store wraps its own in
   * @returns the repository
   */
  repository(): EventRepository<typeof Named> {
    this.storage = new Map<string, string>();
    return new EventRepository(Named, ["name"], new MemoryRepository(Named, ["name"], "_", this.storage));
  }

  @test
  keyValues() {
    for (const value of ["a", "user@example.com", "with space", "é€😀", "a/b", "../x", 12, 0, -1.5]) {
      assert.doesNotThrow(() => assertKeyValue(value), `${value}`);
    }
    for (const value of [true, false, 1n, new Date()]) {
      assert.doesNotThrow(() => assertKeyValue(value), `${value}`);
    }
    for (const value of [undefined, null, {}, [], ["a"], { toString: () => "a" }, Symbol("a")]) {
      assert.throws(() => assertKeyValue(value), /Invalid primary key: not a string/);
      assert.throws(() => keyText(value), /Invalid primary key: not a string/);
    }
    for (const [value, reason] of REFUSED.filter(([, r]) => !/longer/.test(r.source))) {
      assert.throws(() => assertKeyValue(value), reason, JSON.stringify(value));
    }
    assert.doesNotThrow(() => assertKeyLength("a".repeat(MAX_KEY_LENGTH)));
    assert.doesNotThrow(() => assertKeyLength("€".repeat(170)));
    assert.throws(() => assertKeyLength("€".repeat(171)), /longer than 512 bytes/);
  }

  @test
  errorAnswers400() {
    const err = new InvalidKeyError("empty");
    assert.strictEqual(err.getResponseCode(), 400);
    assert.strictEqual(err.getCode(), "INVALID_KEY");
    assert.strictEqual(err.name, "InvalidKeyError");
    assert.strictEqual(err.message, "Invalid primary key: empty");
    assert.ok(err instanceof Error);
  }

  @test
  async everyOperationRefusesTheKey() {
    const repo = this.repository();
    await repo.create(new Named({ name: "valid", count: 1, items: [{ id: 1 }] }));
    for (const [key, reason] of REFUSED) {
      const operations: [string, () => Promise<any>][] = [
        ["get", () => repo.get(key)],
        ["exists", () => repo.exists(key)],
        ["create", () => repo.create(new Named({ name: key }))],
        ["create from data", () => repo.create({ name: key } as any)],
        ["update", () => repo.update(new Named({ name: key }))],
        ["patch", () => repo.patch(key, { count: 2 })],
        ["delete", () => repo.delete(key)],
        ["upsert", () => repo.upsert(new Named({ name: key }))],
        ["setAttribute", () => repo.setAttribute(key, "count", 3)],
        ["removeAttribute", () => repo.removeAttribute(key, "count")],
        ["incrementAttribute", () => repo.incrementAttribute(key, "count")],
        ["incrementAttributes", () => repo.incrementAttributes(key, [{ property: "count", value: 2 }])],
        ["upsertItemToCollection", () => repo.upsertItemToCollection(key, "items", { id: 2 })],
        ["deleteItemFromCollection", () => repo.deleteItemFromCollection(key, "items", 0)]
      ];
      for (const [name, operation] of operations) {
        await assert.rejects(
          operation,
          (err: any) => err instanceof InvalidKeyError && reason.test(err.message) && err.getResponseCode() === 400,
          `${name} ${JSON.stringify(String(key).substring(0, 20))}`
        );
      }
    }
    // Nothing was written, and the valid object is untouched
    assert.deepStrictEqual([...this.storage.keys()], ["valid"]);
    assert.strictEqual((await repo.get("valid")).count, 1);
  }

  @test
  async refusedBeforeAnyEvent() {
    const repo = this.repository();
    const events: string[] = [];
    for (const event of ["Create", "Update", "Patch", "Delete", "PartialUpdate"]) {
      repo.on(event as any, () => {
        events.push(event);
      });
    }
    await assert.rejects(() => repo.create(new Named({ name: "a\nb" })), InvalidKeyError);
    await assert.rejects(() => repo.update(new Named({ name: "a\nb" })), InvalidKeyError);
    await assert.rejects(() => repo.patch("a\nb", {}), InvalidKeyError);
    await assert.rejects(() => repo.delete("a\nb"), InvalidKeyError);
    await assert.rejects(() => repo.removeAttribute("a\nb", "count"), InvalidKeyError);
    assert.deepStrictEqual(events, []);
  }

  @test
  async keysThatAreNotText() {
    const repo = this.repository();
    for (const key of [{ name: ["a", "b"] }, { name: { toString: () => "valid" } }, { name: null }]) {
      await assert.rejects(() => repo.get(key as any), /Invalid primary key: not a string/);
      await assert.rejects(() => repo.exists(key as any), /Invalid primary key: not a string/);
    }
    // A number is a key, stored as its text
    await repo.create({ name: 12 } as any);
    assert.strictEqual(await repo.exists(12 as any), true);
    assert.deepStrictEqual([...this.storage.keys()], ["12"]);
  }

  @test
  async linksInAKey() {
    // The accessor of a compiled ManyToOne holds a ModelLink
    const link = (model: any, key: any) => {
      const res = new ModelLink<any>(model);
      return key === undefined ? res : res.set(key);
    };
    const storage = new Map<string, string>();
    const repo = new EventRepository(Pair, ["a", "b"], new MemoryRepository(Pair, ["a", "b"], "_", storage));
    const pair = (a: any, b: any) => ({ a: link(Named, a), b: link(Named, b) }) as any;
    assert.strictEqual(repo.checkKey(pair(1, 2)), "1_2");
    assert.strictEqual(repo.checkKey({ a: link(Pair, new Pair({ a: "x", b: "y" })), b: "z" }), "x%5Fy_z");
    assert.strictEqual(repo.checkKey({ a: link(Named, new Date(0)), b: "z" }), `${new Date(0)}_z`);
    await repo.create({ a: "1", b: "2" } as any);
    assert.strictEqual(await repo.exists(pair(1, 2)), true);
    assert.strictEqual((await repo.get(pair(1, 2))).a, "1");
    await repo.patch(pair(1, 2), {});
    await repo.delete(pair(1, 2));
    assert.strictEqual(storage.size, 0);
    // The key of a link is checked as any other
    assert.throws(() => repo.checkKey(pair(undefined, 2)), /Invalid primary key: empty/);
    assert.throws(() => repo.checkKey(pair(["x"], 2)), /not a string/);
    assert.throws(() => repo.checkKey(pair({ x: ["y"] }, 2)), /not a string/);
    const hostile = new Pair({ a: "x\n", b: "y" });
    assert.throws(() => repo.checkKey({ a: link(Pair, hostile), b: "z" }), /control character/);
  }

  @test
  async existingRecordsStayReachable() {
    const repo = this.repository();
    const date = new Date(0);
    for (const name of [...REFUSED.map(([key]) => key), true, 10n, date]) {
      // Written before the keys were checked
      const key = String(name);
      this.storage.set(key, JSON.stringify({ name: key, count: 1, items: [{ id: 1 }] }));
      const id = name;
      assert.strictEqual(String(repo.getPrimaryKey(id, true)), key);
      assert.strictEqual(await repo.exists(id as any), true, key);
      assert.strictEqual((await repo.get(id as any)).count, 1);
      await repo.patch(id as any, { count: 2 });
      await repo.incrementAttribute(id as any, "count");
      await repo.upsertItemToCollection(id as any, "items", { id: 2 });
      await repo.deleteItemFromCollection(id as any, "items", 0);
      await repo.update(new Named({ name: name as any, count: 5 }));
      await repo.upsert(new Named({ name: name as any, count: 6 }));
      assert.strictEqual((await repo.get(id as any)).count, 6);
      await repo.removeAttribute(id as any, "count");
      await repo.delete(id as any);
      assert.strictEqual(this.storage.size, 0, key);
    }
    // A backend failing on such a key refuses it
    (repo as any).repository.exists = async () => {
      throw new Error("invalid byte sequence");
    };
    await assert.rejects(() => repo.get("a\0b"), InvalidKeyError);
  }

  @test
  async validKeysKeepWorking() {
    const repo = this.repository();
    for (const name of ["user@example.com", "with space", "é€😀", "a/b", "..", "a".repeat(MAX_KEY_LENGTH)]) {
      await repo.create(new Named({ name, count: 1 }));
      assert.strictEqual(await repo.exists(name), true);
      await repo.patch(name, { count: 2 });
      assert.strictEqual((await repo.get(name)).count, 2);
      assert.strictEqual(repo.checkKey(name), name);
      await repo.delete(name);
      assert.strictEqual(await repo.exists(name), false);
    }
  }

  @test
  async compositeKeys() {
    const storage = new Map<string, string>();
    const repo = new EventRepository(Pair, ["a", "b"], new MemoryRepository(Pair, ["a", "b"], "_", storage));
    await repo.create(new Pair({ a: "x", b: 2 }));
    assert.strictEqual(repo.checkKey({ a: "x", b: 2 }), "x_2");
    assert.strictEqual(await repo.exists({ a: "x", b: 2 } as any), true);
    for (const key of [
      { a: "x\ny", b: "z" },
      { a: "x", b: "" },
      { a: "x", b: ["y"] },
      { a: "x", b: { toString: () => "2" } }
    ]) {
      await assert.rejects(() => repo.get(key as any), InvalidKeyError);
      await assert.rejects(() => repo.create(new Pair(key as any)), InvalidKeyError);
    }
    // Each field fits, the stored key does not
    await assert.rejects(() => repo.get({ a: "a".repeat(300), b: "b".repeat(300) } as any), /longer than 512 bytes/);
    // The text form is checked before it is split
    await assert.rejects(() => repo.get("x\n_2" as any), /control character/);
    assert.deepStrictEqual([...storage.keys()], ["x_2"]);
  }

  @test
  async legacyKeys() {
    const storage = new Map<string, string>();
    const repo = new EventRepository(
      LegacyPair,
      ["a", "b"],
      new MemoryRepository(LegacyPair, ["a", "b"], "_", storage)
    );
    // Read through the model hook: the raw text is the stored key
    assert.strictEqual(repo.checkKey("oldkey"), "oldkey");
    assert.throws(() => repo.checkKey("old\nkey"), /control character/);
    const legacy = repo.parseUID("oldkey");
    assert.strictEqual(repo.checkKey(legacy), "oldkey");
    const hostile = repo.parseUID("old\nkey");
    assert.throws(() => repo.checkKey(hostile), /control character/);
  }

  /**
   * A framework record is written under its second key, which its own key check never refuses
   */
  @test
  async secondKeys() {
    (Named as any).StorageNamespace = "Named";
    try {
      const repo = new EventRepository<any>(Named, ["name"], new MemoryRepository(Named, ["name"], "_", this.storage));
      const second = (repo as any).secondRepository;
      const uid = (key: string) => second.getPrimaryKey(key).toString();
      const fits = "k".repeat(255 - "$Webda.Named$".length);
      assert.strictEqual(uid(fits), `$Webda.Named$${fits}`);
      const long = [`${fits}k`, "l".repeat(MAX_KEY_LENGTH)];
      assert.match(uid(long[0]), /^\$Webda\.Named#[0-9a-f]{64}$/);
      assert.notStrictEqual(uid(long[0]), uid(long[1]));
      for (const key of ["k", ...long]) {
        await second.create(new Named({ name: key }));
        assert.doesNotThrow(() => second.checkKey(key));
        assert.strictEqual(((await second.get(key)) as any).name, key);
      }
      for (const key of ["$Webda.Named$x", "$webda.x", uid(long[0])]) {
        await assert.rejects(() => repo.create(new Named({ name: key })), /Reserved primary key/);
      }
    } finally {
      (Named as any).StorageNamespace = undefined;
    }
  }

  /**
   * Under a key a creation refuses, a row of an unknown type is reported and a record is still changed
   */
  @test
  async refusedKeysInUse() {
    const inner: any = new MemoryRepository(Named, ["name"], "_", this.storage);
    const repo = new EventRepository<any>(Named, ["name"], inner);
    this.storage.set("a\nb", JSON.stringify({ name: "a\nb", text: "one" }));
    assert.strictEqual(await repo.compareAndSet("a\nb", ["text"], "one", "two"), true);
    await assert.rejects(() => repo.compareAndSet("c\nd", ["text"], "one", "two"), InvalidKeyError);
    inner.reachesRow = () => false;
    inner.unknownTypeError = () => new UnknownStoredTypeError("a", "Gone/Model");
    await assert.rejects(() => repo.get("a\nb"), /Gone\/Model/);
  }
}
