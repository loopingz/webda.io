import { suite, test } from "@webda/test";
import { WebdaError } from "@webda/core";
import * as assert from "assert";
import { vi } from "vitest";
import { networkOf, RunningCalls, type Caller } from "./calls.js";

@suite
class RunningCallsTest {
  calls = new RunningCalls({ session: 3, caller: 4, anonymous: 6 }, 1000);

  /**
   * Start a call of a new session
   * @param caller - who makes it
   * @param signal - aborted when the call is
   * @param session - the session
   * @returns what ends it
   */
  start(caller: Caller, signal: AbortSignal = new AbortController().signal, session: object = {}): () => void {
    return this.calls.start(session, caller, "Test.Run", signal);
  }

  @test
  aCallerHasOnlyAShare() {
    const calls = (this.calls = new RunningCalls({ session: 3, caller: 4, anonymous: 6 }, 1000));
    const network = ["2001:db8::1", "2001:db8:0:0:1::2", "2001:db8::ffff", "2001:db8::3"];
    const ends = network.map(address => this.start({ address }));
    assert.throws(() => this.start({ address: "2001:DB8::9" }), WebdaError.TooManyRequests);
    // The others still have places, up to the limit for all
    ends.push(this.start({ address: "10.0.0.1" }), this.start({}));
    assert.throws(() => this.start({ address: "10.0.0.2" }), WebdaError.TooManyRequests);
    assert.strictEqual(calls.count("anonymous"), 6);
    // A user counts apart, whatever its sessions
    for (let i = 0; i < 4; i++) ends.push(this.start({ userId: "alice", address: "10.0.0.1" }));
    assert.throws(() => this.start({ userId: "alice" }), WebdaError.TooManyRequests);
    const session = {};
    for (let i = 0; i < 3; i++) ends.push(this.start({ userId: "bob" }, undefined, session));
    assert.throws(() => this.start({ userId: "bob" }, undefined, session), WebdaError.TooManyRequests);
    ends.forEach(end => end());
    assert.strictEqual(calls["taken"].size, 0);
  }

  @test
  async thePlaceWaitsForTheAnswer() {
    let deliver: () => void;
    const delivered = new Promise<void>(resolve => (deliver = resolve));
    this.start({ delivered })();
    await Promise.resolve();
    assert.strictEqual(this.calls.count("anonymous"), 1);
    deliver!();
    await delivered;
    assert.strictEqual(this.calls.count("anonymous"), 0);
  }

  @test
  anOperationThatGoesOnLosesItsPlace() {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const blocked = new AbortController();
      const end = this.start({}, blocked.signal);
      const stopped = new AbortController();
      const endStopped = this.start({}, stopped.signal);
      blocked.abort();
      stopped.abort();
      vi.advanceTimersByTime(999);
      assert.strictEqual(this.calls.count("anonymous"), 2);
      // It stopped in time
      endStopped();
      assert.strictEqual(this.calls.count("anonymous"), 1);
      assert.strictEqual(vi.getTimerCount(), 1);
      vi.advanceTimersByTime(1);
      assert.strictEqual(this.calls.count("anonymous"), 0);
      // Its end gives nothing back twice
      const other = this.start({});
      end();
      assert.strictEqual(this.calls.count("anonymous"), 1);
      other();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  }

  @test
  networks() {
    for (const [address, network] of [
      ["10.0.0.1", "10.0.0.1"],
      ["::ffff:10.0.0.1", "10.0.0.1"],
      ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
      ["2001:db8::1", "2001:db8:0:0::/64"],
      ["::1", "0:0:0:0::/64"],
      ["fe80::1%eth0", "fe80:0:0:0::/64"],
      ["64:ff9b::a00:1", "64:ff9b::a00:1"],
      ["unknown", "unknown"]
    ]) {
      assert.strictEqual(networkOf(address), network);
    }
  }
}
export { RunningCallsTest };
