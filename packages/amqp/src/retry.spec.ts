import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import * as assert from "assert";
import { AMQPPubSubParameters, AMQPPubSubService } from "./pubsub.service.js";
import { AMQPQueue, AMQPQueueParameters } from "./queue.service.js";

/**
 * Check that a service released its connection before it opens another one
 * @param service - the service
 */
function checkReleased(service: any) {
  assert.strictEqual(service.link, undefined);
  assert.strictEqual(service.closed, 1);
}

/** A queue whose broker opened the connection, then refused the channel */
class RetriedQueue extends AMQPQueue {
  closed = 0;
  link: any = { stop: () => {}, close: async () => this.closed++ };

  /** @override */
  async init(): Promise<this> {
    checkReleased(this);
    return this;
  }
}

/** The same for a pub/sub */
class RetriedPubSub extends AMQPPubSubService {
  closed = 0;
  link: any = { stop: () => {}, close: async () => this.closed++ };

  /** @override */
  async init(): Promise<this> {
    checkReleased(this);
    return this;
  }
}

/** The services initialized again */
@suite
class AMQPRetryTest extends WebdaApplicationTest {
  @test
  async releasesWhatAFailedInitOpened() {
    const queue = new RetriedQueue("Queue", new AMQPQueueParameters().load({ queue: "retried" }));
    assert.strictEqual(await queue.retryInit(), queue);
    const pubsub = new RetriedPubSub("PubSub", new AMQPPubSubParameters().load({ channel: "retried" }));
    assert.strictEqual(await pubsub.retryInit(), pubsub);
  }

  @test
  async theDelayOfAFailedMessageHasAMaximum() {
    const delays = (params: any) => {
      const queue: any = this.registerService(
        new AMQPQueue("Capped", new AMQPQueueParameters().load({ queue: "capped", ...params }))
      ).resolve();
      return [1, 2, 9, 10, 30].map(failures => queue.retryDelay(failures));
    };
    // 1s doubled at each failure by default: it would be 6 days after 20 failures
    assert.deepStrictEqual(delays({}), [1000, 2000, 256000, 300000, 300000]);
    assert.deepStrictEqual(delays({ maxRetryDelay: 1500 }), [1000, 1500, 1500, 1500, 1500]);
    assert.deepStrictEqual(
      delays({ workerDelayer: { type: "linear", interval: 50 }, maxRetryDelay: 1500 }),
      [50, 50, 50, 50, 50]
    );

    // A message that keeps failing in a consumer is requeued after that delay
    const queue: any = this.registerService(
      new AMQPQueue("Requeued", new AMQPQueueParameters().load({ queue: "requeued", maxRetryDelay: 5 }))
    ).resolve();
    queue.log = () => {};
    let deliver: (msg: any) => void;
    const nacked: number[] = [];
    queue.conn = {
      createChannel: async () => ({
        on: () => {},
        prefetch: async () => {},
        nack: (msg: any) => nacked.push(msg.fields.deliveryTag),
        close: async () => {},
        cancel: async () => {},
        consume: async (_queue: string, callback: (msg: any) => void) => {
          deliver = callback;
          return { consumerTag: "tag" };
        }
      })
    };
    const consumer = queue.consume(async () => {
      throw new Error("always fails");
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      for (let deliveryTag = 1; deliveryTag <= 12; deliveryTag++) {
        deliver!({ content: Buffer.from("{}"), fields: { deliveryTag }, properties: { messageId: "poison" } });
      }
      // The twelfth failure would wait 34 minutes
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.strictEqual(nacked.length, 12);
    } finally {
      await consumer.cancel();
      queue.conn = undefined;
    }
  }
}
