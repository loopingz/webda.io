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
}
