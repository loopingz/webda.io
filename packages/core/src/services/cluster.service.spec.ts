import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { WebdaApplicationTest } from "../test/application.js";
import { TestApplication } from "../test/objects.js";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";
import { useCore } from "../core/hooks.js";
import { ClusterService, ClusterServiceParameters, useCluster, whenLeader } from "./cluster.service.js";
import { StoreClusterService, StoreClusterServiceParameters } from "./storecluster.service.js";
import { useRegistry } from "../models/registry.model.js";

/**
 * Cluster whose lease is driven by the test
 */
class FakeCluster extends ClusterService {
  /** Result of the next attempts, an Error is thrown, a function is called for the attempt result */
  result: boolean | Error | (() => Promise<boolean>) = false;
  /** Number of attempts */
  attempts = 0;
  /** Number of releases */
  releases = 0;

  /** Leases of the attempts and of the releases */
  leases: string[] = [];

  /** @override */
  protected async acquireOrRenew(lease: string): Promise<boolean> {
    this.leases.push(`acquire:${lease}`);
    this.attempts++;
    if (this.result instanceof Error) throw this.result;
    if (typeof this.result === "function") return this.result();
    return this.result;
  }

  /** @override */
  protected async release(lease: string): Promise<void> {
    this.leases.push(`release:${lease}`);
    this.releases++;
  }
}

/**
 * Service declaring the leases of its leader-only work
 */
class LeaseUser extends Service {
  leases = ["reports", "cron"];

  /** @override */
  getLeaderLeases(): string[] {
    return this.leases;
  }
}

/**
 * @param params - raw parameters
 * @returns a fake cluster, not initialized
 */
function fakeCluster(params: any = {}): FakeCluster {
  return new FakeCluster(
    "cluster",
    new ClusterServiceParameters().load({
      leaseDuration: 3000,
      renewInterval: 1000,
      instanceId: "me",
      leaseName: "leader",
      ...params
    })
  );
}

/**
 * @returns a callback recording its calls
 */
function recorder() {
  const calls: string[] = [];
  return {
    calls,
    fn: () => {
      calls.push("fn");
    },
    deregistered: () => {
      calls.push("deregistered");
    }
  };
}

@suite
class ClusterServiceTest extends WebdaApplicationTest {
  /**
   * Run a test with fake timers
   * @param callback - the test
   */
  async withFakeTimers(callback: () => Promise<void>) {
    vi.useFakeTimers();
    try {
      await callback();
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async localClusterIsLeader() {
    const cluster = useCluster();
    assert.strictEqual(cluster.isLeader(), true);
    assert.strictEqual(cluster.getInstanceId(), "local");
    const rec = recorder();
    const unregister = whenLeader(rec.fn, rec.deregistered);
    await vi.waitFor(() => assert.deepStrictEqual(rec.calls, ["fn"]));
    unregister();
    await vi.waitFor(() => assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]));
  }

  @test
  async useClusterFindsService() {
    const cluster = fakeCluster();
    this.registerService(cluster, "testCluster");
    try {
      assert.strictEqual(useCluster(), cluster);
    } finally {
      delete useCore().getServices()["testCluster"];
    }
  }

