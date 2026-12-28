import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  canSend,
  countAttempt,
  isLocked,
  markSent,
  NetworkShares,
  PhantomAttempts,
  recordFailure,
  resetFailures,
  type LoginAttempts
} from "./throttle.js";

@suite
class ThrottleTest {
  @test
  lockout() {
    let t: LoginAttempts = { _loginAttempts: 0 };
    const now = 1_000_000;
    for (let i = 0; i < 2; i++) t = recordFailure(t, now);
    assert.ok(!isLocked(t, 3, 900000, now));
    t = recordFailure(t, now);
    assert.ok(isLocked(t, 3, 900000, now + 1));
    assert.ok(!isLocked(t, 3, 900000, now + 900001));
    assert.deepStrictEqual(resetFailures(), { _loginAttempts: 0, _lastLoginAttemptAt: undefined });
  }

  @test
  sending() {
    const t = {};
    assert.ok(canSend(t, 1000, 5000));
    const sent = markSent(t, 5000);
    assert.ok(!canSend(sent, 1000, 5500));
    assert.ok(canSend(sent, 1000, 6001));
  }

  @test
  tolerant() {
    assert.ok(!isLocked(undefined as any, 3, 1000));
    // Never failed, or failures counted without the time of the last one: not locked
    assert.ok(!isLocked({} as any, 3, 1000));
    assert.ok(!isLocked({ _loginAttempts: 3 }, 3, 1000));
    assert.ok(canSend(undefined as any, 1000));
    assert.strictEqual(recordFailure(undefined as any, 1)._loginAttempts, 1);
    assert.deepStrictEqual(markSent(undefined as any, 2), { lastSentAt: 2 });
    // The mails a logged user asks for are counted apart
    const verify = markSent({ lastSentAt: 1 }, 5000, "lastVerifySentAt");
    assert.deepStrictEqual(verify, { lastSentAt: 1, lastVerifySentAt: 5000 });
    assert.ok(canSend(verify, 1000, 5500));
    assert.ok(!canSend(verify, 1000, 5500, "lastVerifySentAt"));
  }

  @test
  async countAttemptReExported() {
    // Implemented and tested in @webda/core
    assert.strictEqual(typeof countAttempt, "function");
  }

  @test
  async phantomRecords() {
    const phantoms = new PhantomAttempts(2);
    const a = phantoms.ref("a@x.com");
    assert.deepStrictEqual(await a.get(), {});
    assert.deepStrictEqual(await a.incrementAttribute("_loginAttempts"), { _loginAttempts: 1 });
    assert.deepStrictEqual(await a.incrementAttribute("_loginAttempts", -1), { _loginAttempts: 0 });
    await a.setAttribute("_lastLoginAttemptAt", 5);
    await a.patch({ _loginAttempts: 4, _lastLoginAttemptAt: 6 }, "_loginAttempts", 0);
    await assert.rejects(() => a.patch({ _loginAttempts: 9 }, "_loginAttempts", 0), /Condition failed/);
    await assert.rejects(() => phantoms.ref("b@x.com").patch({ _loginAttempts: 9 }, "_loginAttempts", 1), /Condition/);
    assert.deepStrictEqual(await a.get(), { _loginAttempts: 4, _lastLoginAttemptAt: 6 });
    // The emails themselves are not kept, whatever their length
    await phantoms.ref("x".repeat(100000)).get();
    assert.ok([...(phantoms as any).records.keys()].every(key => key.length === 43));
    // Bounded: the oldest records are dropped, and counted from scratch like one never seen
    await phantoms.ref("c@x.com").get();
    assert.deepStrictEqual(await a.get(), {});
    // The same rule as a stored ident applies
    const params = { failedBeforeDelay: 1, lockout: 900000 };
    assert.strictEqual(await countAttempt(a, "_loginAttempts", "_lastLoginAttemptAt", params), false);
    assert.strictEqual(await countAttempt(a, "_loginAttempts", "_lastLoginAttemptAt", params), true);
  }

  @test
  networkShares() {
    const shares = new NetworkShares(2);
    shares.add("a", 1);
    shares.add("a", 1);
    shares.add("b", 1);
    assert.strictEqual(shares.get("a"), 2);
    // The least recently used is dropped
    shares.add("c", 1);
    assert.strictEqual(shares.get("b"), 0);
    assert.strictEqual(shares.get("a"), 2);
    shares.add("a", -1);
    assert.strictEqual(shares.get("a"), 1);
    shares.add("a", -Infinity);
    shares.add("never", -1);
    assert.strictEqual(shares.get("a"), 0);
    assert.strictEqual((shares as any).entries.size, 1);
  }
}
