import { suite, test } from "@webda/test";
import * as assert from "assert";
import { canSend, countAttempt } from "./throttle.js";

@suite
class ThrottleTest {
  @test
  sending() {
    const t = {};
    assert.ok(canSend(t, 1000, 5000));
    const sent = { _lastSentAt: 5000 };
    assert.ok(!canSend(sent, 1000, 5500));
    assert.ok(canSend(sent, 1000, 6001));
  }

  @test
  tolerant() {
    assert.ok(canSend(undefined as any, 1000));
    // The mails a logged user asks for are counted apart
    const verify = { _lastSentAt: 1, _lastVerifySentAt: 5000 };
    assert.ok(canSend(verify, 1000, 5500));
    assert.ok(!canSend(verify, 1000, 5500, "_lastVerifySentAt"));
  }

  @test
  async countAttemptReExported() {
    // Implemented and tested in @webda/core
    assert.strictEqual(typeof countAttempt, "function");
  }
}