  @test
  async gainRunsFnAndLossRunsDeregistered() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, []);
      cluster.result = true;
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader(), true);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      // Renewing keeps the leadership without calling fn again
      await vi.advanceTimersByTimeAsync(1000);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      cluster.result = false;
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      await cluster.stop();
      assert.strictEqual(cluster.releases, 0);
    });
  }

  @test
  async aSuspendedLeaderKnowsItBeforeItsTimersRun() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      await cluster.init();
      assert.strictEqual(cluster.isLeader(), true);
      // The clock goes on, no timer runs: the lease may have expired for the others
      vi.setSystemTime(Date.now() + 60000);
      assert.strictEqual(cluster.isLeader(), false);
      // Leading again once the lease is renewed
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader(), true);
      await cluster.stop();
      assert.strictEqual(cluster.isLeader(), false);
    });
  }

  @test
  async aClockMovedBackDoesNotExtendTheLease() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const now = vi.spyOn(performance, "now").mockReturnValue(1000);
      try {
        await cluster.init();
        vi.setSystemTime(Date.now() - 60000);
        assert.strictEqual(cluster.isLeader(), true);
        now.mockReturnValue(1000 + 3000);
        assert.strictEqual(cluster.isLeader(), false);
        await cluster.stop();
      } finally {
        now.mockRestore();
      }
    });
  }

  @test
  async registerWhileLeaderRunsNow() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      await cluster.init();
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      await cluster.stop();
    });
  }

  @test
  async unregisterCallsDeregisteredWhenRan() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      await cluster.init();
      const rec = recorder();
      const unregister = cluster.whenLeader(rec.fn, rec.deregistered);
      await vi.advanceTimersByTimeAsync(0);
      unregister();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      // Unregistered: neither a later loss nor a second unregister call it again
      unregister();
      cluster.result = false;
      await vi.advanceTimersByTimeAsync(1000);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      await cluster.stop();
    });
  }

  @test
  async unregisterSkipsDeregisteredWhenFnNeverRan() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      await cluster.init();
      const rec = recorder();
      const unregister = cluster.whenLeader(rec.fn, rec.deregistered);
      unregister();
      cluster.result = true;
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader(), true);
      assert.deepStrictEqual(rec.calls, []);
      await cluster.stop();
    });
  }

  @test
  async renewErrorStepsDown() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      cluster.result = new Error("store down");
      const attempts = cluster.attempts;
      await vi.advanceTimersByTimeAsync(1000);
      // Stepped down on that very attempt, long before the lease duration
      assert.strictEqual(cluster.attempts, attempts + 1);
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      // The election goes on
      cluster.result = true;
      await vi.advanceTimersByTimeAsync(1000);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered", "fn"]);
      await cluster.stop();
    });
  }

  @test
  async registeredBeforeInit() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await vi.advanceTimersByTimeAsync(5000);
      assert.deepStrictEqual(rec.calls, []);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      await cluster.stop();
    });
  }

  @test
  async noOverlap() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const calls: string[] = [];
      let finish: () => void = () => {};
      cluster.whenLeader(
        () =>
          new Promise<void>(resolve => {
            calls.push("fn:start");
            finish = () => {
              calls.push("fn:end");
              resolve();
            };
          }),
        () => {
          calls.push("deregistered");
        }
      );
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      cluster.result = false;
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader(), false);
      // fn is still pending: deregisteredFn waits for it
      assert.deepStrictEqual(calls, ["fn:start"]);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(calls, ["fn:start", "fn:end", "deregistered"]);
      await cluster.stop();
    });
  }

  @test
  async fnErrorKeepsElection() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const errors: any[] = [];
      const log = vi.spyOn(cluster as any, "log").mockImplementation((level: any, ...args: any[]) => {
        if (level === "ERROR") errors.push(args);
      });
      cluster.whenLeader(() => {
        throw new Error("fn failed");
      });
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(errors.length, 1);
      const attempts = cluster.attempts;
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.attempts, attempts + 1);
      assert.strictEqual(cluster.isLeader(), true);
      await cluster.stop();
      log.mockRestore();
    });
  }

  @test
  async stopReleases() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      // What its stop can wait for: a pending attempt, the callbacks, an attempt that timed out
      const { leaseDuration, renewInterval } = cluster.getParameters();
      assert.strictEqual(cluster.getStopTimeout(), 2 * (leaseDuration - renewInterval) + renewInterval);
      await cluster.stop();
      assert.strictEqual(cluster.releases, 1);
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      // The loop is stopped
      const attempts = cluster.attempts;
      await vi.advanceTimersByTimeAsync(5000);
      assert.strictEqual(cluster.attempts, attempts);
    });
  }

  @test
  async hangingRenewStepsDownBeforeExpiry() {
    await this.withFakeTimers(async () => {
      // Deadline: attempt start + (leaseDuration + renewInterval) / 2 = 1750, attempt timeout 2500
      const cluster = fakeCluster({ renewInterval: 500 });
      cluster.result = true;
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      // The renew started at 500 never answers
      cluster.result = () => new Promise<boolean>(() => {});
      await vi.advanceTimersByTimeAsync(1749);
      assert.strictEqual(cluster.isLeader(), true);
      await vi.advanceTimersByTimeAsync(1);
      // Stepped down 1750ms after the start of the last successful attempt, before its lease expires (3000)
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      // The hanging attempt times out at 3000: no other one is sent while it can still answer
      cluster.result = true;
      const attempts = cluster.attempts;
      await vi.advanceTimersByTimeAsync(1750);
      assert.strictEqual(cluster.attempts, attempts);
      assert.strictEqual(cluster.isLeader(), false);
      // It is given up twice leaseDuration after its start (6500), and the election goes on
      await vi.advanceTimersByTimeAsync(3000);
      assert.strictEqual(cluster.isLeader(), true);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered", "fn"]);
      // The call that never answered is awaited for renewInterval at most
      const stop = cluster.stop();
      await vi.advanceTimersByTimeAsync(500);
      await stop;
      assert.strictEqual(cluster.releases, 1);
    });
  }

  @test
  async noAttemptIsSentWhileOneHasNotAnswered() {
    await this.withFakeTimers(async () => {
      // Attempt timeout 2000, attempts every 1000
      const cluster = fakeCluster();
      const log = vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      let answer: (leading: boolean) => void = () => {};
      cluster.result = () => new Promise<boolean>(resolve => (answer = resolve));
      const init = cluster.init();
      await vi.advanceTimersByTimeAsync(2000);
      await init;
      // The first attempt timed out: the ones at 3000 are not sent to the backend, it may still write the lease
      cluster.result = true;
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.attempts, 1);
      assert.strictEqual(cluster.isLeader(), false);
      assert.ok(log.mock.calls.some(call => /has not answered yet/.test(call[1])));
      // It answers: the next attempt renews what it acquired
      answer(true);
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.attempts, 2);
      assert.strictEqual(cluster.isLeader(), true);
      await cluster.stop();
      assert.strictEqual(cluster.releases, 1);
    });
  }

  @test
  async anAttemptGivenUpDoesNotHideTheNextOne() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      const answers: ((leading: boolean) => void)[] = [];
      cluster.result = () => new Promise<boolean>(resolve => answers.push(resolve));
      const init = cluster.init();
      await vi.advanceTimersByTimeAsync(2000);
      await init;
      // Given up twice leaseDuration after its start: the attempt sent then does not answer either
      await vi.advanceTimersByTimeAsync(4000);
      assert.strictEqual(cluster.attempts, 2);
      await vi.advanceTimersByTimeAsync(2000);
      const election = (cluster as any).elections.get("");
      const late = election.late;
      assert.ok(late);
      // The first one answers at last: the second one is still the one that is waited for
      answers[0](true);
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(election.late, late);
      assert.strictEqual(cluster.isLeader(), false);
      answers[1](true);
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(election.late, undefined);
      // Stopped while an update waits in the queue: the lease is released once, after the callbacks
      const update = (cluster as any).update(election);
      await Promise.all([update, cluster.stop()]);
      assert.strictEqual(cluster.releases, 1);
    });
  }

  @test
  async aLeaseAcquiredAfterTheStopIsReleased() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      let answer: (leading: boolean) => void = () => {};
      let fail: (err: Error) => void = () => {};
      cluster.result = () =>
        new Promise<boolean>((resolve, reject) => {
          answer = resolve;
          fail = reject;
        });
      const init = cluster.init();
      await vi.advanceTimersByTimeAsync(2000);
      await init;
      // Stopped while the write of the attempt that timed out is still on its way
      const stop = cluster.stop();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(cluster.leases, ["acquire:leader", "release:leader"]);
      // The write lands: what it acquired is released, the stop waited for it
      answer(true);
      await stop;
      assert.deepStrictEqual(cluster.leases, ["acquire:leader", "release:leader", "release:leader"]);

      // A late call that fails may have written the lease too, and the service can start again meanwhile
      const second = fakeCluster();
      vi.spyOn(second as any, "log").mockImplementation(() => {});
      second.result = cluster.result;
      const start = second.init();
      await vi.advanceTimersByTimeAsync(2000);
      await start;
      const rejected = fail;
      const stopped = second.stop();
      await vi.advanceTimersByTimeAsync(1000);
      await stopped;
      second.result = false;
      await second.init();
      rejected(new Error("connection reset"));
      await vi.advanceTimersByTimeAsync(0);
      // Competing again: the lease is not released under the running election, whose next attempt is sent
      assert.deepStrictEqual(second.leases, ["acquire:leader", "release:leader"]);
      await vi.advanceTimersByTimeAsync(1000);
      assert.deepStrictEqual(second.leases, ["acquire:leader", "release:leader", "acquire:leader"]);
      await second.stop();
    });
  }

  @test
  async theLeaseIsReleasedOnceTheStopCallbacksSettled() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      const log = vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      cluster.result = true;
      let done: () => void = () => {};
      cluster.whenLeader(
        () => {},
        () => new Promise<void>(resolve => (done = resolve))
      );
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      const stop = cluster.stop();
      await vi.advanceTimersByTimeAsync(1000);
      // The work of this leader still stops: the next one does not get the lease yet
      assert.strictEqual(cluster.releases, 0);
      done();
      await stop;
      assert.strictEqual(cluster.releases, 1);
      assert.ok(!log.mock.calls.some(call => /still run after/.test(call[1])));
    });
  }

  @test
  async aStopCallbackThatDoesNotEndDoesNotKeepTheLease() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      const log = vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      cluster.result = true;
      let done: () => void = () => {};
      const remove = cluster.whenLeader(
        () => {},
        () => new Promise<void>(resolve => (done = resolve)),
        { lease: "cron" }
      );
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(cluster.isLeader("cron"), true);
      // The callback of a registration that is removed is awaited too
      remove();
      await vi.advanceTimersByTimeAsync(1999);
      assert.strictEqual(cluster.releases, 0);
      // leaseDuration - renewInterval: the lease can expire on its own from now
      await vi.advanceTimersByTimeAsync(1);
      assert.deepStrictEqual(
        cluster.leases.filter(l => l.startsWith("release:")),
        ["release:leader-cron"]
      );
      assert.ok(
        log.mock.calls.some(call => /callbacks of the cluster lease leader-cron still run after 2000ms/.test(call[1]))
      );
      done();
      await cluster.stop();
    });
  }

  @test
  async slowAcquireAfterDeadlineIsNotLeading() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster({ renewInterval: 500 });
      // Answers within the attempt timeout (2500) but after the deadline (1750)
      cluster.result = () => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 2000));
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      const init = cluster.init();
      await vi.advanceTimersByTimeAsync(2000);
      await init;
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, []);
      await cluster.stop();
    });
  }

  @test
  async slowRenewAfterDeadlineStepsDown() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster({ renewInterval: 500 });
      cluster.result = true;
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      // The renew started at 500 answers at 2500: after its own deadline (2250)
      cluster.result = () => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 2000));
      await vi.advanceTimersByTimeAsync(2500);
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      await cluster.stop();
    });
  }

  @test
  defaultInstanceIdsDiffer() {
    const a = new ClusterServiceParameters().load({}).instanceId;
    const b = new ClusterServiceParameters().load({}).instanceId;
    assert.notStrictEqual(a, b);
    assert.ok(a.includes(`-${process.pid}-`), a);
  }

  @test
  invalidIntervals() {
    assert.throws(
      () => new ClusterServiceParameters().load({ leaseDuration: 1000, renewInterval: 1000 }),
      /renewInterval/
    );
    // The schema of a service gives the defaults, the abstract class has none
    const params = new StoreClusterServiceParameters().load({});
    assert.strictEqual(params.leaseDuration, 15000);
    assert.strictEqual(params.renewInterval, 5000);
    assert.strictEqual(params.leaseName, "leader");
    assert.ok(params.instanceId);
  }

  @test
  async additionalClusterCoverage() {
    // 1. LocalCluster callback error (line 361)
    const unreg = whenLeader(() => {
      throw new Error("local fail");
    });
    await new Promise(resolve => setImmediate(resolve));
    unreg();

    // 2. stop() when release() rejects (line 265)
    const cluster = fakeCluster();
    cluster.result = true;
    await cluster.init();
    (cluster as any).release = async () => {
      throw new Error("release fail");
    };
    await cluster.stop();
    assert.strictEqual(cluster.isLeader(), false);

    // 3. attempt() when stopped during acquireOrRenew and release() rejects (lines 288-289)
    const cluster2 = fakeCluster();
    (cluster2 as any).running = true;
    cluster2.result = async () => {
      (cluster2 as any).running = false;
      return true;
    };
    (cluster2 as any).release = async () => {
      throw new Error("release fail on stop");
    };
    await (cluster2 as any).attempt();
    assert.strictEqual(cluster2.isLeader(), false);
  }

  @test
  async namedLeaseIsCompetedForOnlyWithARegistration() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      await cluster.init();
      await vi.advanceTimersByTimeAsync(1000);
      // Without a registration on it, the instance neither takes nor leads the named lease
      assert.deepStrictEqual([...new Set(cluster.leases)], ["acquire:leader"]);
      assert.strictEqual(cluster.isLeader(), true);
      assert.strictEqual(cluster.isLeader("cron"), false);
      const first = recorder();
      const second = recorder();
      const removeFirst = cluster.whenLeader(first.fn, first.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(0);
      assert.ok(cluster.leases.includes("acquire:leader-cron"));
      assert.strictEqual(cluster.isLeader("cron"), true);
      assert.deepStrictEqual(first.calls, ["fn"]);
      // A second registration joins the election that runs: one loop per lease
      const removeSecond = cluster.whenLeader(second.fn, second.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(1000);
      assert.deepStrictEqual(second.calls, ["fn"]);
      assert.strictEqual(cluster.leases.filter(l => l === "acquire:leader-cron").length, 2);
      removeFirst();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(first.calls, ["fn", "deregistered"]);
      assert.strictEqual(cluster.isLeader("cron"), true);
      assert.strictEqual(cluster.releases, 0);
      // The last registration is removed: the lease is released at once, the one of the application is kept
      removeSecond();
      assert.strictEqual(cluster.isLeader("cron"), false);
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(second.calls, ["fn", "deregistered"]);
      assert.deepStrictEqual(
        cluster.leases.filter(l => l.startsWith("release:")),
        ["release:leader-cron"]
      );
      cluster.leases = [];
      await vi.advanceTimersByTimeAsync(3000);
      assert.deepStrictEqual([...new Set(cluster.leases)], ["acquire:leader"]);
      assert.strictEqual(cluster.isLeader(), true);
      // Registering again competes again
      const third = recorder();
      cluster.whenLeader(third.fn, third.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(cluster.isLeader("cron"), true);
      cluster.leases = [];
      await cluster.stop();
      assert.deepStrictEqual([...cluster.leases].sort(), ["release:leader", "release:leader-cron"]);
      assert.deepStrictEqual(third.calls, ["fn", "deregistered"]);
      assert.strictEqual(cluster.isLeader("cron"), false);
    });
  }

  @test
  async namedLeaseRegisteredBeforeInitStartsWithTheService() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      cluster.result = true;
      const rec = recorder();
      const remove = cluster.whenLeader(rec.fn, rec.deregistered, { lease: "cron" });
      const removed = cluster.whenLeader(rec.fn, rec.deregistered, { lease: "other" });
      removed();
      await vi.advanceTimersByTimeAsync(2000);
      assert.deepStrictEqual(cluster.leases, []);
      await cluster.init();
      assert.deepStrictEqual([...cluster.leases].sort(), ["acquire:leader", "acquire:leader-cron"]);
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      // Losing the named lease keeps the other one
      cluster.result = async () => cluster.leases.at(-1) !== "acquire:leader-cron";
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader("cron"), false);
      assert.strictEqual(cluster.isLeader(), true);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      await cluster.stop();
      // Started again, the registrations kept compete again
      cluster.result = true;
      await cluster.init();
      assert.strictEqual(cluster.isLeader("cron"), true);
      remove();
      await cluster.stop();
    });
  }

  @test
  async registrationRemovedDuringAnAttemptReleasesTheLease() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      await cluster.init();
      let answer: (leading: boolean) => void = () => {};
      cluster.result = () => new Promise<boolean>(resolve => (answer = resolve));
      const rec = recorder();
      const remove = cluster.whenLeader(rec.fn, rec.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(0);
      remove();
      // The attempt wins after the removal: the lease is given back, nothing ran
      answer(true);
      cluster.result = false;
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(
        cluster.leases.filter(l => l.endsWith("-cron")),
        ["acquire:leader-cron", "release:leader-cron"]
      );
      assert.strictEqual(cluster.isLeader("cron"), false);
      assert.deepStrictEqual(rec.calls, []);
      // Removed then added again during one attempt: one loop goes on
      cluster.result = () => new Promise<boolean>(resolve => (answer = resolve));
      cluster.whenLeader(rec.fn, rec.deregistered, { lease: "cron" })();
      cluster.whenLeader(rec.fn, rec.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(0);
      answer(true);
      cluster.result = true;
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(cluster.isLeader("cron"), true);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      cluster.leases = [];
      await vi.advanceTimersByTimeAsync(2000);
      assert.strictEqual(cluster.leases.filter(l => l === "acquire:leader-cron").length, 2);
      await cluster.stop();
    });
  }

  @test
  async aFailedAttemptIsReleasedOnStop() {
    await this.withFakeTimers(async () => {
      const cluster = fakeCluster();
      // The write may have reached the backend before the error
      cluster.result = new Error("no answer");
      vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      await cluster.init();
      assert.strictEqual(cluster.isLeader(), false);
      await cluster.stop();
      assert.deepStrictEqual(cluster.leases, ["acquire:leader", "release:leader"]);
    });
  }

  @test
  async invalidLeaseNames() {
    const cluster = fakeCluster();
    for (const lease of ["Cron", "a b", "", "-cron", "cron-", "a".repeat(64)]) {
      assert.throws(() => cluster.whenLeader(() => {}, undefined, { lease }), /Invalid lease name/);
      assert.throws(() => cluster.isLeader(lease), /Invalid lease name/);
      assert.throws(() => whenLeader(() => {}, undefined, { lease }), /Invalid lease name/);
      assert.throws(() => useCluster().isLeader(lease), /Invalid lease name/);
      assert.throws(() => useCluster().whenLeader(() => {}, undefined, { lease }), /Invalid lease name/);
    }
    assert.strictEqual(cluster.getLeaseName(), "leader");
    assert.strictEqual(cluster.getLeaseName("a".repeat(63)), `leader-${"a".repeat(63)}`);
  }

  @test
  async localClusterLeadsEveryLease() {
    assert.strictEqual(useCluster().isLeader("cron"), true);
    const rec = recorder();
    const unregister = whenLeader(rec.fn, rec.deregistered, { lease: "cron" });
    await vi.waitFor(() => assert.deepStrictEqual(rec.calls, ["fn"]));
    unregister();
    await vi.waitFor(() => assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]));
  }

  @test
  async leaseNamesOfTheServices() {
    const cluster = fakeCluster({ leaseName: "app" });
    assert.deepStrictEqual(cluster.getLeaseNames(), ["app"]);
    const user = new LeaseUser("leaseUser", new ServiceParameters().load({}));
    this.registerService(user, "leaseUser");
    // Not every registered object is a Service
    useCore().getServices()["notAService"] = <any>{};
    try {
      cluster.whenLeader(() => {}, undefined, { lease: "live" });
      assert.deepStrictEqual(cluster.getLeaseNames(), ["app", "app-cron", "app-live", "app-reports"]);
      user.leases = ["Not Valid"];
      assert.throws(() => cluster.getLeaseNames(), /Invalid lease name/);
    } finally {
      delete useCore().getServices()["leaseUser"];
      delete useCore().getServices()["notAService"];
    }
    assert.deepStrictEqual(new Service("plain", new ServiceParameters().load({})).getLeaderLeases(), []);
  }
}

