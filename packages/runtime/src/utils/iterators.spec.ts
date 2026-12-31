import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { EventEmitter } from "node:events";
import { WebdaError } from "@webda/core";
import { EventIterator, MergedIterator } from "./iterators.js";

/**
 * Let what was emitted reach the iterators
 * @returns once the pending callbacks ran
 */
const flush = () => new Promise(resolve => setImmediate(resolve));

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
    // What is emitted while the consumer handles the initial value is not lost
    emitter.emit("raw", { id: 1 });
    assert.deepStrictEqual((await plain.next()).value, { id: 1 });
    await plain.return(undefined);
    assert.strictEqual(emitter.listenerCount("raw"), 0);
  }

  @test
  async aConsumerThatDoesNotReadKeepsABoundedQueue() {
    const emitter = new EventEmitter();
    // The state of an object: only the latest matters
    const states = new EventIterator(emitter, "test", undefined, "initial", { latest: true });
    const latest = states.iterate();
    assert.strictEqual((await latest.next()).value, "initial");
    for (let i = 1; i <= 5000; i++) emitter.emit("test", i);
    await flush();
    assert.deepStrictEqual(states.queue, [5000]);
    assert.strictEqual((await latest.next()).value, 5000);
    await latest.return(undefined);

    // Events: each one matters, so the iteration fails instead of keeping them all, or dropping some silently
    for (const [maxQueue, limit] of [
      [undefined, 1000],
      [3, 3]
    ] as const) {
      const events = new EventIterator(emitter, "test", undefined, "initial", { maxQueue });
      const iterator = events.iterate();
      await iterator.next();
      for (let i = 1; i <= limit; i++) emitter.emit("test", i);
      await flush();
      assert.strictEqual(events.queue.length, limit);
      emitter.emit("test", "one too many");
      emitter.emit("test", "ignored");
      await flush();
      assert.deepStrictEqual(events.queue, []);
      await assert.rejects(
        () => iterator.next(),
        (err: any) => err instanceof WebdaError.TooManyRequests && /subscribe again/.test(err.message)
      );
      assert.strictEqual(emitter.listenerCount("test"), 0);
    }
  }

  @test
  async mergedFalsyValuesAreValues() {
    const source = async function* source() {
      for (const value of [0, "", false]) {
        yield value;
        await flush();
      }
    };
    const seen = new Set<unknown>();
    for await (const value of MergedIterator.iterate({ source: source() }, true)) {
      seen.add(value.source);
    }
    assert.deepStrictEqual([...seen], [0, "", false]);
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

  @test
  async leavingClosesEverySource() {
    const emitter = new EventEmitter();
    const max = emitter.getMaxListeners();
    const listeners = () => emitter.listenerCount("test");
    const events = () => new EventIterator(emitter, "test").iterate();
    // As the aggregate subscription does: a merged iterator is a source of another one
    const open = () => MergedIterator.iterate({ all: MergedIterator.iterate({ a: events(), b: events() }, true) });
    // Before the first value
    const unread = open();
    await unread.return(undefined);
    assert.deepStrictEqual(await unread.next(), { done: true, value: undefined });
    assert.strictEqual(listeners(), 0);

    // Between two values
    const idle = open();
    await idle.next();
    await flush();
    assert.strictEqual(listeners(), 2);
    await idle.return(undefined);
    await flush();
    assert.strictEqual(listeners(), 0);

    // While a value is awaited: nothing has to be sent for the listeners to go
    const waiting = open();
    await waiting.next();
    await waiting.next();
    const next = waiting.next();
    await flush();
    assert.strictEqual(listeners(), 2);
    assert.strictEqual((await waiting.return("left")).value, "left");
    assert.deepStrictEqual(await next, { done: true, value: undefined });
    await flush();
    assert.strictEqual(listeners(), 0);
    assert.strictEqual(emitter.getMaxListeners(), max);

    // One that never answers, or that cannot be closed, does not hold the others
    const never: any = { [Symbol.asyncIterator]: () => never, next: () => new Promise(() => {}), throw: () => {} };
    const failing = { ...never, return: () => Promise.reject(new Error("Cannot close")) };
    const stuck = MergedIterator.iterate({ never, failing, nothing: null, a: events() });
    await stuck.next();
    const last = stuck.next();
    await flush();
    await stuck.return(undefined);
    assert.strictEqual((await last).done, true);
    await flush();
    assert.strictEqual(listeners(), 0);
  }

  @test
  async leavingAtTheInitialValueRegistersNothing() {
    const emitter = new EventEmitter();
    const max = emitter.getMaxListeners();
    let give: (value: string) => void;
    const initial = new Promise(resolve => (give = resolve));
    const iterator = new EventIterator(emitter, "test", undefined, initial).iterate();
    const next = iterator.next();
    const left = iterator.return(undefined);
    give!("initial");
    assert.strictEqual((await next).value, "initial");
    await left;
    assert.strictEqual(emitter.listenerCount("test"), 0);
    assert.strictEqual(emitter.getMaxListeners(), max);

    // Stopped between two values: does not wait for an event
    const events = new EventIterator(emitter, "test", undefined, "initial");
    const stopped = events.iterate();
    await stopped.next();
    events.stop();
    assert.strictEqual((await stopped.next()).done, true);
    assert.strictEqual(emitter.listenerCount("test"), 0);
  }

  @test
  async aSourceThatThrowsClosesTheOthers() {
    const emitter = new EventEmitter();
    const failing = async function* failing() {
      yield 1;
      throw new Error("Source failed");
    };
    const transform = (value: any) => {
      if (value === "refused") throw new Error("Transform failed");
      return value;
    };
    const pause = () => new Promise(resolve => setImmediate(resolve));
    for (const [sources, message, values] of [
      [() => ({ failing: failing() }), "Source failed", 1],
      [() => ({ failing: Promise.reject(new Error("Promise failed")) }), "Promise failed", undefined],
      [() => ({ failing: new EventIterator(emitter, "other", undefined, "refused").iterate() }), "Transform failed"]
    ] as [() => any, string, any][]) {
      const seen: any[] = [];
      // The consumer is busy when the source throws: the error waits for it
      const read = async () => {
        const data = { ...sources(), events: new EventIterator(emitter, "test").iterate() };
        for await (const value of MergedIterator.iterate(data, false, transform)) {
          seen.push({ ...value });
          await pause();
        }
      };
      await assert.rejects(read, new Error(message));
      assert.strictEqual(seen.at(-1).failing, values, message);
      await pause();
      assert.strictEqual(emitter.listenerCount("test") + emitter.listenerCount("other"), 0, message);
    }
  }

  @test
  async anEventThatCannotBeReadEndsTheIteration() {
    const emitter = new EventEmitter();
    const iterator = new EventIterator(emitter, {
      test: (id: number) => {
        if (id > 1) throw new Error(`Cannot read ${id}`);
        return id;
      }
    }).iterate();
    const first = iterator.next();
    for (const id of [1, 2, 3]) emitter.emit("test", id);
    assert.strictEqual((await first).value, 1);
    await assert.rejects(() => iterator.next(), /Cannot read 2/);
    assert.strictEqual(emitter.listenerCount("test"), 0);
  }
}

export { IteratorsTest };
