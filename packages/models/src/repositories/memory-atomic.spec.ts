import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "../model.model.js";
import { AbstractRepository } from "./abstract.js";
import { checkCompareAndSet } from "./conformance.js";
import { EventRepository } from "./event.js";
import { MemoryRepository } from "./memory";

/** Model with a nested counter */
class Counter extends UuidModel {
  count: number = 0;
  nested: { n?: number; at?: number } = {};
}
Counter.registerSerializer();
(Counter as any).Metadata = { Identifier: "Test/Counter", Subclasses: [] };

/**
 * Mimics the store repositories (Dynamo, Mongo, Postgres, Firestore): extends MemoryRepository with an
 * empty map and keeps the data in its own backend
 */
class BackendRepository extends MemoryRepository<typeof Counter> {
  backend: Record<string, any> = {};

  /** @override */
  async create(data: any): Promise<any> {
    this.backend[this.getPrimaryKey(data).toString()] = { ...data };
    return data;
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    const item = this.backend[this.getPrimaryKey(primaryKey).toString()];
    if (!item) throw new Error("Backend not found");
    return Object.assign(new Counter(), item);
  }

  /** @override */
  async patch(primaryKey: any, data: any): Promise<void> {
    Object.assign(this.backend[this.getPrimaryKey(primaryKey).toString()], data);
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any): Promise<void> {
    const item = this.backend[this.getPrimaryKey(primaryKey).toString()];
    for (const entry of info) {
      const prop = typeof entry === "string" ? entry : entry.property;
      item[prop] = (item[prop] ?? 0) + (typeof entry === "string" ? 1 : (entry.value ?? 1));
    }
  }
}

@suite
class MemoryAtomicTest {
  @test
  async parallelIncrementsAreAllCounted() {
    const repo = new MemoryRepository(Counter, ["uuid"], ":", new Map());
    await repo.create(new Counter({ uuid: "c" } as any));
    const results: any[] = await Promise.all(
      Array.from({ length: 10 }, () => repo.incrementAttributes("c", [{ property: "nested.n" as any }, "count" as any]))
    );
    const item: any = await repo.get("c");
    assert.strictEqual(item.nested.n, 10);
    assert.strictEqual(item.count, 10);
    // Each call gets its own post-increment value
    assert.deepStrictEqual(
      results.map(r => r["nested.n"]).sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    );
  }

  @test
  async removeAttributeHonorsItsCondition() {
    const repo = new MemoryRepository(Counter, ["uuid"], ":", new Map());
    await repo.create(new Counter({ uuid: "c" } as any));
    await repo.patch("c", { count: 2, nested: { n: 1 } } as any);
    await assert.rejects(
      () => repo.removeAttribute("c", "nested" as any, "count" as any, 1 as any),
      /UpdateCondition not met/
    );
    assert.deepStrictEqual(((await repo.get("c")) as any).nested, { n: 1 });
    await repo.removeAttribute("c", "nested" as any, "count" as any, 2 as any);
    assert.notDeepStrictEqual(((await repo.get("c")) as any).nested, { n: 1 });
  }

  @test
  async storeSubclassAtomicOpsUseTheBackend() {
    const repo = new BackendRepository(Counter, ["uuid"], ":", new Map());
    await repo.create(new Counter({ uuid: "c" } as any));
    const ref = repo.ref("c" as any);
    // Store repositories extend MemoryRepository with an empty map: atomic ops must reach their backend
    await ref.setAttribute("count" as any, 5 as any);
    assert.strictEqual(repo.backend.c.count, 5);
    await ref.incrementAttribute("count" as any);
    assert.strictEqual(repo.backend.c.count, 6);
    assert.strictEqual(((await ref.get()) as any).count, 6);
  }

  @test
  async prototypeKeysAreRejected() {
    const repo = new MemoryRepository(Counter, ["uuid"], ":", new Map());
    await repo.create(new Counter({ uuid: "c" } as any));
    const ref = repo.ref("c" as any);
    for (const path of ["__proto__.polluted", "constructor.prototype.x", "nested.__proto__.polluted"]) {
      await assert.rejects(() => ref.incrementAttribute(path as any), /Invalid path segment/);
    }
    assert.strictEqual(({} as any).polluted, undefined);
    assert.strictEqual(({} as any).x, undefined);
  }