@suite
class StoreClusterServiceTest extends WebdaApplicationTest {
  /**
   * Run a test with fake timers
   * @param callback - the test
   */
  async withFakeTimers(callback: () => Promise<void>) {
    vi.useFakeTimers();
    try {
      await callback();
    } finally {
      vi.useRealTimers();
    }
  }

  /**
   * @param leaseName - lease shared by the instances
   * @param count - number of instances
   * @returns instances of one cluster, not initialized
   */
  instances(leaseName: string, count: number): StoreClusterService[] {
    return Array.from(
      { length: count },
      (_, i) =>
        new StoreClusterService(
          `cluster${i}`,
          new StoreClusterServiceParameters().load({
            leaseDuration: 3000,
            renewInterval: 1000,
            instanceId: `instance${i}`,
            leaseName
          })
        )
    );
  }

  /**
   * Simulate a crash: the loop stops without releasing the lease
   * @param cluster - the instance
   */
  crash(cluster: StoreClusterService) {
    (cluster as any).running = false;
  }

  @test
  async threeInstancesOneLeader() {
    await this.withFakeTimers(async () => {
      const clusters = this.instances("threeInstances", 3);
      const fns = clusters.map(c => {
        const rec = recorder();
        c.whenLeader(rec.fn, rec.deregistered);
        return rec;
      });
      for (const c of clusters) await c.init();
      await vi.advanceTimersByTimeAsync(5000);
      assert.strictEqual(clusters.filter(c => c.isLeader()).length, 1);
      assert.strictEqual(fns.filter(r => r.calls.includes("fn")).length, 1);
      const entry: any = await useRegistry().get("cluster:threeInstances");
      assert.strictEqual(entry.owner, clusters.find(c => c.isLeader()).getInstanceId());
      for (const c of clusters) await c.stop();
    });
  }

