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
    confirm = false;
    tags = 0;
    queues: Record<string, any> = {};
    exchanges: Record<string, { type: string; options: any }> = {};
    bindings: Record<string, string> = {};
    consumers: Record<string, { queue: string; callback: (msg: any) => void }> = {};
    acked: any[] = [];
    nacked: any[] = [];
    published: any[] = [];
    listeners: Record<string, ((err?: any) => void)[]> = {};

    constructor(public conn: any) {}

    on(event: string, listener: (err?: any) => void) {
      (this.listeners[event] ??= []).push(listener);
    }
    /** The broker closes the channel on an error, and keeps the connection */
    fail(message: string) {
      (this.listeners["error"] ?? []).forEach(listener => listener(new Error(message)));
      this.closed = true;
      this.consumers = {};
      (this.listeners["close"] ?? []).forEach(listener => listener());
    }
    async prefetch() {
      if (broker.brokenPrefetches > 0) {
        broker.brokenPrefetches--;
        throw new Error("Prefetch refused");
      }
    }
    async assertQueue(queue: string, options?: any) {
      if (broker.refusedDeclarations > 0) {
        broker.refusedDeclarations--;
        this.fail("PRECONDITION_FAILED");
        throw new Error("PRECONDITION_FAILED");
      }
      queue ||= `amq.gen-${++broker.generated}`;
      this.queues[queue] = options;
      broker.declared.push(queue);
      return { queue, messageCount: 0 };
    }
    async checkQueue(queue: string) {
      if (!broker.declared.includes(queue)) {
        this.fail(`NOT_FOUND - no queue '${queue}'`);
        throw new Error("NOT_FOUND");
      }
      return { queue, messageCount: (broker.stored[queue] ?? []).length };
    }
    async assertExchange(exchange: string, type: string, options: any) {
      this.exchanges[exchange] = { type, options };
      return { exchange };
    }
    async bindQueue(queue: string, exchange: string) {
      if (broker.brokenBindings > 0) {
        broker.brokenBindings--;
        throw new Error("Binding refused");
      }
      this.bindings[queue] = exchange;
    }
    async consume(queue: string, callback: (msg: any) => void) {
      const gate = broker.consumeGate;
      broker.consumeGate = undefined;
      await gate;
      if (broker.refusedConsumes > 0) {
        broker.refusedConsumes--;
        // A refused subscription closes the channel, then rejects
        this.fail("NOT_FOUND");
        throw new Error("NOT_FOUND");
      }
      const consumerTag = `consumer-${Object.keys(this.consumers).length}`;
      this.consumers[consumerTag] = { queue, callback };
      return { consumerTag };
    }
    async cancel(consumerTag: string) {
      delete this.consumers[consumerTag];
    }
    async get(queue: string) {
      const content = (broker.stored[queue] ?? []).shift();
      return content ? { content, fields: { deliveryTag: ++this.tags }, properties: {} } : false;
    }
    ack(msg: any) {
      if (this.closed) throw new Error("Channel closed");
      this.acked.push(msg);
    }
    nack(msg: any) {
      if (this.closed) throw new Error("Channel closed");
      this.nacked.push(msg);
    }
    /** Take a message: confirmed at once in confirm mode, unless the broker refuses it */
    take(options: any, confirmed: ((err?: any) => void) | undefined, deliver: () => void) {
      if (this.closed) throw new Error("Channel closed");
      this.published.push({ options, confirmed: !!confirmed });
      if (this.confirm && broker.nacks > 0) {
        broker.nacks--;
        confirmed?.(new Error("message nacked"));
        return false;
      }
      deliver();
      confirmed?.(null);
      return true;
    }
    sendToQueue(queue: string, content: Buffer, options?: any, confirmed?: (err?: any) => void) {
      return this.take(options, confirmed, () => this.conn.deliver(queue, content));
    }
    publish(exchange: string, _routingKey: string, content: Buffer, options?: any, confirmed?: (err?: any) => void) {
      return this.take(options, confirmed, () => {
        for (const conn of broker.connections) {
          for (const channel of conn.channels) {
            for (const queue in channel.bindings) {
              if (channel.bindings[queue] === exchange) conn.deliver(queue, content);
            }
          }
        }
      });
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
      const gate = broker.channelGate;
      broker.channelGate = undefined;
      await gate;
      if (this.closed) throw new Error("Connection closed");
      if (broker.brokenChannels > 0) {
        broker.brokenChannels--;
        throw new Error("Channel refused");
      }
      const channel = new FakeChannel(this);
      this.channels.push(channel);
      return channel;
    }
    async createConfirmChannel() {
      const channel = await this.createChannel();
      channel.confirm = true;
      return channel;
    }
    /** Deliver to a consumer of the queue, or keep the message until it is read */
    deliver(queue: string, content: Buffer) {
      for (const channel of this.channels) {
        for (const consumer of Object.values(channel.consumers)) {
          if (consumer.queue === queue) {
            consumer.callback({ content, fields: { deliveryTag: ++channel.tags }, properties: {} });
            return;
          }
        }
      }
      (broker.stored[queue] ??= []).push(content);
    }
    async close() {
      this.closed = true;
      await Promise.all(this.channels.map(channel => channel.close()));
      (this.listeners["close"] ?? []).forEach(listener => listener());
    }
  }
  return {
    connections: [] as FakeConnection[],
    /** Queues declared */
    declared: [] as string[],
    /** Names given to the queues declared without one */
    generated: 0,
    /** Messages waiting in a queue without consumer */
    stored: {} as Record<string, Buffer[]>,
    /** Connections to refuse before accepting one again */
    refused: 0,
    /** Channels to refuse before opening one again */
    brokenChannels: 0,
    /** Subscriptions to refuse before accepting one again */
    refusedConsumes: 0,
    /** Queue declarations to refuse before accepting one again */
    refusedDeclarations: 0,
    /** Prefetches to refuse, without closing the channel */
    brokenPrefetches: 0,
    /** Bindings to refuse, without closing the channel */
    brokenBindings: 0,
    /** Publications to refuse before confirming one again */
    nacks: 0,
    /** What the next connection waits for: it is refused when this is */
    gate: undefined as Promise<void> | undefined,
    /** What the next channel waits for */
    channelGate: undefined as Promise<void> | undefined,
    /** What the next subscription waits for */
    consumeGate: undefined as Promise<void> | undefined,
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

/**
 * Wait for the attempts that follow a failure
 * @param ms - how long
 */
async function wait(ms: number = 80): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Hold what the broker does next
 * @param name - what is held
 * @returns what lets it go
 */
function hold(name: "channelGate" | "consumeGate"): () => void {
  let open: () => void;
  broker[name] = new Promise<void>(resolve => (open = resolve));
  return () => open();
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
        // One for the channel that is opened again before the connection is known to be lost
        broker.brokenChannels = 2;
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

  /**
   * The services, with short delays between two attempts
   * @returns the queue and the pub/sub
   */
  services(): { queue: AMQPQueue; pubsub: AMQPPubSubService; both: any[] } {
    const queue = useCore().getServices()["Queue"] as AMQPQueue;
    const pubsub = useCore().getServices()["PubSub"] as AMQPPubSubService;
    for (const service of [queue, pubsub] as any[]) {
      service.reconnectDelay = () => 5;
    }
    return { queue, pubsub, both: [queue, pubsub] };
  }

  /**
   * Subscribe to a pub/sub
   * @param pubsub - the service
   * @param callback - what receives the messages
   * @returns the consumer once bound, and its end
   */
  async listen(
    pubsub: AMQPPubSubService,
    callback: (msg: any) => Promise<void>
  ): Promise<{ consumer: any; done: Promise<any> }> {
    let consumer: any;
    await new Promise<void>(resolve => {
      consumer = pubsub.consume(callback, undefined, resolve);
    });
    return { consumer, done: consumer.catch((err: any) => err) };
  }

  @test
  async publicationsAreConfirmedAndPersistent() {
    const { both, queue } = this.services();
    // A queue gives each message an id
    const published = (channel: any) =>
      channel.published.map(({ options: { messageId, ...options }, confirmed }: any) => {
        assert.strictEqual(typeof messageId, channel === queue.channel ? "string" : "undefined");
        return { options, confirmed };
      });
    try {
      for (const service of both) {
        const channel = service.channel;
        assert.strictEqual(channel.confirm, true, service.getName());
        await service.sendMessage({ kept: true });
        assert.deepStrictEqual(published(channel), [{ options: { persistent: true }, confirmed: true }]);
        // Refused by the broker: the sender is told
        broker.nacks = 1;
        await assert.rejects(() => service.sendMessage({ kept: false }), /message nacked/);
        // Closed before the confirmation
        channel.closed = true;
        await assert.rejects(() => service.sendMessage({ kept: false }), /Channel closed/);
        channel.closed = false;
        assert.deepStrictEqual(
          await changeParameters({ [service.getName()]: { confirm: false, persistent: false } }),
          []
        );
        assert.strictEqual(service.channel.confirm, false);
        await service.sendMessage({ kept: "maybe" });
        assert.deepStrictEqual(published(service.channel), [{ options: { persistent: false }, confirmed: false }]);
        assert.deepStrictEqual(await changeParameters({}), []);
      }
    } finally {
      broker.stored = {};
    }
  }

  @test
  async aReceiptDoesNotOutliveItsChannel() {
    assert.deepStrictEqual(await changeParameters({ Queue: { push: false } }), []);
    const { queue } = this.services();
    try {
      await queue.sendMessage({ n: 1 });
      await queue.sendMessage({ n: 2 });
      const [first] = await queue.receiveMessage();
      const [second] = await queue.receiveMessage();
      assert.deepStrictEqual(await queue.receiveMessage(), []);
      const lost: any = queue.channel;
      await queue.deleteMessage(first.ReceiptHandle);
      assert.deepStrictEqual(lost.acked, [first.ReceiptHandle]);
      await (queue.conn as any).lose();
      await wait();
      // Another message has the same delivery tag on the new channel
      await queue.sendMessage({ n: 3 });
      await queue.sendMessage({ n: 4 });
      await queue.receiveMessage();
      const [other] = await queue.receiveMessage();
      const tag = (receipt: any) => receipt.ReceiptHandle.fields.deliveryTag;
      assert.strictEqual(tag(other), tag(second));
      await assert.rejects(
        () => queue.deleteMessage(second.ReceiptHandle),
        (err: any) => err.code === "AMQP_RECEIPT_EXPIRED"
      );
      // Neither is a receipt that this queue never gave
      await assert.rejects(
        () => queue.deleteMessage(<any>{ fields: { deliveryTag: 2 } }),
        /not received on the current AMQP channel/
      );
      const current: any = queue.channel;
      assert.deepStrictEqual(current.acked, []);
      await queue.deleteMessage(other.ReceiptHandle);
      assert.deepStrictEqual(current.acked, [other.ReceiptHandle]);
      // Acknowledged once
      await assert.rejects(() => queue.deleteMessage(other.ReceiptHandle), /not received on the current AMQP channel/);
    } finally {
      broker.stored = {};
      assert.deepStrictEqual(await changeParameters({}), []);
    }
  }

  @test
  async aFailedPolledMessageIsGivenBack() {
    assert.deepStrictEqual(
      await changeParameters({
        Queue: { push: false, workerDelayer: { type: "linear", interval: 10 }, maxConsumers: 1 }
      }),
      []
    );
    const { queue } = this.services();
    const channel: any = queue.channel;
    await queue.sendMessage({ poison: true });
    const worker = queue.consume(async () => {
      throw new Error("induced failure");
    });
    const done = worker.catch(() => {});
    try {
      await wait(150);
      assert.strictEqual(channel.nacked.length, 1);
      assert.deepStrictEqual(channel.acked, []);
      // Nothing to give back once the channel is gone: the broker took the message back with it
      const receipt = { ReceiptHandle: <any>{ fields: { deliveryTag: 7 } }, Message: {} };
      queue["receipts"].set(receipt.ReceiptHandle, <any>{});
      await queue["messageFailed"](receipt);
      await wait(40);
      assert.strictEqual(channel.nacked.length, 1);
    } finally {
      await worker.cancel();
      await done;
      broker.stored = {};
      assert.deepStrictEqual(await changeParameters({}), []);
    }
  }

  @test
  async sizeDeclaresNothing() {
    assert.deepStrictEqual(await changeParameters({ Queue: { queueOptions: { durable: false } } }), []);
    const { queue, pubsub } = this.services();
    const channel: any = queue.channel;
    let count = broker.declared.length;
    assert.strictEqual(await queue.size(), 0);
    assert.deepStrictEqual(channel.queues, { jobs: { durable: false } });
    assert.strictEqual(channel.closed, false);
    // Without a subscription there is nothing to read
    assert.strictEqual(await pubsub.size(), 0);
    assert.strictEqual(broker.declared.length, count);
    const first = await this.listen(pubsub, async () => {});
    const second = await this.listen(pubsub, async () => {});
    try {
      count = broker.declared.length;
      assert.strictEqual(pubsub["subscriptions"].size, 2);
      assert.strictEqual(await pubsub.size(), 0);
      assert.strictEqual(await pubsub.size(), 0);
      assert.strictEqual(broker.declared.length, count);
      assert.strictEqual((pubsub.channel as any).closed, false);
    } finally {
      await first.consumer.cancel();
      await second.consumer.cancel();
      await Promise.all([first.done, second.done]);
    }
    assert.strictEqual(pubsub["subscriptions"].size, 0);
    // A queue deleted on the broker closes the channel: it is opened again, with the queue
    broker.declared = broker.declared.filter(name => name !== "jobs");
    await assert.rejects(() => queue.size(), /NOT_FOUND/);
    assert.strictEqual(channel.closed, true);
    await settle();
    assert.notStrictEqual(queue.channel, channel);
    assert.strictEqual(await queue.size(), 0);
    assert.deepStrictEqual(await changeParameters({}), []);
  }

  @test
  async aClosedChannelIsOpenedAgain() {
    const { queue, pubsub, both } = this.services();
    const received: any[] = [];
    const worker = queue.consume(async msg => {
      received.push(msg);
    });
    let missed = 0;
    const onMissed = () => {
      missed++;
    };
    pubsub.on("PubSub.MessagesMissed", onMissed);
    const listener = await this.listen(pubsub, async msg => {
      received.push(msg);
    });
    try {
      await settle();
      for (const service of both) {
        const conn = service.conn;
        const closed = service.channel;
        // The first new channels are refused, or what the service declares on them
        if (service === queue) {
          broker.refusedDeclarations = 2;
        } else {
          broker.brokenChannels = 2;
        }
        closed.fail("PRECONDITION_FAILED - inequivalent arg 'durable'");
        assert.strictEqual(service.channel, undefined);
        assert.strictEqual(service.conn, conn);
        assert.strictEqual(pubsub.isConnected(), service === queue);
        await wait();
        assert.ok(service.channel && service.channel !== closed && !service.channel.closed, service.getName());
        assert.strictEqual(service.conn, conn);
        assert.strictEqual(conn.closed, false);
      }
      assert.strictEqual(pubsub.isConnected(), true);
      // The consumer of the queue has its own channel and stayed; the subscription was made again
      assert.strictEqual(missed, 1);
      await queue.sendMessage({ on: "new channel" });
      await pubsub.sendMessage("again");
      await settle();
      assert.deepStrictEqual(received, [{ on: "new channel" }, "again"]);

      // The connection is lost while its channel is opened again: only the connection is opened again
      for (const service of both) {
        const open = hold("channelGate");
        const conn = service.conn;
        const connections = broker.connections.length;
        service.channel.fail("closed by the broker");
        await conn.lose();
        open();
        await wait();
        assert.strictEqual(broker.connections.length, connections + 1);
        assert.ok(service.channel && !service.channel.closed, service.getName());
        assert.strictEqual(service.conn.channels[0], service.channel);
      }
      await settle();
      await queue.sendMessage({ on: "new connection" });
      await pubsub.sendMessage("once more");
      await settle();
      assert.deepStrictEqual(received.slice(2), [{ on: "new connection" }, "once more"]);
    } finally {
      pubsub.off("PubSub.MessagesMissed", onMissed);
      await worker.cancel();
      await worker;
      await listener.consumer.cancel();
      await listener.done;
    }
  }

  @test
  async aChannelOpenedForAStoppedServiceIsClosed() {
    const { both } = this.services();
    for (const service of both) {
      const open = hold("channelGate");
      const conn = service.conn;
      const count = conn.channels.length;
      service.channel.fail("closed by the broker");
      service.link.stop();
      open();
      await settle();
      assert.strictEqual(service.channel, undefined);
      assert.strictEqual(conn.channels.length, count + 1);
      assert.strictEqual(conn.channels[count].closed, true);
      await service.stop();
      assert.strictEqual(conn.closed, true);
      await service.init();
    }
  }

  @test
  async aRefusedSubscriptionIsTriedOnceAtATime() {
    assert.deepStrictEqual(await changeParameters({ Queue: { workerDelayer: { type: "linear", interval: 5 } } }), []);
    const { queue } = this.services();
    const conn: any = queue.conn;
    const received: any[] = [];
    const consumers = () =>
      (queue.conn as any).channels.flatMap((channel: any) => Object.values(channel.consumers)).length;
    // Three refusals close the channel, one leaves it open
    broker.refusedConsumes = 3;
    broker.brokenPrefetches = 1;
    const worker = queue.consume(async msg => {
      received.push(msg);
    });
    try {
      await wait(200);
      // The main channel, the four refused ones and the one that consumes
      assert.strictEqual(conn.channels.length, 6);
      assert.deepStrictEqual(
        conn.channels.map((channel: any) => channel.closed),
        [false, true, true, true, true, false]
      );
      assert.strictEqual(consumers(), 1);

      // A subscription accepted after the consumer left its connection is given up
      const open = hold("consumeGate");
      conn.channels[5].fail("closed by the broker");
      await wait(40);
      assert.strictEqual(conn.channels.length, 7);
      await conn.lose();
      await wait();
      open();
      await settle();
      assert.strictEqual(conn.channels[6].closed, true);
      assert.strictEqual(consumers(), 1);

      // So is a channel refused after the consumer left its connection
      const second: any = queue.conn;
      const openChannel = hold("channelGate");
      second.channels[1].fail("closed by the broker");
      await wait(40);
      await second.lose();
      await wait();
      openChannel();
      await wait();
      assert.strictEqual(consumers(), 1);
      await queue.sendMessage({ still: "consumed" });
      await settle();
      assert.deepStrictEqual(received, [{ still: "consumed" }]);
    } finally {
      await worker.cancel();
      await worker;
      assert.deepStrictEqual(await changeParameters({}), []);
    }
  }

  @test
  async stopGivesUpAReconnection() {
    const { queue, pubsub, both } = this.services();
    const worker = queue.consume(async () => {});
    const listener = await this.listen(pubsub, async () => {});
    await settle();
    try {
      for (const service of both) {
        // The broker is down
        broker.refused = 1000;
        await service.conn.lose();
        await wait(40);
        assert.strictEqual(service.conn, undefined);
        await service.stop();
        const connections = broker.connections.length;
        const refused = broker.refused;
        broker.refused = 0;
        await wait();
        // No attempt after the stop, and nothing opened when the broker is back
        assert.strictEqual(broker.refused, 0);
        assert.ok(refused < 1000);
        assert.strictEqual(broker.connections.length, connections);
        assert.strictEqual(service.conn, undefined);
      }
      // The consumers ended with their service
      await worker;
      assert.strictEqual(await listener.done, undefined);
      assert.strictEqual(queue["consumers"].size, 0);
      assert.strictEqual(pubsub["consumers"].size, 0);
      // Cancelled afterwards: nothing left to leave
      await worker.cancel();
    } finally {
      broker.refused = 0;
      await queue.init();
      await pubsub.init();
    }
  }

  @test
  async aConsumerStartedWhileDisconnectedJoinsTheNextConnection() {
    const { queue, pubsub, both } = this.services();
    broker.refused = 4;
    for (const service of both) {
      await service.conn.lose();
    }
    const received: any[] = [];
    let bound = 0;
    const worker = queue.consume(async msg => {
      received.push(msg);
    });
    const listener = pubsub.consume(
      async msg => {
        received.push(msg);
      },
      undefined,
      () => bound++
    );
    const listening = listener.catch((err: any) => err);
    try {
      assert.strictEqual(queue["consumers"].size, 1);
      assert.strictEqual(pubsub["consumers"].size, 1);
      await wait();
      assert.strictEqual(bound, 1);
      await queue.sendMessage({ on: "queue" });
      await pubsub.sendMessage("on pubsub");
      await settle();
      assert.deepStrictEqual(received, [{ on: "queue" }, "on pubsub"]);
    } finally {
      await worker.cancel();
      await worker;
      await listener.cancel();
      await listening;
    }
    // A service that was never started has no next connection
    const idle = new AMQPPubSubService("Idle", new AMQPPubSubParameters().load({ channel: "idle" }));
    await assert.rejects(() => idle.consume(async () => {}), /AMQP service is not connected/);
    assert.strictEqual(idle.isConnected(), false);
  }

  @test
  async anInterruptedSubscriptionIsMadeAgain() {
    const { pubsub } = this.services();
    const logs: string[] = [];
    const log = pubsub.log;
    pubsub.log = ((level: any, ...args: any[]) => {
      logs.push(`${level} ${args[0]}`);
    }) as any;
    let missed = 0;
    const onMissed = () => {
      missed++;
    };
    pubsub.on("PubSub.MessagesMissed", onMissed);
    const received: any[] = [];
    const listener = await this.listen(pubsub, async msg => {
      received.push(msg);
      if (msg === "poison") throw new Error("induced failure");
    });
    const subscribers = () => Object.values((pubsub.channel as any)?.consumers ?? {}) as any[];
    try {
      // The first attempts on the new connection fail: one closes the channel, the other does not
      broker.refusedDeclarations = 1;
      broker.brokenBindings = 2;
      await (pubsub.conn as any).lose();
      assert.strictEqual(pubsub.isConnected(), false);
      await wait(200);
      assert.strictEqual(pubsub.isConnected(), true);
      assert.strictEqual(subscribers().length, 1);
      assert.strictEqual(missed, 1);
      assert.deepStrictEqual(
        logs.filter(line => line.startsWith("ERROR")),
        ["ERROR Cannot subscribe to events", "ERROR Cannot subscribe to events"]
      );
      await pubsub.sendMessage("after the failures");
      await settle();
      assert.deepStrictEqual(received, ["after the failures"]);

      // Cancelled by the broker: the queue of the subscription was deleted
      const cancelled = subscribers()[0].callback;
      (pubsub.channel as any).consumers = {};
      cancelled(null);
      assert.strictEqual(pubsub["subscriptions"].size, 0);
      await wait(40);
      assert.strictEqual(subscribers().length, 1);
      assert.strictEqual(missed, 2);
      // Told again for a subscription that was left: nothing to do
      cancelled(null);
      await wait(40);
      assert.strictEqual(subscribers().length, 1);
      assert.strictEqual(missed, 2);

      // A message cannot be settled once its channel is closed: the broker is the one that drops or delivers it
      const channel: any = pubsub.channel;
      logs.length = 0;
      channel.closed = true;
      subscribers()[0].callback({ content: Buffer.from('"late"'), fields: { deliveryTag: 5 }, properties: {} });
      subscribers()[0].callback({ content: Buffer.from('"poison"'), fields: { deliveryTag: 6 }, properties: {} });
      await settle();
      channel.closed = false;
      assert.deepStrictEqual(
        logs.filter(line => line.startsWith("WARN")),
        ["WARN Cannot settle message 5", "WARN Cannot settle message 6"]
      );
      // Only the message received before
      assert.strictEqual(channel.acked.length, 1);
      assert.deepStrictEqual(channel.nacked, []);

      // A subscription accepted after the consumer left its channel is cancelled
      const open = hold("consumeGate");
      channel.fail("closed by the broker");
      await settle();
      const held: any = pubsub.channel;
      held.fail("closed by the broker");
      open();
      await wait();
      assert.deepStrictEqual(held.consumers, {});
      assert.strictEqual(subscribers().length, 1);
    } finally {
      pubsub.log = log;
      pubsub.off("PubSub.MessagesMissed", onMissed);
      await listener.consumer.cancel();
      await listener.done;
    }
    // Only the first subscription fails its caller
    broker.brokenBindings = 1;
    await assert.rejects(() => pubsub.consume(async () => {}), /Binding refused/);
    assert.strictEqual(pubsub["consumers"].size, 0);
  }
}
