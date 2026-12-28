import * as assert from "assert";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { useWorkerOutput } from "@webda/workout";
import { GrpcClients, Shares, addressClient } from "./grpc-clients.js";

describe("gRPC clients", () => {
  it("names the client at an address", () => {
    assert.strictEqual(addressClient("198.51.100.4"), "address:198.51.100.4");
    assert.strictEqual(addressClient(undefined), "address:unknown");
    // One network, however its addresses are written
    for (const ip of ["2001:db8:1::1", "2001:db8:1:2:3:4:5:6", "2001:db8:1:ffff::"]) {
      assert.strictEqual(addressClient(ip), "address:2001:db8:1::/48", ip);
    }
    assert.strictEqual(addressClient("2001:db8::1"), "address:2001:db8:0::/48");
    assert.strictEqual(addressClient("2001::3:4:5:6:7:8"), "address:2001:0:3::/48");
    assert.strictEqual(addressClient("::1"), "address:0:0:0::/48");
    assert.strictEqual(addressClient("fe80::1%eth0"), "address:fe80:0:0::/48");
  });

  it("refuses the clients that hold the most once the total is reached", () => {
    const shares = new Shares({ perClient: () => 8, total: () => 10, ceiling: () => 20 });
    const take = (client: string) => {
      let taken = 0;
      while (!shares.refuses(client)) {
        shares.add(client);
        taken++;
      }
      return taken;
    };
    assert.strictEqual(take("a"), 8);
    // Two places are left, then up to an equal part of the total
    assert.strictEqual(take("b"), 5);
    assert.strictEqual(shares.refuses("a"), true);
    assert.strictEqual(take("c"), 3);
    assert.strictEqual(take("d"), 2);
    shares.remove("a", 8);
    assert.strictEqual(shares.held.has("a"), false);
    assert.strictEqual(shares.total, 10);
    // Nobody above the ceiling
    for (let i = 0; i < 10; i++) shares.add(`e${i}`);
    assert.strictEqual(shares.refuses("new"), true);
    const unlimited = new Shares({ perClient: () => 0 });
    for (let i = 0; i < 100; i++) unlimited.add("a");
    assert.strictEqual(unlimited.refuses("a"), false);
  });

  describe("places", () => {
    const limits = {
      maxConcurrentCalls: 10,
      maxCallsPerClient: 3,
      maxStreamsPerClient: 1,
      maxAbandonedRuns: 4,
      maxAbandonedRunsPerClient: 2,
      abandonedRunTimeout: 60_000
    };
    let clients: GrpcClients;
    const totals = () =>
      [clients.arrivals, clients.calls, clients.streams, clients.abandoned].map(shares => shares.total);

    beforeEach(() => {
      vi.useFakeTimers();
      clients = new GrpcClients(() => limits);
    });
    afterEach(() => vi.useRealTimers());

    it("follow a call from its address to its user", () => {
      const place = clients.arrive("address:a", "Test.Op")!;
      assert.deepStrictEqual(totals(), [1, 0, 0, 0]);
      assert.strictEqual(place.admit("user:u", true), undefined);
      assert.deepStrictEqual(totals(), [0, 1, 1, 0]);
      const second = clients.arrive("address:a", "Test.Op")!;
      assert.strictEqual(second.admit("user:u", true), "Too many streams in progress");
      second.leave();
      second.end();
      place.leave();
      place.leave();
      assert.deepStrictEqual(totals(), [0, 0, 0, 1]);
      place.end();
      place.end();
      assert.deepStrictEqual(totals(), [0, 0, 0, 0]);
      // The calls whose user is not known are limited by address
      const arrived = [1, 2, 3].map(() => clients.arrive("address:a", "Test.Op")!);
      assert.strictEqual(clients.arrive("address:a", "Test.Op"), undefined);
      // One that ends there, or while its operation goes on
      arrived[0].end();
      arrived[1].leave();
      assert.deepStrictEqual(totals(), [1, 0, 0, 1]);
      arrived[1].end();
      assert.deepStrictEqual(totals(), [1, 0, 0, 0]);
      assert.strictEqual(vi.getTimerCount(), 0);
    });

    it("keep the place of a call cancelled above the limit of abandoned runs", () => {
      const calls = [1, 2, 3].map(() => {
        const place = clients.arrive("address:a", "Test.Op")!;
        assert.strictEqual(place.admit("user:u", false), undefined);
        return place;
      });
      calls.forEach(place => place.leave());
      // Two runs are abandoned, the third is still a call: the client holds no more than its share
      assert.deepStrictEqual(totals(), [0, 1, 0, 2]);
      calls[0].end();
      calls[2].end();
      assert.deepStrictEqual(totals(), [0, 0, 0, 1]);
      calls[1].end();
      assert.deepStrictEqual(totals(), [0, 0, 0, 0]);
      assert.strictEqual(vi.getTimerCount(), 0);
    });

    it("stop counting a run that never returns", () => {
      const logged = vi.spyOn(useWorkerOutput(), "log");
      const abandon = (client: string) => {
        const place = clients.arrive("address:a", "Test.Op")!;
        assert.strictEqual(place.admit(client, false), undefined);
        place.leave();
        return place;
      };
      const refusal = (client: string) => {
        const place = clients.arrive("address:b", "Test.Other")!;
        const refused = place.admit(client, false);
        place.end();
        return refused;
      };
      try {
        const place = abandon("user:u");
        abandon("user:u");
        assert.strictEqual(refusal("user:u"), "Too many cancelled calls still running");
        assert.strictEqual(refusal("user:v"), undefined);
        vi.advanceTimersByTime(59_999);
        assert.strictEqual(clients.abandoned.total, 2);
        assert.strictEqual(logged.mock.calls.length, 0);
        vi.advanceTimersByTime(1);
        assert.deepStrictEqual(totals(), [0, 0, 0, 0]);
        assert.strictEqual(logged.mock.calls.length, 2);
        assert.match(logged.mock.calls[0].join(" "), /WARN.*\[gRPC Test.Op\] still running 60000 ms/);
        assert.strictEqual(refusal("user:u"), undefined);
        // It returns after all
        place.end();
        assert.deepStrictEqual(totals(), [0, 0, 0, 0]);
      } finally {
        logged.mockRestore();
      }
    });
  });
});