  @test
  async leaderKilledFailsOver() {
    await this.withFakeTimers(async () => {
      const clusters = this.instances("killed", 3);
      const recs = clusters.map(c => {
        const rec = recorder();
        c.whenLeader(rec.fn, rec.deregistered);
        return rec;
      });
      for (const c of clusters) await c.init();
      const leader = clusters.find(c => c.isLeader());
      this.crash(leader);
      const others = clusters.filter(c => c !== leader);
      // Nobody takes over a valid lease
      await vi.advanceTimersByTimeAsync(2000);
      assert.strictEqual(others.filter(c => c.isLeader()).length, 0);
      // Within one lease duration, another instance leads and runs fn
      await vi.advanceTimersByTimeAsync(1000);
      const next = others.filter(c => c.isLeader());
      assert.strictEqual(next.length, 1);
      assert.deepStrictEqual(recs[clusters.indexOf(next[0])].calls, ["fn"]);
      for (const c of others) await c.stop();
    });
  }

  @test
  async cleanStopHandsOverFast() {
    await this.withFakeTimers(async () => {
      const clusters = this.instances("cleanStop", 2);
      for (const c of clusters) await c.init();
      const leader = clusters.find(c => c.isLeader());
      const other = clusters.find(c => c !== leader);
      await leader.stop();
      assert.strictEqual(leader.isLeader(), false);
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(other.isLeader(), true);
      await other.stop();
    });
  }

