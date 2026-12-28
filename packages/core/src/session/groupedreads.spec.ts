import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { readInGroups } from "./groupedreads.js";

/**
 * @param n - how many
 * @returns keys
 */
const keysOf = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`);

/** Let the answers that are ready reach who waits for them, without moving the clock */
const settle = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve();
};

@suite
class GroupedReadsTest {
  /** Size of each read, in order */
  reads: number[] = [];
  running = 0;
  most = 0;

  /**
   * Read keys from a store
   * @param keys - the keys
   * @param store - throws, waits, or answers a group
   * @returns the state of each key, updated when it is known
   */
  read(keys: string[], store: (group: string[]) => Promise<void>) {
    const answers = readInGroups(keys, async group => {
      this.reads.push(group.length);
      this.most = Math.max(this.most, ++this.running);
      try {
        await store([...group]);
        return group.map(key => key.toUpperCase());
      } finally {
        this.running--;
      }
    });
    const state = { good: 0, failed: [] as string[], done: Promise.resolve() as Promise<any> };
    state.done = Promise.all(
      [...answers].map(([key, answer]) =>
        answer.then(
          value => {
            assert.strictEqual(value, key.toUpperCase());
            state.good++;
          },
          () => state.failed.push(key)
        )
      )
    );
    return state;
  }

  /** @override */
  async beforeEach() {
    this.reads = [];
    this.running = this.most = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  }

  /** @override */
  async afterEach() {
    vi.useRealTimers();
  }

  @test
  async aBadKeyFailsAlone() {
    const state = this.read(keysOf(1000), async group => {
      if (group.includes("k437")) throw new Error("bad record");
    });
    await state.done;
    assert.deepStrictEqual(state.failed, ["k437"]);
    assert.strictEqual(state.good, 999);
    // The groups, then two halves each time
    assert.ok(this.reads.length <= 10 + 2 * 7, `${this.reads.length}`);
    assert.ok(this.most <= 4);
  }

  @test
  async severalBadKeysDoNotHoldTheOthersBack() {
    const isBad = (key: string) => Number(key.substring(1)) % 25 === 7;
    let left = keysOf(1000);
    // The order is random: bad keys in a row may end a round early, not the same one each time
    for (let round = 0; round < 10; round++) {
      const state = this.read(keysOf(1000), async group => {
        if (group.some(isBad)) throw new Error("bad record");
      });
      await state.done;
      assert.ok(
        keysOf(1000)
          .filter(isBad)
          .every(key => state.failed.includes(key))
      );
      left = left.filter(key => state.failed.includes(key));
    }
    assert.deepStrictEqual(left, keysOf(1000).filter(isBad));
  }

  @test
  async aStoreThatIsDownIsNotAskedAgainAndAgain() {
    for (const [keys, reads] of [
      [10000, 11],
      [100, 11],
      [1, 1]
    ]) {
      this.reads = [];
      const state = this.read(keysOf(keys), async () => {
        // Whatever a store throws
        throw undefined;
      });
      await state.done;
      assert.strictEqual(state.failed.length, keys);
      assert.ok(this.reads.length <= reads, `${this.reads.length} reads for ${keys} keys`);
    }
  }

  @test
  async aStoreThatHangsIsLeftAfterAWhile() {
    const state = this.read(keysOf(10000), () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(11000);
    await state.done;
    assert.strictEqual(state.failed.length, 10000);
    assert.ok(this.reads.length <= 11);
  }

  @test
  async aSlowGroupDoesNotDelayTheOthers() {
    const state = this.read(keysOf(1000), group =>
      group.includes("k250") ? new Promise(() => {}) : Promise.resolve()
    );
    // The clock did not move
    await settle();
    assert.strictEqual(state.good, 900);
    assert.deepStrictEqual(state.failed, []);
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    // Half of it, unless the slow half is read first
    await vi.advanceTimersByTimeAsync(1000);
    assert.ok(state.good >= 950);
    await vi.advanceTimersByTimeAsync(6000);
    await state.done;
    assert.strictEqual(state.good, 999);
    assert.deepStrictEqual(state.failed, ["k250"]);
  }
}
