import { useCore } from "@webda/core";
import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import * as assert from "assert";
import { ValkeyPubSub, ValkeyPubSubParameters } from "./pubsub.service.js";

const URL = process.env.VALKEY_URL ?? "valkey://localhost:6379";

/** An event with a method */
class Ping {
  id: number;
  /** @returns twice the id */
  double() {
    return this.id * 2;
  }
}

@suite
class ValkeyPubSubTest extends WebdaApplicationTest {
  services: ValkeyPubSub[] = [];

  async afterEach() {
    await Promise.all(this.services.map(service => service.stop()));
    this.services = [];
  }

  /**
   * Create a pub/sub service
   * @param params - extra parameters
   * @param name - name of the service
   * @returns the service, not started
   */
  make(params: any = {}, name: string = "ValkeyPubSub"): ValkeyPubSub {
    const service = this.registerService(
      new ValkeyPubSub(name, new ValkeyPubSubParameters().load({ url: URL, channel: "webda-test-channel", ...params }))
    );
    this.services.push(service);
    return service.resolve();
  }

  /**
   * @param condition - what to wait for
   */
  async until(condition: () => boolean) {
    for (let i = 0; i < 300 && !condition(); i++) await this.sleep(10);
    assert.ok(condition(), "condition not met in time");
  }

  @test
  async everyConsumerOfEveryInstanceReceives() {
    const here = await this.make().init();
    const there = await this.make({}, "Other").init();
    const seen: any[] = [];
    let bound = 0;
    const consumers = [
      here.consume(
        async event => void seen.push(["here", event]),
        undefined,
        () => bound++
      ),
      here.consume(
        async (event: Ping) => void seen.push(["typed", event.double()]),
        Ping,
        () => bound++
      ),
      there.consume(async () => {
        bound++;
        throw new Error("refused");
      })
    ];
    const settled = Promise.allSettled(consumers);
    await this.until(() => bound === 2);
    assert.strictEqual(await here.size(), 0);
    await there.sendMessage({ id: 21 });
    await this.until(() => seen.length === 2 && bound === 3);
    assert.deepStrictEqual(seen.sort(), [
      ["here", { id: 21 }],
      ["typed", 42]
    ]);
    // Another channel is not received
    const elsewhere = await this.make({ channel: "webda-test-elsewhere" }, "Elsewhere").init();
    await elsewhere.sendMessage({ id: 1 });
    // One consumer left: the subscription stays
    await consumers[0].cancel();
    await here.sendMessage({ id: 2 });
    await this.until(() => seen.length === 3);
    assert.deepStrictEqual(seen[2], ["typed", 4]);
    await Promise.all(consumers.map(consumer => consumer.cancel()));
    await here.sendMessage({ id: 3 });
    await this.sleep(50);
    assert.strictEqual(seen.length, 3);
    assert.deepStrictEqual(
      (await settled).map(result => result.status),
      ["rejected", "rejected", "rejected"]
    );
  }

  @test
  async tellsWhenMessagesWereMissed() {
    const service = await this.make().init();
    let missed = 0;
    service.on("PubSub.MessagesMissed", () => void missed++);
    // Nobody consumes: nothing can be missed
    service.subscriber.disconnect(true);
    await this.until(() => service.subscriber.status === "ready");
    assert.strictEqual(missed, 0);
    const seen: any[] = [];
    let bound = false;
    const consumer = service.consume(
      async event => void seen.push(event),
      undefined,
      () => (bound = true)
    );
    const cancelled = consumer.catch(reason => reason);
    await this.until(() => bound);
    // An error of the connection is logged
    service.client.emit("error", new Error("lost"));
    service.subscriber.disconnect(true);
    await this.until(() => missed === 1);
    // Subscribed again by the client, a moment after it is connected
    for (let i = 0; i < 100 && !seen.length; i++) {
      await service.sendMessage({ id: 1 });
      await this.sleep(10);
    }
    assert.deepStrictEqual(seen[0], { id: 1 });
    // New parameters: the consumers follow to the new connection
    const previous = [service.client, service.subscriber];
    const closeNext = await (service as any).connect(service.getParameters());
    previous.forEach(client => client.disconnect());
    const before = seen.length;
    await service.sendMessage({ id: 2 });
    await this.until(() => seen.length > before);
    await consumer.cancel();
    assert.strictEqual(await cancelled, "Cancelled");
    await closeNext();
    // Cancelled after the connection is gone
    await assert.rejects(() => service.consume(async () => {}), /Valkey service is not connected/);
  }

  @test
  async startFailures() {
    const stopped = this.make({}, "Stopped");
    await assert.rejects(() => stopped.sendMessage({}), /Valkey service is not connected/);
    const down = this.make(
      { url: "valkey://localhost:1", options: { retryStrategy: () => null, maxRetriesPerRequest: 0 } },
      "Down"
    );
    await assert.rejects(() => down.init());
    assert.strictEqual(down.client, undefined);
    await assert.rejects(() => down.retryInit());
    // A subscription that the server refuses ends the consumer
    const service = await this.make({}, "Refused").init();
    service.subscriber.subscribe = async () => {
      throw new Error("refused");
    };
    await assert.rejects(() => service.consume(async () => {}), /refused/);
    assert.strictEqual((service as any).consumers.size, 0);
  }

  @test
  async cancelWaitsForItsCallbacksForStopTimeoutAtMost() {
    const service = await this.make({ channel: "webda-test-cancel" }, "Cancelled").init();
    const parameters: any = useCore().getParameters();
    const { stopTimeout } = parameters;
    const logs: string[] = [];
    const log = service.log.bind(service);
    service.log = ((level: string, ...args: any[]) => {
      if (level === "ERROR") logs.push(args[0]);
    }) as any;
    try {
      parameters.stopTimeout = 200;
      let started = false;
      let bound = false;
      const consumer = service.consume(
        async () => {
          started = true;
          await new Promise<void>(() => {});
        },
        undefined,
        () => (bound = true)
      );
      consumer.catch(() => {});
      await this.until(() => bound);
      await service.sendMessage(<any>{ id: 1 });
      await this.until(() => started);
      // A callback that never ends does not keep the application from stopping
      await consumer.cancel();
      assert.deepStrictEqual(logs, [
        "Cancelled: messages are still being processed 200ms after the consumer was cancelled (stopTimeout): it ends without them"
      ]);
    } finally {
      parameters.stopTimeout = stopTimeout;
      service.log = log as any;
    }
  }
}