  @test
  async raceOnFreeLease() {
    const clusters = this.instances("race", 2);
    const results = await Promise.all(clusters.map(c => (c as any).acquireOrRenew("race")));
    assert.deepStrictEqual([...results].sort(), [false, true]);
    // The winner renews, the loser stays out
    const winner = clusters[results.indexOf(true)];
    assert.strictEqual(await (winner as any).acquireOrRenew("race"), true);
  }

  @test
  async registryDownStepsDown() {
    await this.withFakeTimers(async () => {
      const [cluster] = this.instances("registryDown", 1);
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      const spy = vi.spyOn(useRegistry(), "patch").mockRejectedValue(new Error("Registry unavailable"));
      try {
        await vi.advanceTimersByTimeAsync(1000);
        assert.strictEqual(cluster.isLeader(), false);
        assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      } finally {
        spy.mockRestore();
      }
      await cluster.stop();
    });
  }

  @test
  async aLateWriteIsReleasedAfterTheStop() {
    await this.withFakeTimers(async () => {
      const [cluster] = this.instances("lateWrite", 1);
      vi.spyOn(cluster as any, "log").mockImplementation(() => {});
      const registry: any = useRegistry();
      const patch = registry.patch.bind(registry);
      let land: () => void = () => {};
      const spy = vi.spyOn(registry, "patch").mockImplementationOnce(async (...args: any[]) => {
        await new Promise<void>(resolve => (land = resolve));
        return patch(...args);
      });
      try {
        // The write of the first attempt is slower than the attempt timeout (2000)
        const init = cluster.init();
        await vi.advanceTimersByTimeAsync(2000);
        await init;
        const stop = cluster.stop();
        await vi.advanceTimersByTimeAsync(0);
        // It lands once the service released what it knew: nothing
        land();
        await stop;
        const entry: any = await registry.get("cluster:lateWrite");
        assert.strictEqual(entry.owner, "instance0");
        assert.strictEqual(entry.leaseUntil, 0);
      } finally {
        spy.mockRestore();
      }
    });
  }