  @test
  async conditionalDeleteChecksTheCondition() {
    const repo = new MemoryRepository(Counter, ["uuid"], ":", new Map());
    await repo.create(new Counter({ uuid: "c" } as any));
    await assert.rejects(() => repo.delete("c", "count" as any, 1), /UpdateCondition not met/);
    assert.ok(await repo.exists("c"));
    await repo.delete("c", "count" as any, 0);
    assert.ok(!(await repo.exists("c")));
    // Without a condition a missing object is not an error
    await repo.delete("c");
  }

  @test
  async writesOnAMissingObjectFail() {
    const repo = new MemoryRepository(Counter, ["uuid"]);
    await assert.rejects(() => repo.patch("missing", { count: 1 }), /Item not found missing/);
    await assert.rejects(() => repo.update({ uuid: "missing", count: 1 } as any), /Item not found missing/);
    await assert.rejects(() => repo.incrementAttributes("missing", ["count"]), /Item not found missing/);
    assert.ok(!(await repo.exists("missing")));
  }

  @test
  async createWithoutSaving() {
    const repo = new MemoryRepository(Counter, ["uuid"]);
    const item = await repo.create({ uuid: "draft", count: 2 } as any, false);
    assert.ok(item instanceof Counter);
    assert.strictEqual(item.count, 2);
    assert.ok(!(await repo.exists("draft")), "the instance is built but not stored");
  }

  @test
  async compareAndSet() {
    const storage = new Map<string, string>();
    const repo = new MemoryRepository(Counter, ["uuid"], ":", storage);
    await checkCompareAndSet(repo as any, { uuid: "c" });
    // A plain row, as Webda 3 wrote it
    storage.set("v3", JSON.stringify({ uuid: "v3", nested: { text: "one" } }));
    assert.strictEqual(await repo.compareAndSet("v3", ["nested", "text"], "one", "two"), true);
    assert.deepStrictEqual(JSON.parse(storage.get("v3")!), { uuid: "v3", nested: { text: "two" } });
    // Never through a prototype
    assert.strictEqual(await repo.compareAndSet("v3", ["__proto__", "text"], "one", "two"), false);
    // Through the events, without any
    const events = new EventRepository(Counter, ["uuid"], repo as any, ":");
    let emitted = 0;
    for (const event of ["Patch", "Patched", "Update", "Updated"]) events.on(event as any, () => void emitted++);
    assert.strictEqual(await events.compareAndSet("v3" as any, ["nested", "text"], "two", "three"), true);
    assert.strictEqual(emitted, 0);
    // A backend that keeps its data elsewhere has to implement it, a repository may not have it at all
    const backend = new BackendRepository(Counter, ["uuid"], ":", new Map());
    await backend.create(new Counter({ uuid: "c" } as any));
    assert.strictEqual(await backend.compareAndSet("c", ["nested"], "one", "two"), undefined);
    assert.strictEqual(
      await AbstractRepository.prototype.compareAndSet.call(backend, "c", ["nested"], "one", "two"),
      undefined
    );
    const without = new EventRepository(Counter, ["uuid"], { compareAndSet: undefined } as any, ":");
    assert.strictEqual(await without.compareAndSet("c" as any, ["nested"], "one", "two"), undefined);
  }

  @test
  async removeAttributeIsConditionalAndAtomic() {
    const repo = new MemoryRepository(Counter, ["uuid"], ":", new Map());
    await repo.create(new Counter({ uuid: "c" } as any));
    await repo.patch("c", { count: 1 } as any);
    await assert.rejects(() => repo.removeAttribute("c" as any, "nested", "count", 2), /UpdateCondition not met/);
    assert.deepStrictEqual(((await repo.get("c")) as any).nested, {});
    // A write started at the same time is kept
    await repo.patch("c", { extra: "x" } as any);
    await Promise.all([
      repo.removeAttribute("c" as any, "extra" as any, "count", 1),
      repo.patch("c", { added: "kept" } as any)
    ]);
    const item: any = await repo.get("c");
    assert.strictEqual(item.extra, undefined);
    assert.strictEqual(item.added, "kept");
  }
}
