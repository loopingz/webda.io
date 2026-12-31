import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { useCore } from "@webda/core";
import { changeParameters, getStartReads, WebdaApplicationTest } from "@webda/core/lib/test";
import AMQPPubSubService, { AMQPPubSubParameters } from "./pubsub.service.js";
import AMQPQueue, { AMQPQueueParameters } from "./queue.service.js";

/** A broker in memory: the connections opened, and what refuses to connect */
const broker = vi.hoisted(() => {
  class FakeChannel {
    closed = false;
    queues: Record<string, any> = {};
    exchanges: Record<string, { type: string; options: any }> = {};
    bindings: Record<string, string> = {};
    consumers: Record<string, { queue: string; callback: (msg: any) => void }> = {};
    acked: any[] = [];
    listeners: Record<string, (() => void)[]> = {};

    constructor(public conn: any) {}

    on(event: string, listener: () => void) {
      (this.listeners[event] ??= []).push(listener);
    }
    async prefetch() {}
    async assertQueue(queue: string, options?: any) {
      this.queues[queue] = options;
      return { queue, messageCount: 0 };
    }
    async assertExchange(exchange: string, type: string, options: any) {
      this.exchanges[exchange] = { type, options };
      return { exchange };
    }
    async bindQueue(queue: string, exchange: string) {
      this.bindings[queue] = exchange;
    }
    async consume(queue: string, callback: (msg: any) => void) {
      const consumerTag = `consumer-${Object.keys(this.consumers).length}`;
      this.consumers[consumerTag] = { queue, callback };
      return { consumerTag };
    }
    async cancel(consumerTag: string) {
      delete this.consumers[consumerTag];
    }
    ack(msg: any) {
      if (this.closed) throw new Error("Channel closed");
      this.acked.push(msg);
    }
    nack() {}
    sendToQueue(queue: string, content: Buffer) {
      this.conn.deliver(queue, content);
    }
    publish(exchange: string, _routingKey: string, content: Buffer) {
      for (const channel of this.conn.channels) {
        for (const queue in channel.bindings) {
          if (channel.bindings[queue] === exchange) this.conn.deliver(queue, content);
        }
      }
    }
    async close() {
      if (this.closed) return;
      this.closed = true;
      this.consumers = {};
      (this.listeners["close"] ?? []).forEach(listener => listener());
    }
  }
  class FakeConnection {
    closed = false;
    channels: FakeChannel[] = [];
    listeners: Record<string, ((err?: any) => void)[]> = {};

    constructor(public url: string) {}

    on(event: string, listener: (err?: any) => void) {
      (this.listeners[event] ??= []).push(listener);
    }
    /** The broker goes away: the channels then the connection are closed, as amqplib reports it */
    async lose() {
      (this.listeners["error"] ?? []).forEach(listener => listener(new Error("Connection reset")));
      await Promise.all(this.channels.map(channel => channel.close()));
      this.closed = true;
      (this.listeners["close"] ?? []).forEach(listener => listener(new Error("Connection reset")));
    }

    async createChannel() {
      if (broker.brokenChannels > 0) {
        broker.brokenChannels--;
        throw new Error("Channel refused");
      }
      const channel = new FakeChannel(this);
      this.channels.push(channel);
      return channel;
    }
    deliver(queue: string, content: Buffer) {
      for (const channel of this.channels) {
        for (const consumer of Object.values(channel.consumers)) {
          if (consumer.queue === queue) consumer.callback({ content, fields: { deliveryTag: 1 }, properties: {} });
        }
      }
    }
    async close() {
      this.closed = true;
      await Promise.all(this.channels.map(channel => channel.close()));
      (this.listeners["close"] ?? []).forEach(listener => listener());
    }
  }
  return {
    connections: [] as FakeConnection[],
    /** Connections to refuse before accepting one again */
    refused: 0,
    /** Channels to refuse before opening one again */
    brokenChannels: 0,
    /** What the next connection waits for: it is refused when this is */
    gate: undefined as Promise<void> | undefined,
    async connect(url: string) {
      const gate = this.gate;
      this.gate = undefined;
      await gate;
      if (this.refused > 0) {
        this.refused--;
        throw new Error(`connect ECONNREFUSED ${url}`);
      }
      if (url.includes("down")) throw new Error(`connect ECONNREFUSED ${url}`);
      const conn = new FakeConnection(url);
      this.connections.push(conn);
      return conn;
    }
  };
});