  @test
  async lostLeaseStepsDown() {
    await this.withFakeTimers(async () => {
      const [cluster] = this.instances("lostLease", 1);
      const rec = recorder();
      cluster.whenLeader(rec.fn, rec.deregistered);
      await cluster.init();
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(cluster.isLeader(), true);
      await useRegistry().put("cluster:lostLease", { owner: "intruder", leaseUntil: Date.now() + 60000 });
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(cluster.isLeader(), false);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      // Its release does not clear the lease of the new owner
      await cluster.stop();
      const entry: any = await useRegistry().get("cluster:lostLease");
      assert.strictEqual(entry.owner, "intruder");
    });
  }

  @test
  async leaseWithoutUntil() {
    const [cluster] = this.instances("noUntil", 1);
    await useRegistry().put("cluster:noUntil", { owner: "previous" });
    assert.strictEqual(await (cluster as any).acquireOrRenew("noUntil"), true);
    const entry: any = await useRegistry().get("cluster:noUntil");
    assert.strictEqual(entry.owner, "instance0");
  }

  @test
  async releaseEdgeCases() {
    const [cluster] = this.instances("release", 1);
    const registry = useRegistry();
    const patch = vi.spyOn(registry, "patch");
    try {
      // Never acquired: nothing to release
      await (cluster as any).release("release");
      assert.strictEqual(patch.mock.calls.length, 0);
      // Lost meanwhile, the condition fails: not ours to clear
      assert.strictEqual(await (cluster as any).acquireOrRenew("release"), true);
      await registry.put("cluster:release", { owner: "intruder", leaseUntil: Date.now() + 60000 });
      await (cluster as any).release("release");
      assert.strictEqual(((await registry.get("cluster:release")) as any).owner, "intruder");
      // Lost meanwhile, on a store not raising UpdateConditionFailError
      await registry.put("cluster:release", { owner: "instance0", leaseUntil: 0 });
      assert.strictEqual(await (cluster as any).acquireOrRenew("release"), true);
      await registry.put("cluster:release", { owner: "intruder", leaseUntil: Date.now() + 60000 });
      patch.mockRejectedValueOnce(new Error("Condition failed"));
      await (cluster as any).release("release");
      // Still held: any other failure is raised
      await registry.put("cluster:release", { owner: "instance0", leaseUntil: 0 });
      assert.strictEqual(await (cluster as any).acquireOrRenew("release"), true);
      patch.mockRejectedValueOnce(new Error("Registry unavailable"));
      await assert.rejects(() => (cluster as any).release("release"), /Registry unavailable/);
      assert.strictEqual((cluster as any).leaseUntil.get("release"), undefined);
    } finally {
      patch.mockRestore();
    }
  }

