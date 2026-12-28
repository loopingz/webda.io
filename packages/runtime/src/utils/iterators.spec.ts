import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { EventEmitter } from "node:events";
import { EventIterator, MergedIterator } from "./iterators.js";

@suite
class IteratorsTest {
  @test
  async everyIteratorReceivesTheEvents() {
    const emitter = new EventEmitter();
    const max = emitter.getMaxListeners();
    const iterators = [1, 2, 3].map(() => new EventIterator(emitter, "test").iterate());
    const other = new EventIterator(emitter, "test2").iterate();
    const next = Promise.all(iterators.map(i => i.next()));
    const nextOther = other.next();
    assert.strictEqual(emitter.getMaxListeners(), max + 4);
    emitter.emit("test", "one");
    assert.deepStrictEqual(await next, Array(3).fill({ done: false, value: "one" }));
    emitter.emit("test2", "two");
    assert.deepStrictEqual(await nextOther, { done: false, value: "two" });

    // Events sent together are all kept, in order
    emitter.emit("test", "three");
    emitter.emit("test", "four");
    assert.strictEqual((await iterators[0].next()).value, "three");
    assert.strictEqual((await iterators[0].next()).value, "four");

    // Nothing is left on the emitter
    for (const iterator of [...iterators, other]) await iterator.return(undefined);
    assert.strictEqual(emitter.listenerCount("test") + emitter.listenerCount("test2"), 0);
    assert.strictEqual(emitter.getMaxListeners(), max);
  }

  @test
  async eventsAreTransformedAndPrefixed() {
    const emitter = new EventEmitter();
    const iterator = new EventIterator(
      emitter,
      { raw: true, mapped: async evt => (evt.skip ? undefined : `mapped ${evt.id}`) },
      "prefix",
      Promise.resolve("initial")
    ).iterate();
    assert.deepStrictEqual((await iterator.next()).value, { prefix: "initial" });
    let next = iterator.next();
    emitter.emit("raw", { id: 1 });
    assert.deepStrictEqual((await next).value, { prefix: { id: 1 } });
    // An event transformed to undefined is not sent
    next = iterator.next();
    emitter.emit("mapped", { id: 2, skip: true });
    emitter.emit("mapped", { id: 3 });
    assert.deepStrictEqual((await next).value, { prefix: "mapped 3" });
    await iterator.return(undefined);
    assert.strictEqual(emitter.listenerCount("raw"), 0);

    const plain = new EventIterator(emitter, "raw", undefined, { id: 0 }).iterate();
    assert.deepStrictEqual((await plain.next()).value, { id: 0 });
    // Not listening yet
    await plain.return(undefined);
    assert.strictEqual(emitter.listenerCount("raw"), 0);
  }

  @test
  async stopEndsTheIteration() {
    const emitter = new EventEmitter();
    const events = new EventIterator(emitter, "test");
    const iterator = events.iterate();
    const next = iterator.next();
    events.stop();
    assert.deepStrictEqual(await next, { done: true, value: undefined });
    assert.strictEqual(emitter.listenerCount("test"), 0);
  }

  @test
  async mergedSourcesUpdateOneObject() {
    const emitter = new EventEmitter();
    const events = new EventIterator(emitter, "test");
    const objects = new EventIterator(emitter, { test2: evt => `test${evt.evt}` });
    const iterator = MergedIterator.iterate(
      {
        event: events.iterate(),
        static: "static",
        object: objects.iterate(),
        promise: Promise.resolve("promise")
      },
      true
    );
    const actions = [
      () => {},
      () => emitter.emit("test2", { evt: 1 }),
      () => emitter.emit("test", { full: true }),
      () => emitter.emit("test2", { evt: 3 }),
      () => events.stop(),
      () => objects.stop()
    ];
    const seen: any[] = [];
    for await (const value of iterator) {
      seen.push(structuredClone(value));
      actions.shift()?.();
    }
    const base = { static: "static", promise: "promise" };
    assert.deepStrictEqual(seen.slice(1, 5), [
      base,
      { ...base, object: "test1" },
      { ...base, object: "test1", event: { full: true } },
      { ...base, object: "test3", event: { full: true } }
    ]);
    // A source that ends keeps its last value
    assert.deepStrictEqual(seen.at(-1), { ...base, object: "test3", event: { full: true } });
    assert.strictEqual(actions.length, 0);
    assert.strictEqual(emitter.listenerCount("test") + emitter.listenerCount("test2"), 0);
  }

  @test
  async theLastValueIsSent() {
    const seen: any[] = [];
    const iterator = MergedIterator.iterate({ late: new Promise(resolve => setImmediate(() => resolve("value"))) });
    for await (const value of iterator) seen.push({ ...value });
    assert.deepStrictEqual(seen, [{}, { late: "value" }]);
  }

  @test
  async sourcesEndingWhileTheConsumerRuns() {
    const source = async function* source() {
      yield 1;
      yield 2;
    };
    const seen: any[] = [];
    for await (const value of MergedIterator.iterate({ source: source() }, true)) {
      seen.push(value.source);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.strictEqual(seen.at(-1), 2);
  }

  @test
  async mergedValuesAreTransformed() {
    let ended: () => void;
    const end = new Promise<void>(resolve => (ended = resolve));
    const short = async function* short() {
      yield 1;
      yield 2;
      ended();
    };
    const long = async function* long() {
      await end;
      yield 3;
    };
    const seen: any[] = [];
    const transform = (n?: number) => (n === undefined ? "end" : n * 10);
    for await (const value of MergedIterator.iterate({ short: short(), long: long() }, false, transform)) {
      seen.push({ ...value });
    }
    assert.ok(seen.some(value => value.short === 20 && value.long === undefined));
    // Without `ignoreUndefined`, the end of a source is a value too
    assert.deepStrictEqual(seen.at(-1), { short: "end", long: "end" });
  }
}

export { IteratorsTest };
