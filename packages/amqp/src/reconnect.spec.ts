import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import * as assert from "assert";
import { randomUUID } from "node:crypto";
import * as net from "node:net";
import { AMQPPubSubParameters, AMQPPubSubService } from "./pubsub.service.js";
import { AMQPQueue, AMQPQueueParameters } from "./queue.service.js";

/**
 * The RabbitMQ of the CI (see .github/workflows/ci.yml)
 */
const URL = "amqp://localhost:5672";

/**
 * Tell whether a broker listens
 * @returns true when the port answers
 */
async function brokerIsReachable(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: "localhost", port: 5672 });
    const done = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * Wait for a condition
 * @param predicate - the condition
 * @param what - what is waited for, for the error
 * @param timeoutMs - how long
 */
async function waitFor(predicate: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/**
 * Cut the connection of a service as a reset of the network does: the broker is not told
 * @param service - the service
 */
function cut(service: { conn?: any }): void {
  service.conn.connection.stream.destroy(new Error("read ECONNRESET"));
}

/** A queue that opens its connection again without the default delays */
class FastQueue extends AMQPQueue {
  /** @override */
  protected reconnectDelay(): number {
    return 50;
  }
}

/** The same for a pub/sub */
class FastPubSub extends AMQPPubSubService {
  /** @override */
  protected reconnectDelay(): number {
    return 50;
  }
}

/**
 * The reconnection against a real broker: the other specs of it run on a fake of the client library
 */
@suite
class AMQPReconnectTest extends WebdaApplicationTest {
  opened: { stop: () => Promise<void> }[] = [];
  reachable: boolean;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.reachable = await brokerIsReachable();
    if (!this.reachable) {
      this.log("WARN", `No AMQP broker on ${URL}: the reconnection is not checked`);
    }
  }

  /** @override */
  async afterEach() {
    for (const service of this.opened.splice(0)) {
      await service.stop();
    }
  }

  /**
   * Create a queue of its own on the broker
   * @param params - extra parameters
   * @returns the queue and its logs
   */
  async makeQueue(params: any = {}): Promise<{ queue: FastQueue; logs: string[] }> {
    const queue = await this.registerService(
      new FastQueue(
        `Reconnect-${randomUUID()}`,
        new AMQPQueueParameters().load({
          url: URL,
          queue: `webda-test-reconnect-${randomUUID()}`,
          workerDelayer: { type: "linear", interval: 50 },
          idleDelayer: { type: "linear", interval: 20 },
          ...params
        })
      )
    )
      .resolve()
      .init();
    // An auto-delete queue would go with its consumer when the connection is lost
    this.opened.push({
      stop: async () => {
        await queue.channel?.deleteQueue(queue.getParameters().queue).catch(() => {});
        await queue.stop();
      }
    });
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    return { queue, logs };
  }

  @test
  async aConsumerResumesAfterTheConnectionIsLost() {
    if (!this.reachable) return;
    for (const push of [true, false]) {
      const { queue, logs } = await this.makeQueue({ push });
      const received: string[] = [];
      let release: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      const consumer = queue.consume(async (event: any) => {
        received.push(event.id);
        // In progress when the connection is lost
        if (event.id === "held" && received.filter(id => id === "held").length === 1) await held;
      });
      try {
        await queue.sendMessage({ id: "before" });
        await waitFor(() => received.includes("before"), `the first message, push ${push}`);
        await queue.sendMessage({ id: "held" });
        await waitFor(() => received.includes("held"), `the message in progress, push ${push}`);

        const lost = queue.conn;
        cut(queue);
        await waitFor(() => queue.conn !== lost, "the loss of the connection");
        await waitFor(() => queue.conn !== undefined && queue.channel !== undefined, "the reconnection");
        assert.ok(logs.includes("WARN AMQP connection lost: reconnecting"), logs.join("\n"));

        // The message that could not be acknowledged on the lost connection is delivered again
        release!();
        await waitFor(
          () => received.filter(id => id === "held").length === 2,
          `the message in progress is delivered again, push ${push}`
        );
        // The same consumer gets the messages sent on the new connection
        await queue.sendMessage({ id: "after" });
        await waitFor(() => received.includes("after"), `a message after the reconnection, push ${push}`);
        assert.strictEqual(await queue.size(), 0);
        assert.deepStrictEqual([...received].sort(), ["after", "before", "held", "held"]);
      } finally {
        release!();
        await consumer.cancel();
        await consumer;
      }
    }
  }

  @test
  async aSendOnALostConnectionIsRejected() {
    if (!this.reachable) return;
    const { queue } = await this.makeQueue({ push: false });
    await queue.sendMessage({ id: 1 });
    const lost = queue.conn;
    cut(queue);
    // Not confirmed by the broker: the caller knows the message may be lost, the promise does not stay pending
    await assert.rejects(() => queue.sendMessage({ id: 2 }));
    await waitFor(() => queue.conn !== lost, "the loss of the connection");
    if (!queue.conn) {
      await assert.rejects(() => queue.sendMessage({ id: 3 }), /AMQP service is not connected/);
    }
    await waitFor(() => queue.conn !== undefined && queue.channel !== undefined, "the reconnection");
    await queue.sendMessage({ id: 4 });
    // Only what was confirmed is in the queue
    const ids: number[] = [];
    for (let i = 0; i < 100 && ids.length < 2; i++) {
      for (const message of await queue.receiveMessage<{ id: number }>()) {
        ids.push(message.Message.id);
        await queue.deleteMessage(message.ReceiptHandle);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepStrictEqual(ids.sort(), [1, 4]);
    assert.deepStrictEqual(await queue.receiveMessage(), []);
  }

  @test
  async aSubscriberResumesAfterTheConnectionIsLost() {
    if (!this.reachable) return;
    const pubsub = await this.registerService(
      new FastPubSub(
        `Reconnect-${randomUUID()}`,
        new AMQPPubSubParameters().load({ url: URL, channel: `webda-test-reconnect-${randomUUID()}` })
      )
    )
      .resolve()
      .init();
    this.opened.push(pubsub);
    pubsub.log = (() => {}) as any;
    const received: string[] = [];
    let subscribed = 0;
    const consumer = pubsub.consume(
      async (event: any) => {
        received.push(event.id);
      },
      undefined,
      () => subscribed++
    );
    consumer.catch(() => {});
    try {
      await waitFor(() => subscribed === 1, "the subscription");
      await pubsub.sendMessage({ id: "before" });
      await waitFor(() => received.includes("before"), "the first message");
      const lost = pubsub.conn;
      cut(pubsub);
      await waitFor(() => pubsub.conn !== lost, "the loss of the connection");
      await waitFor(() => pubsub.conn !== undefined && pubsub.channel !== undefined, "the reconnection");
      // Sent again until the subscription is bound on the new connection: a fan-out does not keep a message
      await waitFor(() => {
        if (pubsub.channel) pubsub.sendMessage({ id: "after" }).catch(() => {});
        return received.includes("after");
      }, "a message after the reconnection");
    } finally {
      await consumer.cancel();
    }
  }
}