  @test
  async namedLeasesHaveTheirOwnLeader() {
    await this.withFakeTimers(async () => {
      const [api, worker] = this.instances("named", 2);
      await api.init();
      await worker.init();
      assert.strictEqual(api.isLeader(), true);
      // The instance leading the application does not run the work: the one that runs it leads its lease
      const rec = recorder();
      const remove = worker.whenLeader(rec.fn, rec.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(worker.isLeader("cron"), true);
      assert.strictEqual(worker.isLeader(), false);
      assert.strictEqual(api.isLeader("cron"), false);
      assert.deepStrictEqual(rec.calls, ["fn"]);
      assert.strictEqual(((await useRegistry().get("cluster:named")) as any).owner, "instance0");
      assert.strictEqual(((await useRegistry().get("cluster:named-cron")) as any).owner, "instance1");
      // A second instance running the work waits for the lease
      const other = recorder();
      api.whenLeader(other.fn, other.deregistered, { lease: "cron" });
      await vi.advanceTimersByTimeAsync(2000);
      assert.strictEqual(api.isLeader("cron"), false);
      // The work stops on its leader: the lease is free at once, taken at the next attempt of the other
      remove();
      await vi.advanceTimersByTimeAsync(0);
      assert.strictEqual(((await useRegistry().get("cluster:named-cron")) as any).leaseUntil, 0);
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(api.isLeader("cron"), true);
      assert.deepStrictEqual(other.calls, ["fn"]);
      assert.deepStrictEqual(rec.calls, ["fn", "deregistered"]);
      // Stopping releases every lease held
      await api.stop();
      assert.strictEqual(((await useRegistry().get("cluster:named")) as any).leaseUntil, 0);
      assert.strictEqual(((await useRegistry().get("cluster:named-cron")) as any).leaseUntil, 0);
      await worker.stop();
    });
  }

  @test
  async namedLeaseOfAKilledInstanceExpires() {
    await this.withFakeTimers(async () => {
      const clusters = this.instances("namedKilled", 2);
      for (const c of clusters) {
        c.whenLeader(
          () => {},
          () => {},
          { lease: "cron" }
        );
        await c.init();
      }
      assert.deepStrictEqual(
        clusters.map(c => c.isLeader("cron")),
        [true, false]
      );
      this.crash(clusters[0]);
      await vi.advanceTimersByTimeAsync(2000);
      assert.strictEqual(clusters[1].isLeader("cron"), false);
      await vi.advanceTimersByTimeAsync(1000);
      assert.strictEqual(clusters[1].isLeader("cron"), true);
      // The killed instance, were it only suspended, knows its lease expired
      assert.strictEqual(clusters[0].isLeader("cron"), false);
      await clusters[1].stop();
    });
  }

  @test
  async leaseChangedOnRegistryError() {
    const [cluster] = this.instances("changedError", 1);
    const spy = vi.spyOn(useRegistry(), "get").mockRejectedValue(new Error("Registry unavailable"));
    try {
      assert.strictEqual(
        await (cluster as any).leaseChanged("changedError", { owner: "instance0", leaseUntil: 1 }),
        false
      );
    } finally {
      spy.mockRestore();
    }
  }
}

/**
 * Service registering with the free whenLeader() in resolve(), before the cluster service is created
 */
class EarlyService extends Service {
  static createConfiguration = (params: any) => new ServiceParameters().load(params);
  calls: string[] = [];

