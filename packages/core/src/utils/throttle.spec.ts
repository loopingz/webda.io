import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UpdateConditionFailError } from "../stores/store.js";
import {
  AttemptLedger,
  attemptDelay,
  countAttempt,
  isConditionFailure,
  networkPrefix,
  uncountAttempt
} from "./throttle.js";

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
  conditionFailures() {
    for (const lost of [
      new UpdateConditionFailError("ident" as any, "_lastSentAt", undefined as any),
      new Error("Condition failed: _lastSentAt !== undefined"),
      new Error("Item write condition failed"),
      Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" })
    ]) {
      assert.strictEqual(isConditionFailure(lost), true, lost.message);
    }
    for (const failure of [
      Object.assign(new Error("Invalid ConditionExpression: An expression attribute value is not defined"), {
        name: "ValidationException"
      }),
      new Error("Invalid condition field"),
      new Error("Connection lost"),
      undefined
    ]) {
      assert.strictEqual(isConditionFailure(failure), false, failure?.message);
    }
  }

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
  async attemptGivenBack() {
    const params = { failedBeforeDelay: 2, lockout: HOUR, delay: 1000 };
    const attempt = (ref: any, before: any) => countAttempt(ref, "_attempts", "_lastAttemptAt", params, before);
    const giveBack = (ref: any, before: any) => uncountAttempt(ref, "_attempts", "_lastAttemptAt", params, before);
    const record: any = {};
    const ref = memoryRef(record);
    // Free attempts, taken in parallel
    await Promise.all([attempt(ref, {}), attempt(ref, {})]);
    await Promise.all([giveBack(ref, {}), giveBack(ref, undefined)]);
    assert.strictEqual(record._attempts, 0);
    // A success cleared the count meanwhile: no attempt is earned
    await attempt(ref, {});
    record._attempts = 0;
    await giveBack(ref, {});
    assert.strictEqual(record._attempts, 0);
    // After a delay: the count and the time of the last checked attempt come back
    const before = { _attempts: 4, _lastAttemptAt: Date.now() - HOUR };
    Object.assign(record, before);
    assert.strictEqual(await attempt(ref, before), false);
    await giveBack(ref, before);
    assert.deepStrictEqual(record, before);
    delete record._lastAttemptAt;
    assert.strictEqual(await attempt(ref, { _attempts: 4 }), false);
    await giveBack(ref, { _attempts: 4 });
    assert.deepStrictEqual(record, { _attempts: 4, _lastAttemptAt: 0 });
    // Another attempt was counted since: its delay stays
    record._attempts = 6;
    record._lastAttemptAt = 12;
    await giveBack(ref, before);
    assert.deepStrictEqual(record, { _attempts: 6, _lastAttemptAt: 12 });
    // A store failure is not a condition that no longer holds
    ref.patch = async () => {
      throw new Error("store unreachable");
    };
    await assert.rejects(() => giveBack(ref, before), /store unreachable/);
    await assert.rejects(() => uncountAttempt(ref, "_attempts", "_lastAttemptAt", {}, {}), /store unreachable/);
  }

  @test
  ledgerTakesBackExactlyWhatItCounted() {
    const ledger = new AttemptLedger();
    const params = { failedBeforeDelay: 3, lockout: 3000, delay: 1000 };
    for (let i = 0; i < 3; i++) {
      ledger.count("a", params, 0);
    }
    // One attempt is forgotten per second. Taking attempts back does not make it forget faster, nor wait longer
    for (let i = 0; i < 50; i++) {
      assert.strictEqual(ledger.isDelayed("a", params, 1001), false);
      assert.strictEqual(ledger.count("a", params, 1001), false);
      ledger.uncount("a");
    }
    assert.strictEqual(ledger.isDelayed("a", params, 999), true);
    // Two attempts in parallel, both taken back
    ledger.count("b", params, 0);
    ledger.count("b", params, 0);
    ledger.count("b", params, 0);
    ledger.uncount("b");
    ledger.uncount("b");
    ledger.uncount("b");
    ledger.count("c", params, 0);
    ledger.uncount("c");
    // Nothing is left of a key that only succeeded, and keys are not kept as they are
    assert.strictEqual(ledger.size, 1);
    ledger.count("x".repeat(100000), params, 0);
    assert.ok([...(ledger as any).entries.keys()].every(key => key.length === 43));
  }

  @test
  networks() {
    assert.strictEqual(networkPrefix("192.0.2.1"), "192.0.2.1");
    assert.strictEqual(networkPrefix(undefined), "");
    assert.strictEqual(networkPrefix("2001:db8:1:2:3:4:5:6"), "2001:db8:1::/48");
    assert.strictEqual(networkPrefix("2001:db8:1:2:3:4:5:6", 64), "2001:db8:1:2::/64");
    assert.strictEqual(networkPrefix("2001:db8::1"), "2001:db8:0::/48");
    assert.strictEqual(networkPrefix("::1", 64), "0:0:0:0::/64");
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
