import { suite, test } from "@webda/test";
import { WebdaError } from "@webda/core";
import { useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { vi } from "vitest";
import { networksOf, RunningCalls, type Caller } from "./calls.js";

@suite
class RunningCallsTest {
  calls = new RunningCalls({ session: 3, caller: 4, anonymous: 6, abandonDelay: 1000 });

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
    const calls = (this.calls = new RunningCalls({ session: 3, caller: 4, anonymous: 6, abandonDelay: 1000 }));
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

  /**
   * Run with a controlled clock
   * @param test - what to run, given the warnings that are logged
   */
  withClock(test: (warnings: string[]) => void): void {
    vi.useFakeTimers();
    const warnings: string[] = [];
    const listener = (msg: any) => {
      if (msg.type === "log" && msg.log.level === "WARN") warnings.push(msg.log.args.join(" "));
    };
    const output = useWorkerOutput();
    output.on("message", listener);
    try {
      test(warnings);
    } finally {
      output.off("message", listener);
      vi.useRealTimers();
    }
  }

  @test
  anOperationThatGoesOnCountsForItsCaller() {
    this.calls = new RunningCalls({ session: 3, caller: 2, anonymous: 3, abandonDelay: 1000 });
    this.withClock(warnings => {
      const session = {};
      const address = "10.0.0.1";
      const blocked = new AbortController();
      const end = this.start({ address }, blocked.signal, session);
      // It was over before the operation started
      const endLate = this.start({ address }, AbortSignal.abort(), session);
      const stopped = new AbortController();
      const endStopped = this.start({ address: "10.0.0.2" }, stopped.signal);
      blocked.abort();
      stopped.abort();
      vi.advanceTimersByTime(999);
      assert.strictEqual(this.calls.count("anonymous"), 3);
      // It stopped in time
      endStopped();
      assert.strictEqual(vi.getTimerCount(), 2);
      vi.advanceTimersByTime(1);
      assert.deepStrictEqual(warnings, Array(2).fill("MCP call of Test.Run was stopped, but its operation still runs"));
      assert.strictEqual(this.calls.count("anonymous"), 0);
      assert.strictEqual(this.calls.count(session), 0);
      // The others have all the places, its caller waits
      const others = ["10.0.0.3", "10.0.0.4", "10.0.0.5"].map(other => this.start({ address: other }));
      others.pop()!();
      assert.throws(() => this.start({ address }), WebdaError.TooManyRequests);
      end();
      assert.strictEqual(this.calls.count("anonymous"), 2, "nothing is given back twice");
      this.start({ address })();
      [endLate, ...others].forEach(over => over());
      assert.strictEqual(this.calls["taken"].size, 0);
    });
  }

  @test
  aSiteHasLessThanAllThePlaces() {
    this.calls = new RunningCalls({ session: 3, caller: 25, anonymous: 100, abandonDelay: 1000 });
    let running = 0;
    for (let network = 0; network < 8; network++) {
      for (let i = 0; i < 25; i++) {
        try {
          this.start({ address: `2001:db8:1:${network}::${i}` });
          running++;
        } catch (err) {
          assert.ok(err instanceof WebdaError.TooManyRequests);
        }
      }
    }
    assert.strictEqual(running, 50);
    this.start({ address: "2001:db8:2::1" });
  }

  @test
  theRefusedNetworksAreLogged() {
    this.calls = new RunningCalls({ session: 3, caller: 1, anonymous: 2, abandonDelay: 1000 });
    this.withClock(warnings => {
      const address = "10.0.0.1";
      this.start({ address });
      this.start({ userId: "alice" });
      const refuse = (caller: Caller) => assert.throws(() => this.start(caller), WebdaError.TooManyRequests);
      refuse({ userId: "alice" });
      assert.deepStrictEqual(warnings, []);
      for (let i = 0; i < 5; i++) refuse({ address });
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0], /already run 1 \(network:10\.0\.0\.1\)\. .* trustedProxies/);
      vi.advanceTimersByTime(59_999);
      refuse({ address });
      assert.strictEqual(warnings.length, 1);
      vi.advanceTimersByTime(1);
      refuse({ address });
      assert.strictEqual(warnings.length, 2);
      // The limit of all of them says nothing of a proxy
      vi.advanceTimersByTime(60_000);
      this.start({});
      refuse({ address: "10.0.0.2" });
      assert.strictEqual(warnings.length, 2);
    });
  }

  @test
  networks() {
    for (const [address, ...networks] of [
      ["10.0.0.1", "10.0.0.1"],
      ["::ffff:10.0.0.1", "10.0.0.1"],
      ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64", "2001:db8:1::/48"],
      ["2001:db8::1", "2001:db8:0:0::/64", "2001:db8:0::/48"],
      ["::1", "0:0:0:0::/64", "0:0:0::/48"],
      ["fe80::1%eth0", "fe80:0:0:0::/64", "fe80:0:0::/48"],
      ["64:ff9b::a00:1", "64:ff9b::a00:1"],
      ["unknown", "unknown"]
    ]) {
      assert.deepStrictEqual(networksOf(address), networks);
    }
  }
}
export { RunningCallsTest };
