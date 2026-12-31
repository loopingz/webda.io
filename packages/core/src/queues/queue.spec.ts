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

  /**
   * A consumer goes on after a callback that fails, and after a message that cannot be read
   *
   * The message whose callback failed is delivered again, and the message sent after the unreadable one is
   * delivered: neither of them ends the consumer, nor keeps the queue from delivering the next ones.
   *
   * @param queue - a queue that delivers a failed message again within `timeout`
   * @param sendRaw - puts a message that is not JSON in the queue, as another producer would; a queue whose
   * storage only takes JSON does not give it, and only the failed callback is checked
   * @param timeout - milliseconds to wait for each delivery
   */
  async consumeFailures(queue, sendRaw?: (body: string) => Promise<void>, timeout: number = 10000) {
    const seen: any[] = [];
    const count = (step: string) => seen.filter(event => event?.step === step).length;
    let settled: unknown;
    const consumer = queue.consume(async event => {
      seen.push(event);
      if (event.step === "fails" && count("fails") === 1) {
        throw new Error("The first delivery fails");
      }
    });
    const ended = consumer.then(
      () => (settled = "resolved"),
      err => (settled = err)
    );
    const waitFor = async (check: () => boolean, what: string) => {
      const deadline = Date.now() + timeout;
      while (!check()) {
        assert.strictEqual(settled, undefined, `The consumer ended: ${what}`);
        assert.ok(Date.now() < deadline, `${what}, received ${JSON.stringify(seen)}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    try {
      await queue.sendMessage({ step: "fails" });
      await waitFor(() => count("fails") >= 2, "A message whose callback failed is delivered again");
      if (sendRaw) {
        await sendRaw("{not json");
        await queue.sendMessage({ step: "after" });
        await waitFor(() => count("after") >= 1, "A message sent after an unreadable one is delivered");
      }
      // The unreadable message never reaches the callback
      assert.strictEqual(seen.length, count("fails") + count("after"));
      assert.strictEqual(settled, undefined, "The consumer is still running");
    } finally {
      await consumer.cancel();
      await ended;
    }
  }
}

export { QueueTest };
