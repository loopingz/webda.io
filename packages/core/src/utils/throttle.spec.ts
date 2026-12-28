import { suite, test } from "@webda/test";
import * as assert from "assert";
import { AttemptLedger, attemptDelay, countAttempt } from "./throttle.js";

/**
 * In-memory record behind the reference interface countAttempt uses, each call resolving on a later tick as a store
 * would
 * @param record - the stored attributes
 * @param incrementReturns - whether the increment answers the new value
 * @returns the reference
 */
function memoryRef(record: any, incrementReturns: boolean = true): any {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return {
    get: async () => {
      await tick();
      return { ...record };
    },
    incrementAttribute: async (attr: string, value: number = 1) => {
      await tick();
      record[attr] = (record[attr] ?? 0) + value;
      return incrementReturns ? { [attr]: record[attr] } : undefined;
    },
    setAttribute: async (attr: string, value: any) => {
      await tick();
      record[attr] = value;
    },
    patch: async (data: any, field: string, expected: any) => {
      await tick();
      if (record[field] !== expected) {
        throw new Error(`Condition failed: ${field} !== ${expected}`);
      }
      Object.assign(record, data);
    }
  };
}

const HOUR = 3600000;

@suite
class ThrottleTest {
  @test
  delays() {
    const params = { failedBeforeDelay: 3, lockout: 900000 };
    assert.deepStrictEqual(
      [0, 2, 3, 4, 5, 13, 500].map(count => attemptDelay(count, params)),
      [0, 0, 1000, 2000, 4000, 900000, 900000]
    );
    // A fixed delay, and the defaults
    assert.strictEqual(attemptDelay(3, { ...params, delay: 900000 }), 900000);
    assert.strictEqual(attemptDelay(4), 0);
    assert.strictEqual(attemptDelay(5), 1000);
    assert.strictEqual(attemptDelay(40), 900000);
  }

  @test
  async freeAttemptsThenDelay() {
    const record: any = {};
    const ref = memoryRef(record);
    const params = { failedBeforeDelay: 2, lockout: HOUR, delay: HOUR };
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params), false);
    assert.strictEqual(record._attempts, 1);
    assert.ok(record._lastAttemptAt);
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params, { ...record }), false);
    // Refused, and not counted: it does not lengthen the delay
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params), true);
    assert.strictEqual(record._attempts, 2);
    // Once the delay has passed one attempt is taken, and the next waits again
    record._lastAttemptAt = Date.now() - HOUR - 1;
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params), false);
    assert.strictEqual(record._attempts, 3);
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params), true);
  }

  @test
  async parallelFreeAttempts() {
    const record: any = {};
    const ref = memoryRef(record);
    const params = { failedBeforeDelay: 3, lockout: HOUR };
    const refused = await Promise.all(
      Array.from({ length: 20 }, () => countAttempt(ref, "_attempts", "_lastAttemptAt", params))
    );
    assert.strictEqual(refused.filter(r => !r).length, 3);
    // The refused ones gave their rank back
    assert.strictEqual(record._attempts, 3);
  }

  @test
  async parallelAttemptsAfterTheDelay() {
    const record: any = { _attempts: 3, _lastAttemptAt: Date.now() - HOUR - 1 };
    const ref = memoryRef(record);
    const params = { failedBeforeDelay: 3, lockout: HOUR };
    const refused = await Promise.all(
      Array.from({ length: 20 }, () => countAttempt(ref, "_attempts", "_lastAttemptAt", params))
    );
    assert.strictEqual(refused.filter(r => !r).length, 1);
    assert.strictEqual(record._attempts, 4);
  }

  @test
  async countWithoutTimestamp() {
    // Data counted before the timestamp existed: the delay has passed
    const record: any = { _attempts: 5 };
    const ref = memoryRef(record);
    assert.strictEqual(
      await countAttempt(ref, "_attempts", "_lastAttemptAt", { failedBeforeDelay: 2, lockout: HOUR }),
      false
    );
    assert.strictEqual(record._attempts, 6);
    assert.ok(record._lastAttemptAt);
  }

  @test
  async incrementWithoutAnswer() {
    const record: any = {};
    const ref = memoryRef(record, false);
    const params = { failedBeforeDelay: 1, lockout: HOUR };
    // The record never counted and missing: the defaults apply
    assert.strictEqual(
      await countAttempt({ ...ref, get: async () => undefined }, "_attempts", "_lastAttemptAt"),
      false
    );
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", undefined, {}), false);
    assert.strictEqual(record._attempts, 2);
    record._attempts = 0;
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params), false);
    // Ranked past the threshold by an attempt counted meanwhile: refused, and the rank given back
    assert.strictEqual(await countAttempt(ref, "_attempts", "_lastAttemptAt", params, {}), true);
    assert.strictEqual(record._attempts, 1);
  }

  @test
  async storeFailureIsNotARefusal() {
    const record: any = { _attempts: 3 };
    const ref = memoryRef(record);
    ref.patch = async () => {
      throw new Error("store unreachable");
    };
    await assert.rejects(
      () => countAttempt(ref, "_attempts", "_lastAttemptAt", { failedBeforeDelay: 3 }),
      /store unreachable/
    );
  }

  @test
  ledger() {
    const ledger = new AttemptLedger(2);
    const params = { failedBeforeDelay: 2, lockout: HOUR };
    const now = 1000000;
    assert.strictEqual(ledger.count("a", params, now), false);
    assert.strictEqual(ledger.count("a", params, now), false);
    // Delayed: 1 s after the second failure, 2 s after the third
    assert.strictEqual(ledger.count("a", params, now + 999), true);
    assert.strictEqual(ledger.count("a", params, now + 1001), false);
    assert.strictEqual(ledger.count("a", params, now + 2500), true);
    assert.strictEqual(ledger.count("a", params, now + 3100), false);
    // A success takes its attempt back, another key is not concerned
    ledger.uncount("a");
    ledger.uncount("unknown");
    assert.strictEqual(ledger.count("b", params, now), false);
    assert.strictEqual(ledger.size, 2);
    // The least recently counted key is dropped past the capacity
    assert.strictEqual(ledger.count("c", params, now + 3200), false);
    assert.strictEqual(ledger.size, 2);
    assert.strictEqual(ledger.count("a", params, now + 3200), false);
    ledger.clear("a");
    assert.strictEqual(ledger.size, 1);
  }

  @test
  ledgerForgets() {
    const ledger = new AttemptLedger();
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      assert.strictEqual(ledger.count("a"), false);
    }
    assert.strictEqual(ledger.count("a"), true);
    // Default pace: 5 attempts forgotten per 15 min
    assert.strictEqual(ledger.count("a", undefined, now + 900000), false);
    assert.strictEqual(ledger.count("a", undefined, now + 900001), false);
    // Over the threshold, the delay never exceeds the lockout
    const params = { failedBeforeDelay: 1, lockout: 10000, delay: 10000 };
    assert.strictEqual(ledger.count("b", params, now), false);
    assert.strictEqual(ledger.count("b", params, now + 9000), true);
    assert.strictEqual(ledger.count("b", params, now + 10001), false);
  }
}
