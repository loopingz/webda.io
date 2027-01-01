import { PubSub } from "@google-cloud/pubsub";
import { getMachineId, useCore } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import { CancelablePromise, WaitFor, WaitLinearDelay } from "@webda/utils";
import * as assert from "assert";
import { vi } from "vitest";
import { GCPPubSubParameters, GCPPubSubService } from "./pubsub.service.js";

@suite
class GCPPubSubTest extends WebdaApplicationTest {
  pubsub: GCPPubSubService;
  subscriptions: string[] = [];

  async beforeEach() {
    const pubsub = new PubSub();
    const [exists] = await pubsub.topic("unit-tests").exists();
    if (!exists) {
      await pubsub.createTopic("unit-tests");
    }
    await pubsub.close();
    await super.beforeEach();
    this.pubsub = await this.registerService(
      new GCPPubSubService(
        "pubsub",
        new GCPPubSubParameters().load({
          topic: "unit-tests",
          subscriptionOptions: {
            expirationPolicy: { ttl: { seconds: 86400 } },
            messageRetentionDuration: { seconds: 600 }
          }
        })
      )
    )
      .resolve()
      .init();
  }

  async afterEach() {
    vi.restoreAllMocks();
    const pubsub = new PubSub();
    for (const subscription of this.subscriptions) {
      try {
        const [exists] = await pubsub.subscription(subscription).exists();
        if (exists) {
          await pubsub.subscription(subscription).delete();
        }
      } catch {
        // Ignore cleanup errors
      }
    }
    await pubsub.close();
    await this.pubsub?.stop();
    this.pubsub = undefined;
  }

  @test
  async basic() {
    const pubsub = this.pubsub;
    let subscriptionCount = 1;
    assert.strictEqual(pubsub.getSubscriptionName(), `${pubsub.getName()}-${getMachineId()}`);
    vi.spyOn(pubsub, "getSubscriptionName").mockImplementation(() => {
      const name = `test-${getMachineId()}-${subscriptionCount++}`;
      this.subscriptions.push(name);
      return name;
    });
    let counter = 0;
    const consumers: CancelablePromise[] = [];
    let subscription;
    await new Promise<void>(resolve => {
      consumers.push(
        pubsub.consume(async () => {
          counter++;
        })
      );
      consumers.push(
        pubsub.consume(
          async () => {
            counter++;
            throw new Error("Should not fail");
          },
          undefined,
          sub => {
            subscription = sub;
            resolve();
          }
        )
      );
    });
    // Ensure the first consumer is bound too
    await this.sleep(500);
    await pubsub.sendMessage(<any>"plop");
    // This is not logical w/o subscription value
    assert.strictEqual(await pubsub.size(), 0);
    await WaitFor(
      async resolve => {
        if (counter >= 2) {
          resolve();
          return true;
        }
        return false;
      },
      10,
      "Events",
      undefined,
      WaitLinearDelay(1000)
    );
    // We might have concurrence in unit test
    assert.ok(counter >= 2);
    subscription.emit("error", "Fake server error");
    await assert.rejects(() => consumers[1], /Fake server error/);
    // Cancelling rejects the consumer promise with "Cancelled"
    const cancelled = assert.rejects(() => consumers[0], /Cancelled/);
    await consumers[0].cancel();
    await cancelled;
    // Hack our way to test exception within the main loop
    vi.spyOn(pubsub.pubsub, "subscription").mockImplementation(() => {
      throw new Error("Bad code?");
    });
    // Should reject
    await assert.rejects(
      () =>
        pubsub.consume(async () => {
          counter++;
        }),
      /Bad code\?/
    );
  }

  @test
  async failedMessageIsRedelivered() {
    const pubsub = this.pubsub;
    const name = `test-${getMachineId()}-redelivery-${Date.now()}`;
    this.subscriptions.push(name);
    vi.spyOn(pubsub, "getSubscriptionName").mockImplementation(() => name);
    const marker = `redelivery-${Date.now()}`;
    const deliveries: string[] = [];
    let consumer: CancelablePromise;
    await new Promise<void>(resolve => {
      consumer = pubsub.consume(
        async (event: any) => {
          if (event !== marker) return;
          deliveries.push(event);
          if (deliveries.length === 1) {
            throw new Error("First delivery fails");
          }
        },
        undefined,
        () => resolve()
      );
    });
    await pubsub.sendMessage(<any>marker);
    // Nacked: delivered again right away, not after the lease extensions (up to 60 minutes)
    for (let i = 0; i < 40 && deliveries.length < 2; i++) {
      await this.sleep(250);
    }
    const cancelled = assert.rejects(() => consumer, /Cancelled/);
    await consumer.cancel();
    await cancelled;
    assert.strictEqual(deliveries.length >= 2, true, `delivered ${deliveries.length} time(s)`);
  }

  @test
  async cancelWaitsForItsCallbacksForStopTimeoutAtMost() {
    const pubsub = this.pubsub;
    const parameters: any = useCore().getParameters();
    const { stopTimeout } = parameters;
    let count = 0;
    vi.spyOn(pubsub, "getSubscriptionName").mockImplementation(() => {
      const name = `test-${getMachineId()}-cancel-${Date.now()}-${count++}`;
      this.subscriptions.push(name);
      return name;
    });
    const logs: string[] = [];
    vi.spyOn(pubsub, "log").mockImplementation(((level: string, ...args: any[]) => {
      if (level === "ERROR") logs.push(args[0]);
    }) as any);
    /**
     * Consume, and wait for a callback to be in progress
     * @param work - what the callback waits for
     * @returns the consumer, in an object
     */
    let calls = 0;
    const consumeOne = async (work: Promise<void>) => {
      let started = false;
      let consumer: CancelablePromise;
      await new Promise<void>(resolve => {
        consumer = pubsub.consume(
          async () => {
            started = true;
            calls++;
            await work;
          },
          undefined,
          () => resolve()
        );
      });
      consumer.catch(() => {});
      await pubsub.sendMessage(<any>"work");
      for (let i = 0; i < 40 && !started; i++) await this.sleep(250);
      assert.strictEqual(started, true);
      // Not the promise itself: it would be awaited
      return { consumer };
    };
    try {
      parameters.stopTimeout = 5000;
      let release: () => void = () => {};
      const { consumer } = await consumeOne(new Promise<void>(resolve => (release = resolve)));
      let cancelled = false;
      const cancel = consumer.cancel().then(() => (cancelled = true));
      await this.sleep(300);
      // The callback in progress acknowledges its message on the subscription
      assert.strictEqual(cancelled, false);
      // What is received meanwhile is not given to the callback
      await pubsub.sendMessage(<any>"late");
      await this.sleep(1000);
      assert.strictEqual(calls, 1);
      release();
      await cancel;
      assert.deepStrictEqual(logs, []);
      // For stopTimeout at most
      parameters.stopTimeout = 200;
      const { consumer: hanging } = await consumeOne(new Promise<void>(() => {}));
      await hanging.cancel();
      assert.deepStrictEqual(logs, [
        "pubsub: messages are still being processed 200ms after the consumer was cancelled (stopTimeout): it ends without them"
      ]);
    } finally {
      parameters.stopTimeout = stopTimeout;
    }
  }
}
