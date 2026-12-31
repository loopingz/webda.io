import { suite, test } from "@webda/test";
import * as assert from "assert";
import { QueueTest } from "@webda/core/lib/queues/queue.spec";
import { ValkeyQueue, ValkeyQueueParameters } from "./queue.service.js";

const URL = process.env.VALKEY_URL ?? "valkey://localhost:6379";

@suite
class ValkeyQueueTest extends QueueTest {
  queues: ValkeyQueue[] = [];

  async afterEach() {
    await Promise.all(this.queues.map(queue => queue.stop()));
    this.queues = [];
  }

  /**
   * Create a queue service
   * @param params - extra parameters
   * @param name - name of the service
   * @returns the queue, started
   */
  async makeQueue(params: any = {}, name: string = "ValkeyQueue"): Promise<ValkeyQueue> {
    const queue = this.registerService(
      new ValkeyQueue(name, new ValkeyQueueParameters().load({ url: URL, queue: "webda-test-queue", ...params }))
    );
    this.queues.push(queue);
    return queue.resolve().init();
  }

  @test
  async basic() {
    const queue = await this.makeQueue({ maxMessages: 1 });
    await queue.__clean();
    await this.simple(queue, false, 10);
    assert.deepStrictEqual(await queue.receiveMessage(), []);
  }

  @test
  async parameters() {
    const params = new ValkeyQueueParameters().load({ url: URL, queue: "q" });
    assert.deepStrictEqual([params.group, params.visibilityTimeout, params.maxMessages], ["webda", 30, 10]);
    const custom = new ValkeyQueueParameters().load({ group: "g", visibilityTimeout: 1, maxMessages: 2 });
    assert.deepStrictEqual([custom.group, custom.visibilityTimeout, custom.maxMessages], ["g", 1, 2]);
    assert.strictEqual(new ValkeyQueueParameters().load().group, "webda");
    const stopped = new ValkeyQueue("stopped", params);
    await assert.rejects(() => stopped.size(), /Valkey service is not connected/);
  }

  @test
  async aMessageNotDeletedIsGivenAgain() {
    const first = await this.makeQueue({ visibilityTimeout: 0.2 });
    await first.__clean();
    const second = await this.makeQueue({ visibilityTimeout: 0.2 }, "Other");
    await first.sendMessage({ id: 1 });
    await first.sendMessage({ id: 2 });
    const [taken] = await first.receiveMessage();
    assert.deepStrictEqual(taken.Message, { id: 1 });
    // Being processed by the first worker: not for the second one
    assert.deepStrictEqual(await second.receiveMessage(), []);
    await first.deleteMessage(taken.ReceiptHandle);
    await this.sleep(300);
    // The first worker did not delete the other one in time
    const late = await second.receiveMessage();
    assert.deepStrictEqual(
      late.map(m => m.Message),
      [{ id: 2 }]
    );
    assert.strictEqual(await second.size(), 1);
    await second.deleteMessage(late[0].ReceiptHandle);
    assert.strictEqual(await second.size(), 0);
  }

  @test
  async lateAndNewMessagesInOneReceive() {
    const first = await this.makeQueue({ visibilityTimeout: 0.1, maxMessages: 2 });
    await first.__clean();
    const second = await this.makeQueue({ visibilityTimeout: 0.1, maxMessages: 2 }, "Other");
    for (const id of [1, 2, 3]) await first.sendMessage({ id });
    assert.strictEqual((await first.receiveMessage()).length, 2);
    await first.deleteMessage((await second.receiveMessage())[0].ReceiptHandle);
    await this.sleep(150);
    // Two are late: the receive is full without reading the stream
    assert.strictEqual((await second.receiveMessage()).length, 2);
  }

  @test
  async aConsumerSurvivesAFailedCallbackAndAnUnreadableMessage() {
    const queue = await this.makeQueue({ queue: "webda-test-queue-failures", visibilityTimeout: 0.1 });
    await queue.__clean();
    try {
      await this.consumeFailures(queue, async body => {
        await queue.client.xadd("webda-test-queue-failures", "*", "data", body);
      });
    } finally {
      await queue.__clean();
    }
  }

  @test
  async poisonMessagesAreMovedToTheDeadLetterQueue() {
    const dead = await this.makeQueue({ queue: "webda-test-queue-dead", visibilityTimeout: 0.1 }, "Dead");
    await dead.__clean();
    const queue = await this.makeQueue({ visibilityTimeout: 0.1, maxDeliveries: 2, deadLetterQueue: "Dead" });
    await queue.__clean();
    await this.poison(queue, dead, () => this.sleep(150));
    assert.strictEqual(await queue.size(), 0);
    // A message that cannot be read does not hide the others of its batch, and is moved in its turn
    await queue.client.xadd("webda-test-queue", "*", "data", "{not json");
    await queue.sendMessage({ id: 1 });
    for (let delivery = 1; delivery <= 2; delivery++) {
      assert.deepStrictEqual(
        (await queue.receiveMessage()).map(m => m.Message),
        [{ id: 1 }]
      );
      await this.sleep(150);
    }
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    assert.deepStrictEqual(
      (await dead.receiveMessage()).map(m => m.Message),
      ["{not json", { id: 1 }]
    );
    await dead.__clean();
  }

  @test
  async groupsEachGetTheMessages() {
    const mail = await this.makeQueue({ group: "mail" });
    await mail.__clean();
    const audit = await this.makeQueue({ group: "audit" }, "Audit");
    await mail.sendMessage({ id: 1 });
    assert.strictEqual((await mail.receiveMessage()).length, 1);
    assert.strictEqual((await audit.receiveMessage()).length, 1);
  }

  @test
  async consumes() {
    const queue = await this.makeQueue({ idleDelayer: { type: "linear", interval: 10 }, maxIdleDelay: 10 });
    await queue.__clean();
    const seen: number[] = [];
    const consumer = queue.consume(async (event: any) => {
      seen.push(event.id);
    });
    await queue.sendMessage({ id: 1 });
    await queue.sendMessage({ id: 2 });
    for (let i = 0; i < 200 && seen.length < 2; i++) await this.sleep(10);
    queue.client.emit("error", new Error("lost"));
    await Promise.all([consumer.cancel(), consumer.catch(() => {})]);
    assert.deepStrictEqual(seen.sort(), [1, 2]);
    assert.strictEqual(await queue.size(), 0);
  }

  @test
  async startFailures() {
    // The key is not a stream
    const queue = await this.makeQueue();
    await queue.client.del("webda-test-not-a-stream");
    await queue.client.set("webda-test-not-a-stream", "1");
    await assert.rejects(() => this.makeQueue({ queue: "webda-test-not-a-stream" }, "Wrong"), /WRONGTYPE/);
    await queue.client.del("webda-test-not-a-stream");
    // Nothing answers
    const down = this.registerService(
      new ValkeyQueue(
        "Down",
        new ValkeyQueueParameters().load({
          url: "valkey://localhost:1",
          queue: "q",
          options: { retryStrategy: () => null, maxRetriesPerRequest: 0 }
        })
      )
    ).resolve();
    this.queues.push(down);
    await assert.rejects(() => down.init());
    assert.strictEqual(down.client, undefined);
    await assert.rejects(() => down.retryInit());
  }
}
