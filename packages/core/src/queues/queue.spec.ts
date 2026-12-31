import * as assert from "assert";
import { WebdaApplicationTest } from "../test/application.js";

class QueueItemTest {
  type: number;

  constructor(type?: number) {
    this.type = type;
  }

  getDouble(): number {
    return this.type * 2;
  }
}

class QueueTest extends WebdaApplicationTest {
  async simple(queue, inconsistentSize: boolean = false, ackDelayMs: number = 1000) {
    let msg;
    this.log("DEBUG", "Send test message 1");
    await queue.sendMessage(new QueueItemTest(1));
    let size = await queue.size();
    if (!inconsistentSize) {
      assert.strictEqual(size, 1);
    }
    this.log("DEBUG", "Send test message 2");
    await queue.sendMessage(new QueueItemTest(2));
    // Pause for 1s - to verify the repopulation
    await this.sleep(ackDelayMs);
    size = await queue.size();
    if (!inconsistentSize) {
      assert.strictEqual(size, 2);
    }
    this.log("DEBUG", "Receive a message");
    msg = await queue.receiveMessage();
    assert.strictEqual(msg[0].Message.getDouble, undefined);
    size = await queue.size();
    if (!inconsistentSize) {
      assert.strictEqual(size, 2);
    }
    this.log("DEBUG", "Delete message");
    await queue.deleteMessage(msg[0].ReceiptHandle);

    // Pause for 1s - to verify the repopulation
    await this.sleep(ackDelayMs);
    this.log("DEBUG", "Receive a message with prototype");
    msg = await queue.receiveMessage(QueueItemTest);
    this.log("DEBUG", "Received message", msg);
    assert.notStrictEqual(msg.length, 0);
    assert.notStrictEqual(msg[0].Message.getDouble, undefined);
    if (!inconsistentSize) {
      assert.strictEqual(msg.length, 1);
    }
    this.log("DEBUG", "Delete message");
    await queue.deleteMessage(msg[0].ReceiptHandle);

    if (!inconsistentSize) {
      assert.strictEqual(await queue.size(), 0);
    }
  }

  /**
   * A message that is never deleted is delivered `maxDeliveries` times, then moved to the dead-letter queue
   *
   * @param queue - a queue with `maxDeliveries: 2` and `dead` as its `deadLetterQueue`
   * @param dead - the dead-letter queue
   * @param expire - waits until a message received is visible again
   */
  async poison(queue, dead, expire: () => Promise<void>) {
    await queue.sendMessage({ poison: true });
    await queue.sendMessage({ poison: false });
    for (let delivery = 1; delivery <= 2; delivery++) {
      // A queue does not promise the order of two messages sent together
      const messages = [...(await queue.receiveMessage()), ...(await queue.receiveMessage())].sort(
        (a, b) => Number(b.Message.poison) - Number(a.Message.poison)
      );
      assert.deepStrictEqual(
        messages.map(msg => msg.Message),
        [{ poison: true }, { poison: false }],
        `Delivery ${delivery}`
      );
      if (delivery === 2) {
        // Deleted in time: it never reaches the dead-letter queue
        await queue.deleteMessage(messages[1].ReceiptHandle);
      }
      await expire();
    }
    // Not delivered a third time
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    const moved = await dead.receiveMessage();
    assert.deepStrictEqual(
      moved.map(msg => msg.Message),
      [{ poison: true }]
    );
    await dead.deleteMessage(moved[0].ReceiptHandle);
    assert.deepStrictEqual(await dead.receiveMessage(), []);
    await expire();
    // Gone from the queue
    assert.deepStrictEqual(await queue.receiveMessage(), []);
  }
}

export { QueueTest };
