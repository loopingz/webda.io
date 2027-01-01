import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useCore } from "@webda/core";
import { QueueTest } from "@webda/core/lib/queues/queue.spec";
import { AMQPQueue, AMQPQueueParameters } from "./queue.service.js";

/**
 * Wait for `predicate()` to return true, polling every 10ms for up to `timeoutMs`
 * @param predicate - condition to wait for
 * @param timeoutMs - maximum total wait
 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

@suite
class AMQPQueueTest extends QueueTest {
  queue: AMQPQueue;

  async afterEach() {
    await this.queue?.stop();
    this.queue = undefined;
  }

  @test
  async basic() {
    this.queue = await this.registerService(
      new AMQPQueue(
        "AMQPQueue",
        new AMQPQueueParameters().load({
          url: "amqp://localhost:5672",
          queue: "webda-test",
          maxConsumers: 1
        })
      )
    )
      .resolve()
      .init();
    await this.queue.__clean();
    await this.simple(this.queue, true);
    assert.deepStrictEqual(await this.queue.receiveMessage(), []);
  }

  /**
   * Create an empty queue
   * @param params - extra parameters
   * @returns the queue
   */
  async makeQueue(params: any = {}): Promise<AMQPQueue> {
    this.queue = await this.registerService(
      new AMQPQueue(
        "AMQPQueue",
        new AMQPQueueParameters().load({
          url: "amqp://localhost:5672",
          queue: "webda-test-push",
          // Polling would wait 5s after an empty receive
          idleDelayer: { type: "linear", interval: 5000 },
          maxIdleDelay: 5000,
          ...params
        })
      )
    )
      .resolve()
      .init();
    await this.queue.__clean();
    return this.queue;
  }

  /**
   * Count the `basic.get` sent on the main channel
   * @param queue - the queue
   * @returns a function returning the count so far
   */
  countGets(queue: AMQPQueue): () => number {
    const channel: any = queue.channel;
    const get = channel.get;
    let count = 0;
    channel.get = function countedGet(this: any, ...args: any[]) {
      count++;
      return get.apply(this, args);
    };
    return () => count;
  }

  @test
  async consumeIsPushed() {
    const queue = await this.makeQueue();
    const gets = this.countGets(queue);
    const received: number[] = [];
    const consumer = queue.consume(async (msg: any) => {
      received.push(Date.now() - msg.sentAt);
    });
    try {
      await this.sleep(300);
      await queue.sendMessage({ sentAt: Date.now() });
      await waitFor(() => received.length === 1, 1000);
      assert.ok(received[0] < 500, `received after ${received[0]}ms`);
      await this.sleep(300);
      // An idle consumer does not poll
      assert.strictEqual(gets(), 0);
    } finally {
      await consumer.cancel();
      await consumer;
    }
    assert.strictEqual(await queue.size(), 0);
  }

  @test
  async failedMessagesAreRequeued() {
    const queue = await this.makeQueue();
    const attempts: Record<number, number> = {};
    const consumer = queue.consume(async (msg: any) => {
      attempts[msg.n] = (attempts[msg.n] ?? 0) + 1;
      if (msg.n === 1 && attempts[msg.n] === 1) throw new Error("induced failure");
    });
    try {
      await queue.sendMessage({ n: 1 });
      await queue.sendMessage({ n: 2 });
      await waitFor(() => attempts[1] === 2 && attempts[2] === 1, 2000);
    } finally {
      await consumer.cancel();
      await consumer;
    }
    assert.deepStrictEqual(attempts, { 1: 2, 2: 1 });
    assert.strictEqual(await queue.size(), 0);
  }

  @test
  async prefetchBoundsTheMessagesInProgress() {
    const queue = await this.makeQueue({ maxConsumers: 2 });
    let inflight = 0;
    let maxInflight = 0;
    let done = 0;
    const consumer = queue.consume(async () => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await this.sleep(50);
      inflight--;
      done++;
    });
    try {
      for (let i = 0; i < 6; i++) await queue.sendMessage({ i });
      await waitFor(() => done === 6, 3000);
    } finally {
      await consumer.cancel();
      await consumer;
    }
    assert.strictEqual(maxInflight, 2);
  }

  @test
  async cancelStopsTheDelivery() {
    const queue = await this.makeQueue();
    const received: any[] = [];
    const consumer = queue.consume(async msg => {
      received.push(msg);
    });
    await this.sleep(100);
    const start = Date.now();
    await consumer.cancel();
    await consumer;
    assert.ok(Date.now() - start < 1000, `cancel took ${Date.now() - start}ms`);
    await queue.sendMessage({ after: "cancel" });
    await this.sleep(200);
    assert.deepStrictEqual(received, []);
    // The message stays in the queue
    const msgs = await queue.receiveMessage();
    assert.strictEqual(msgs.length, 1);
    await queue.deleteMessage(msgs[0].ReceiptHandle);
  }

  @test
  async pushDisabledPolls() {
    const queue = await this.makeQueue({ push: false, idleDelayer: { type: "linear", interval: 50 } });
    const gets = this.countGets(queue);
    const received: any[] = [];
    const consumer = queue.consume(async msg => {
      received.push(msg);
    });
    try {
      await queue.sendMessage({ polled: true });
      await waitFor(() => received.length === 1, 2000);
      assert.ok(gets() > 0);
    } finally {
      await consumer.cancel();
      await consumer;
    }
  }

  @test
  async resubscribesAfterAChannelError() {
    const queue = await this.makeQueue({ workerDelayer: { type: "linear", interval: 100 } });
    const channels: any[] = [];
    const createChannel = queue.conn!.createChannel;
    queue.conn!.createChannel = async function capturedCreateChannel(this: any, ...args: any[]) {
      const ch = await createChannel.apply(this, args);
      channels.push(ch);
      return ch;
    };
    const received: any[] = [];
    const consumer = queue.consume(async msg => {
      received.push(msg);
    });
    try {
      await waitFor(() => channels.length === 1);
      await this.sleep(100);
      // Acknowledging an unknown delivery tag makes the broker close the channel
      channels[0].ack({ fields: { deliveryTag: 999 } });
      await waitFor(() => channels.length === 2, 2000);
      await queue.sendMessage({ after: "error" });
      await waitFor(() => received.length === 1, 2000);
    } finally {
      await consumer.cancel();
      await consumer;
    }
  }

  @test
  async stoppingTheServiceEndsTheConsumer() {
    const queue = await this.makeQueue();
    const consumer = queue.consume(async () => {});
    await this.sleep(100);
    await queue.stop();
    this.queue = undefined;
    const start = Date.now();
    await consumer;
    assert.ok(Date.now() - start < 1000);
  }

  @test
  async aConsumerSurvivesAFailedCallbackAndAnUnreadableMessage() {
    const workerDelayer = { type: "linear", interval: 50 };
    for (const push of [true, false]) {
      const queue = await this.makeQueue({ push, workerDelayer, idleDelayer: { type: "linear", interval: 20 } });
      await this.consumeFailures(queue, async body => {
        queue.channel!.sendToQueue(queue.getParameters().queue, Buffer.from(body));
      });
      await queue.__clean();
      await queue.stop();
    }
  }

  @test
  async pollingGivesBackAnUnreadableMessage() {
    const queue = await this.makeQueue({ push: false, workerDelayer: { type: "linear", interval: 50 } });
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    queue.channel!.sendToQueue(queue.getParameters().queue, Buffer.from("{not json"));
    let size = 0;
    for (let i = 0; i < 100 && size === 0; i++) {
      await this.sleep(10);
      size = await queue.size();
    }
    assert.strictEqual(size, 1);
    // Not delivered, and not kept by this receiver either: the broker has it again after the delay
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    assert.strictEqual(await queue.size(), 0);
    assert.match(logs[0], /^ERROR Message \d+ cannot be read, it goes back to the queue$/);
    size = 0;
    for (let i = 0; i < 100 && size === 0; i++) {
      await this.sleep(10);
      size = await queue.size();
    }
    assert.strictEqual(size, 1, "the message is ready again");
    await queue.__clean();
  }

  @test
  async eachMessageHasItsOwnFailureDelay() {
    const q = this.registerService(
      new AMQPQueue("q-failures", new AMQPQueueParameters().load({ queue: "q", push: true }))
    ).resolve();
    q.log = (() => {}) as any;
    const delays: number[] = [];
    let failed = 0;
    (q as any).delayer = (failures: number) => {
      failed++;
      delays.push(failures);
      return 1;
    };
    let deliver: (msg: any) => void;
    let tag = 0;
    const nacked: any[] = [];
    const acked: any[] = [];
    q.conn = {
      createChannel: async () => ({
        on: () => {},
        prefetch: async () => {},
        ack: (msg: any) => acked.push(msg.properties?.messageId),
        nack: (msg: any) => nacked.push(msg.properties?.messageId),
        close: async () => {},
        cancel: async () => {},
        consume: async (_queue: string, cb: (msg: any) => void) => {
          deliver = cb;
          return { consumerTag: "tag-1" };
        }
      })
    } as any;
    const send = async (content: string, ...messageIds: (string | undefined)[]) => {
      const count = failed + acked.length + (messageIds.length || 1);
      for (const messageId of messageIds.length ? messageIds : [undefined]) {
        deliver({ content: Buffer.from(content), fields: { deliveryTag: ++tag }, properties: { messageId } });
      }
      await waitFor(() => failed + acked.length === count);
    };
    const consumer = q.consume(async (event: any) => {
      if (event.fail) throw new Error("induced failure");
    });
    try {
      await waitFor(() => deliver !== undefined);
      const fail = JSON.stringify({ fail: true });
      await send(fail, "a");
      await send(fail, "b");
      await send(fail, "a");
      // A message that cannot be read fails like the others
      await send("{not json", "a");
      assert.deepStrictEqual(delays.splice(0), [1, 1, 2, 3]);
      // Without an id nothing tells two deliveries of a message from two messages
      await send(fail);
      await send(fail);
      assert.deepStrictEqual(delays.splice(0), [1, 1]);
      // A success forgets the failures of the message
      await send("{}", "a");
      await send(fail, "a");
      await send(fail, "b");
      assert.deepStrictEqual(delays.splice(0), [1, 2]);
      assert.deepStrictEqual(acked, ["a"]);
      // The failures remembered are bounded: the message that failed the longest ago is forgotten
      await send(fail, ...Array.from({ length: 999 }, (_, i) => `other-${i}`));
      await send(fail, "b");
      await send(fail, "a");
      assert.deepStrictEqual(delays.slice(-2), [3, 1]);
      // Each of them was given back to the broker
      await waitFor(() => nacked.length === failed);
    } finally {
      await consumer.cancel();
      await consumer;
      q.conn = undefined;
    }
  }

  @test
  async unitEdgeCases() {
    const q = this.registerService(
      new AMQPQueue(
        "q-edge",
        new AMQPQueueParameters().load({ queue: "q", workerDelayer: { type: "linear", interval: 5 } })
      )
    ).resolve();
    assert.throws(() => (q as any).getChannel(), /AMQP service is not connected/);
    await assert.rejects(() => q.consume(async () => {}), /AMQP service is not connected/);

    let calls = 0;
    let msgHandled = false;
    let nullHandled = false;
    q.conn = {
      createChannel: async () => {
        calls++;
        if (calls <= 2) {
          throw new Error(`createChannel fail ${calls}`);
        }
        return {
          on: () => {},
          prefetch: async () => {},
          ack: () => {
            throw new Error("ack failed");
          },
          close: async () => {},
          cancel: async () => {},
          consume: async (_queue: string, cb: (msg: any) => void) => {
            cb({ content: Buffer.from(JSON.stringify({ a: 1 })), fields: { deliveryTag: 1 } });
            cb(null);
            nullHandled = true;
            return { consumerTag: "tag-1" };
          }
        };
      }
    } as any;

    const consumer = q.consume(async () => {
      msgHandled = true;
    });
    await waitFor(() => msgHandled && nullHandled, 1000);
    await this.sleep(20);
    await consumer.cancel();
    await consumer;
    q.conn = undefined;
  }

  @test
  async cancelWaitsForItsCallbacksForStopTimeoutAtMost() {
    const q = this.registerService(
      new AMQPQueue("q-stuck", new AMQPQueueParameters().load({ queue: "q", push: true }))
    ).resolve();
    const logs: string[] = [];
    q.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    let deliver: (msg: any) => void;
    let closed = false;
    q.conn = {
      createChannel: async () => ({
        on: () => {},
        prefetch: async () => {},
        ack: () => {},
        close: async () => {
          closed = true;
        },
        cancel: async () => {},
        consume: async (_queue: string, cb: (msg: any) => void) => {
          deliver = cb;
          return { consumerTag: "tag-1" };
        }
      })
    } as any;
    const parameters = useCore().getParameters();
    const stopTimeout = parameters.stopTimeout;
    try {
      parameters.stopTimeout = 30;
      // A callback that never ends kept the cancel, and so the stop of the application, from ending
      const consumer = q.consume(() => new Promise<void>(() => {}));
      await waitFor(() => deliver !== undefined);
      deliver({ content: Buffer.from("{}"), fields: { deliveryTag: 1 }, properties: {} });
      await consumer.cancel();
      await consumer;
      // The broker gives the message back with the channel
      assert.strictEqual(closed, true);
      assert.deepStrictEqual(logs, [
        "ERROR q-stuck: messages are still being processed 30ms after the consumer was cancelled (stopTimeout): it ends without them"
      ]);
    } finally {
      parameters.stopTimeout = stopTimeout;
      q.conn = undefined;
    }
  }
}
