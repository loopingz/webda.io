import { PubSub } from "@google-cloud/pubsub";
import { QueueTest } from "@webda/core/lib/queues/queue.spec";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { randomUUID } from "node:crypto";
import { GCPQueue, GCPQueueParameters } from "./queue.service.js";

/**
 * Dedicated topic: the pubsub spec publishes on "unit-tests" in parallel
 */
const TOPIC = "unit-tests-queue";

@suite
class GCPQueueTest extends QueueTest {
  queue: GCPQueue;

  async beforeEach() {
    const pubsub = new PubSub();
    const [exists] = await pubsub.topic(TOPIC).exists();
    if (!exists) {
      await pubsub.createTopic(TOPIC);
    }
    await pubsub.close();
    await super.beforeEach();
  }

  async afterEach() {
    if (this.queue) {
      try {
        await this.queue.pubsub.subscription(this.queue.getParameters().subscription).delete();
      } catch {
        // Subscription might not exist
      }
      await this.queue.stop();
      this.queue = undefined;
    }
  }

  /**
   * Create the queue service
   * @param mode - queue mode
   * @returns the queue initialized
   */
  async getQueue(mode: "receiver" | "consumer"): Promise<GCPQueue> {
    this.queue = await this.registerService(
      new GCPQueue(
        "queue",
        new GCPQueueParameters().load({
          subscription: `queue_${randomUUID()}`,
          mode,
          topic: TOPIC,
          timeout: 30000
        })
      )
    )
      .resolve()
      .init();
    return this.queue;
  }

  @test
  params() {
    assert.strictEqual(new GCPQueueParameters().load().mode, "consumer");
    assert.strictEqual(new GCPQueueParameters().load({ mode: "receiver" }).mode, "receiver");
  }

  @test
  async basic() {
    const queue = await this.getQueue("receiver");
    await queue.pubsub.createSubscription(queue.getParameters().topic, queue.getParameters().subscription, {
      ackDeadlineSeconds: 10,
      enableExactlyOnceDelivery: true
    });
    await this.simple(queue, true, 2000);
    this.log("DEBUG", "Verify receiveMessage is now empty");
    queue.getParameters().timeout = 1000;
    const msgs = await queue.receiveMessage();
    assert.strictEqual(msgs.length, 0);
    assert.strictEqual(await queue.size(), 0);
  }

  @test
  async consumers() {
    const queue = await this.getQueue("receiver");
    await queue.pubsub.createSubscription(queue.getParameters().topic, queue.getParameters().subscription, {
      ackDeadlineSeconds: 10,
      enableMessageOrdering: true
    });
    let msg;
    let consumed = 0;
    const consumer = queue.consume(async dt => {
      consumed++;
      if (msg) {
        throw new Error("Already received");
      }
      msg = dt;
    });
    await this.sleep(1000);
    await queue.sendMessage({ plop: 1 });
    await queue.sendMessage({ plop: 2 });
    // Need to wait before cancel to ensure message are received
    for (let i = 0; i < 60 && consumed < 2; i++) {
      await this.sleep(500);
    }
    // Cancelling rejects the consumer promise with "Cancelled"
    const cancelled = assert.rejects(() => consumer, /Cancelled/);
    await consumer.cancel();
    await cancelled;
    assert.ok(consumed >= 2);
    assert.notStrictEqual(msg, undefined);
  }

  @test
  async failedMessageIsRedelivered() {
    const queue = await this.getQueue("consumer");
    await queue.pubsub.createSubscription(queue.getParameters().topic, queue.getParameters().subscription, {
      ackDeadlineSeconds: 10
    });
    const deliveries: number[] = [];
    const consumer = queue.consume(async (event: any) => {
      deliveries.push(event.attempt);
      if (deliveries.length === 1) {
        throw new Error("First delivery fails");
      }
    });
    await this.sleep(500);
    await queue.sendMessage({ attempt: 1 });
    // Nacked: delivered again right away, not after the lease extensions (up to 60 minutes)
    for (let i = 0; i < 40 && deliveries.length < 2; i++) {
      await this.sleep(250);
    }
    const cancelled = assert.rejects(() => consumer, /Cancelled/);
    await consumer.cancel();
    await cancelled;
    assert.deepStrictEqual(deliveries.slice(0, 2), [1, 1]);
  }

  @test
  async aConsumerSurvivesAFailedCallbackAndAnUnreadableMessage() {
    const queue = await this.getQueue("consumer");
    await queue.pubsub.createSubscription(queue.getParameters().topic, queue.getParameters().subscription, {
      ackDeadlineSeconds: 10,
      // An unreadable message is given back each time: not in a tight loop
      retryPolicy: { minimumBackoff: { seconds: 1 }, maximumBackoff: { seconds: 2 } }
    });
    queue.log = (() => {}) as any;
    await this.consumeFailures(
      queue,
      async body => {
        await queue.pubsub.topic(TOPIC).publishMessage({ data: Buffer.from(body) });
      },
      20000
    );
  }

  @test
  async aConsumerStartedAgainAfterASubscriptionErrorGetsEachMessageOnce() {
    const queue = await this.getQueue("consumer");
    queue.log = (() => {}) as any;
    // The subscription does not exist: the client reports it and closes
    const stale: number[] = [];
    await assert.rejects(
      queue.consume(async (event: any) => {
        stale.push(event.id);
      }),
      /Subscription does not exist/
    );
    await queue.pubsub.createSubscription(queue.getParameters().topic, queue.getParameters().subscription, {
      ackDeadlineSeconds: 10
    });
    const deliveries: number[] = [];
    const consumer = queue.consume(async (event: any) => {
      deliveries.push(event.id);
    });
    await this.sleep(500);
    await queue.sendMessage({ id: 1 });
    await queue.sendMessage({ id: 2 });
    for (let i = 0; i < 40 && deliveries.length < 2; i++) {
      await this.sleep(250);
    }
    // A listener left by the first consumer would run the callback a second time
    await this.sleep(500);
    const cancelled = assert.rejects(() => consumer, /Cancelled/);
    await consumer.cancel();
    await cancelled;
    assert.deepStrictEqual(deliveries.sort(), [1, 2]);
    assert.deepStrictEqual(stale, []);
  }

  @test
  async aReceiverOpensItsSubscriptionAgainAfterAnError() {
    const queue = await this.getQueue("receiver");
    queue.log = (() => {}) as any;
    queue.getParameters().timeout = 20000;
    await assert.rejects(() => queue.receiveMessage(), /Subscription does not exist/);
    await queue.pubsub.createSubscription(queue.getParameters().topic, queue.getParameters().subscription, {
      ackDeadlineSeconds: 10
    });
    await queue.sendMessage({ id: 1 });
    const [receipt] = await queue.receiveMessage<{ id: number }>();
    assert.deepStrictEqual(receipt.Message, { id: 1 });
    await queue.deleteMessage(receipt.ReceiptHandle);
  }

  @test
  async receiveError() {
    const queue = await this.getQueue("consumer");
    await assert.rejects(() => queue.receiveMessage(), /You can only use receiveMessage in 'receiver' mode/);
  }
}
