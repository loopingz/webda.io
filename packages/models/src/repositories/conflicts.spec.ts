import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { DEFAULT_CONFLICT_RETRY, retryOnConflict } from "./conflicts.js";

/**
 * A write refused by a concurrent one
 */
class Conflict extends Error {}

@suite
class ConflictRetryTest {
  @test
  async sendsAgainUntilItIsWritten() {
    let attempts = 0;
    const result = await retryOnConflict(
      async () => {
        if (++attempts < 40) throw new Conflict();
        return "written";
      },
      error => error instanceof Conflict,
      { delay: 0.01, maxDelay: 0.1 }
    );
    assert.strictEqual(result, "written");
    assert.strictEqual(attempts, 40, "the number of attempts should not bound a write");
  }

  @test
  async stopsAfterItsTime() {
    let attempts = 0;
    const start = performance.now();
    await assert.rejects(
      retryOnConflict(
        async () => {
          attempts++;
          throw new Conflict("still changed");
        },
        error => error instanceof Conflict,
        { maxTime: 600, delay: 1, maxDelay: 4 }
      ),
      /still changed/
    );
    assert.ok(attempts > 5, `a write should be sent again for its whole time, not ${attempts} times`);
    assert.ok(performance.now() - start < 5000);
  }

  @test
  async raisesAnyOtherError() {
    let attempts = 0;
    await assert.rejects(
      retryOnConflict(
        async () => {
          attempts++;
          throw new Error("Unavailable");
        },
        error => error instanceof Conflict
      ),
      /Unavailable/
    );
    assert.strictEqual(attempts, 1);
    assert.deepStrictEqual(DEFAULT_CONFLICT_RETRY, { maxTime: 30000, delay: 5, maxDelay: 500 });
  }

  @test
  async refusesATimeThatNeverEnds() {
    let attempts = 0;
    const write = async () => {
      attempts++;
      throw new Conflict();
    };
    for (const options of [
      { maxTime: NaN },
      { maxTime: -1 },
      { maxTime: "30" as any },
      { delay: NaN },
      { delay: -5 },
      { maxDelay: NaN }
    ]) {
      await assert.rejects(
        retryOnConflict(write, error => error instanceof Conflict, options),
        RangeError,
        JSON.stringify(options)
      );
    }
    assert.strictEqual(attempts, 0);
    // An option left undefined keeps its default, and no time allows one attempt
    await assert.rejects(
      retryOnConflict(write, error => error instanceof Conflict, { maxTime: 0, delay: undefined, maxDelay: undefined }),
      Conflict
    );
    assert.strictEqual(attempts, 1);
  }

  @test
  async waitsLongerEachTime() {
    const waits: number[] = [];
    const random = Math.random;
    const timeout = globalThis.setTimeout;
    Math.random = () => 1;
    (globalThis as any).setTimeout = (callback: () => void, wait: number) => {
      waits.push(wait);
      return timeout(callback, 0);
    };
    try {
      let attempts = 0;
      await retryOnConflict(
        async () => {
          if (++attempts <= 5) throw new Conflict();
        },
        error => error instanceof Conflict,
        { delay: 10, maxDelay: 50 }
      );
    } finally {
      Math.random = random;
      globalThis.setTimeout = timeout;
    }
    assert.deepStrictEqual(waits, [10, 20, 40, 50, 50]);
  }
}