  /** @override */
  resolve(): this {
    super.resolve();
    whenLeader(
      () => void this.calls.push("fn"),
      () => void this.calls.push("deregistered")
    );
    const off = whenLeader(() => void this.calls.push("removed"));
    off();
    return this;
  }
}

/**
 * Fake cluster usable as a configured service
 */
class ConfiguredFakeCluster extends FakeCluster {
  static createConfiguration = (params: any) => new ClusterServiceParameters().load(params);
}

@suite
class EarlyWhenLeaderTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Early: { type: "WebdaTest/EarlyService" },
        Cluster: {
          type: "WebdaTest/FakeCluster",
          leaseDuration: 3000,
          renewInterval: 1000,
          instanceId: "me"
        }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/EarlyService", EarlyService);
    app.addModda("WebdaTest/FakeCluster", ConfiguredFakeCluster);
  }

  @test
  async registeredBeforeTheClusterExists() {
    const early = useCore().getService<EarlyService>("Early");
    const cluster = useCore().getService<ConfiguredFakeCluster>("Cluster");
    // Not the leader: the local cluster must not have run fn
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(cluster.isLeader(), false);
    assert.deepStrictEqual(early.calls, []);
    cluster.result = true;
    await (cluster as any).attempt();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(early.calls, ["fn"]);
    await cluster.stop();
    assert.deepStrictEqual(early.calls, ["fn", "deregistered"]);
  }
}