vi.mock("amqplib", () => ({ connect: (url: string) => broker.connect(url) }));

/**
 * Let the consumers subscribe, and the messages be processed
 */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 20));
}

@suite
class AmqpParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Queue: { type: "Webda/AMQPQueue", url: "amqp://one", queue: "jobs" },
        PubSub: { type: "Webda/AMQPPubSub", url: "amqp://one", channel: "events" }
      }
    };
  }

  /** @override */
  async tweakApp(app: any) {
    await super.tweakApp(app);
    (AMQPQueue as any).createConfiguration = (params: any) => new AMQPQueueParameters().load(params);
    (AMQPPubSubService as any).createConfiguration = (params: any) => new AMQPPubSubParameters().load(params);
    app.addModda("Webda/AMQPQueue", AMQPQueue).addModda("Webda/AMQPPubSub", AMQPPubSubService);
  }

  /**
   * A parameter that a service starts to read outside a `parameters.with()` callback has to be listed here, or to be
   * read in one
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("Queue"), []);
    assert.deepStrictEqual(getStartReads("PubSub"), []);
  }

  @test
  async queueReconnectsWithItsConsumers() {
    const queue = useCore().getServices()["Queue"] as AMQPQueue;
    const first: any = queue.conn;
    assert.strictEqual(first.url, "amqp://one");
    const received: any[] = [];
    const consumer = queue.consume(async msg => {
      received.push(msg);
    });
    try {
      await settle();
      await queue.sendMessage({ on: "one" });
      await settle();
      assert.deepStrictEqual(
        await changeParameters({ Queue: { url: "amqp://two", queue: "tasks", queueOptions: { durable: true } } }),
        []
      );
      const second: any = queue.conn;
      assert.strictEqual(second.url, "amqp://two");
      assert.strictEqual(first.closed, true);
      assert.ok(first.channels.every((channel: any) => channel.closed));
      assert.strictEqual(queue.channel, second.channels[0]);
      assert.deepStrictEqual(second.channels[0].queues, { tasks: { durable: true } });
      await settle();
      assert.deepStrictEqual(
        second.channels.flatMap((channel: any) => Object.values(channel.consumers).map((c: any) => c.queue)),
        ["tasks"]
      );
      await queue.sendMessage({ on: "two" });
      await settle();
      assert.deepStrictEqual(received, [{ on: "one" }, { on: "two" }]);

      const logs = await changeParameters({ Queue: { url: "amqp://down" } });
      assert.deepStrictEqual(logs, [
        "ERROR Queue refuses its new parameters and keeps the former ones: connect ECONNREFUSED amqp://down"
      ]);
      assert.strictEqual(second.closed, true);
      const third: any = queue.conn;
      assert.notStrictEqual(third, second);
      assert.strictEqual(third.url, "amqp://two");
      assert.strictEqual(third.closed, false);
      await settle();
      await queue.sendMessage({ on: "three" });
      await settle();
      assert.deepStrictEqual(received[2], { on: "three" });
      assert.deepStrictEqual(await changeParameters({}), []);
      assert.strictEqual(third.closed, true);
    } finally {
      await consumer.cancel();
      await consumer;
    }
    assert.strictEqual(queue["consumers"].size, 0);
    assert.deepStrictEqual(
      broker.connections.filter(conn => !conn.closed).map(conn => conn.url),
      ["amqp://one", "amqp://one"]
    );
  }

  @test
  async aLostConnectionIsOpenedAgain() {
    const queue = useCore().getServices()["Queue"] as AMQPQueue;
    const pubsub = useCore().getServices()["PubSub"] as AMQPPubSubService;
    const received: any[] = [];
    const worker = queue.consume(async msg => {
      received.push(msg);
    });
    let listener: any;
    await new Promise<void>(resolve => {
      listener = pubsub.consume(
        async msg => {
          received.push(msg);
        },
        undefined,
        resolve
      );
    });
    const listening = listener.catch((err: any) => err);
    try {
      await settle();
      for (const service of [queue, pubsub] as any[]) {
        const lost = service.conn;
        // 500ms, doubled each time, 30s at most
        assert.deepStrictEqual(
          [1, 2, 20].map(attempt => service.reconnectDelay(attempt)),
          [500, 1000, 30000]
        );
        service.reconnectDelay = () => 5;
        // The first attempts fail: the broker is still restarting
        broker.refused = 2;
        broker.brokenChannels = 1;
        await lost.lose();
        assert.strictEqual(service.conn, undefined);
        assert.throws(() => service.getChannel(), /AMQP service is not connected/);
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.ok(service.conn && service.conn !== lost && !service.conn.closed, service.getName());
        assert.strictEqual(service.channel, service.conn.channels[0]);
      }
      await settle();
      await queue.sendMessage({ on: "new connection" });
      await pubsub.sendMessage("again");
      await settle();
      assert.deepStrictEqual(received, [{ on: "new connection" }, "again"]);
      // New parameters while a lost connection is being opened again: the former one is given up
      for (const service of [queue, pubsub] as any[]) {
        for (const [refused, url] of [
          [false, "amqp://three"],
          [true, "amqp://four"]
        ] as const) {
          let open: (err?: Error) => void;
          broker.gate = new Promise<void>((resolve, reject) => (open = err => (err ? reject(err) : resolve())));
          const lost = service.conn;
          lost.closed = true;
          lost.listeners["close"].forEach((listener: any) => listener());
          // The lost connection is being opened again
          await settle();
          assert.strictEqual(broker.gate, undefined);
          assert.deepStrictEqual(await changeParameters({ [service.getName()]: { url } }), []);
          const current = service.conn;
          assert.strictEqual(current.url, url);
          open!(refused ? new Error("connect ECONNREFUSED") : undefined);
          await settle();
          // Neither kept nor tried again
          assert.strictEqual(service.conn, current);
          assert.deepStrictEqual(
            broker.connections.filter(conn => !conn.closed && conn !== queue.conn && conn !== pubsub.conn),
            []
          );
        }
      }
      assert.deepStrictEqual(await changeParameters({}), []);
      // Closed by the service: not opened again
      const last: any = queue.conn;
      await queue.stop();
      await settle();
      assert.strictEqual(queue.conn, undefined);
      assert.strictEqual(last.closed, true);
      await queue.init();
    } finally {
      await worker.cancel();
      await worker;
      await listener.cancel();
      await listening;
    }
  }

  @test
  async pubSubReconnectsWithItsConsumers() {
    const pubsub = useCore().getServices()["PubSub"] as AMQPPubSubService;
    const first: any = pubsub.conn;
    assert.deepStrictEqual(first.channels[0].exchanges, { events: { type: "fanout", options: {} } });
    const received: any[] = [];
    let consumer: any;
    await new Promise<void>(resolve => {
      consumer = pubsub.consume(
        async msg => {
          received.push(msg);
        },
        undefined,
        resolve
      );
    });
    const done = consumer.catch((err: any) => err);
    await pubsub.sendMessage("one");
    await settle();
    assert.deepStrictEqual(
      await changeParameters({
        PubSub: { url: "amqp://two", channel: "news", exchange: { type: "topic", durable: false } }
      }),
      []
    );
    const second: any = pubsub.conn;
    assert.strictEqual(second.url, "amqp://two");
    assert.strictEqual(first.closed, true);
    assert.deepStrictEqual(first.channels[0].consumers, {});
    assert.strictEqual(pubsub.channel, second.channels[0]);
    assert.deepStrictEqual(second.channels[0].exchanges, { news: { type: "topic", options: { durable: false } } });
    await settle();
    assert.deepStrictEqual(Object.values(second.channels[0].bindings), ["news"]);
    await pubsub.sendMessage("two");
    await settle();
    assert.deepStrictEqual(received, ["one", "two"]);
    assert.strictEqual(second.channels[0].acked.length, 1);

    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(second.closed, true);
    assert.strictEqual((pubsub.conn as any).url, "amqp://one");
    await consumer.cancel();
    await done;
    assert.strictEqual(pubsub["consumers"].size, 0);
  }
}
