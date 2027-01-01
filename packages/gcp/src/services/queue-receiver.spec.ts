import { suite, test } from "@webda/test";
import { useCore } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import * as assert from "node:assert";
import { EventEmitter } from "node:events";
import { vi } from "vitest";
import GCPPubSubService from "./pubsub.service.js";
import { GCPQueue } from "./queue.service.js";

@suite
class QueueReceiverTest extends WebdaApplicationTest {
  @test
  async rejectsCallsAfterStoppingTheClient() {
    const queue = await this.addService(GCPQueue, { mode: "receiver" });
    await queue.stop();
    await assert.rejects(() => queue.sendMessage({}), /not initialized/);
    await assert.rejects(() => queue.receiveMessage(), /not initialized/);
    assert.throws(() => queue.consume(async () => {}), /not initialized/);
    const pubsub = await this.addService(GCPPubSubService, { topic: "unit" });
    await pubsub.stop();
    await assert.rejects(() => pubsub.sendMessage({}), /not initialized/);
    assert.throws(() => pubsub.consume(async () => {}), /not initialized/);
  }

  @test
  async resolvesTheCurrentReceiverBeforePreparingTheNext() {
    const queue = await this.addService(GCPQueue, { mode: "receiver", timeout: 10 });
    const subscription = Object.assign(new EventEmitter(), { close: async () => {} });
    queue.subscription = subscription as any;
    try {
      for (const id of ["first", "second"]) {
        const pending = queue.receiveMessage();
        subscription.emit("message", { ackId: id, data: Buffer.from(JSON.stringify({ id })) });
        assert.deepStrictEqual(await pending, [{ Message: { id }, ReceiptHandle: id }]);
      }
      assert.deepStrictEqual(await queue.receiveMessage(), []);
      const pending = queue.receiveMessage();
      subscription.emit("message", { ackId: "after-timeout", data: Buffer.from("{}") });
      assert.deepStrictEqual(await pending, [{ Message: {}, ReceiptHandle: "after-timeout" }]);
    } finally {
      await queue.stop();
    }
  }

  @test
  async waitsForAMessageWithoutTimeout() {
    const queue = await this.addService(GCPQueue, { mode: "receiver", timeout: 0 });
    const subscription = Object.assign(new EventEmitter(), { close: async () => {} });
    queue.subscription = subscription as any;
    try {
      let received: any;
      const pending = queue.receiveMessage().then(res => (received = res));
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.strictEqual(received, undefined, "No empty answer without timeout");
      subscription.emit("message", { ackId: "late", data: Buffer.from("{}") });
      assert.deepStrictEqual(await pending, [{ Message: {}, ReceiptHandle: "late" }]);
    } finally {
      await queue.stop();
    }
  }

  @test
  async givesBackAMessageThatFailedOrCannotBeRead() {
    const queue = await this.addService(GCPQueue, { mode: "receiver", timeout: 10 });
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    const subscription = Object.assign(new EventEmitter(), { close: async () => {} });
    queue.subscription = subscription as any;
    const answers: string[] = [];
    const message = (ackId: string, data: string) => ({
      ackId,
      data: Buffer.from(data),
      nack: () => answers.push(`nack ${ackId}`),
      ackWithResponse: async () => answers.push(`ack ${ackId}`)
    });
    try {
      // Unreadable: given back instead of being held until its lease ends, and the receive does not fail
      let pending = queue.receiveMessage();
      subscription.emit("message", message("broken", "{not json"));
      assert.deepStrictEqual(await pending, []);
      assert.deepStrictEqual(answers.splice(0), ["nack broken"]);
      assert.deepStrictEqual(queue.messages, {});
      assert.deepStrictEqual(logs, ["ERROR Message broken cannot be read, it goes back to the subscription"]);

      // The caller could not process it
      pending = queue.receiveMessage();
      subscription.emit("message", message("failed", "{}"));
      const [receipt] = await pending;
      await queue.messageFailed(receipt);
      assert.deepStrictEqual(answers.splice(0), ["nack failed"]);
      assert.deepStrictEqual(queue.messages, {});
      // Once only, and it cannot be acknowledged anymore
      await queue.messageFailed(receipt);
      assert.deepStrictEqual(answers, []);
      await assert.rejects(() => queue.deleteMessage(receipt.ReceiptHandle), /Message failed is not held by GCPQueue/);

      pending = queue.receiveMessage();
      subscription.emit("message", message("done", "{}"));
      await queue.deleteMessage((await pending)[0].ReceiptHandle);
      assert.deepStrictEqual(answers, ["ack done"]);
      assert.deepStrictEqual(queue.messages, {});
    } finally {
      await queue.stop();
    }
  }

  @test
  async aSubscriptionErrorRejectsTheConsumer() {
    const queue = await this.addService(GCPQueue, {});
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    const subscription = Object.assign(new EventEmitter(), { close: async () => {} });
    queue.subscription = subscription as any;
    try {
      const consumer = queue.consume(async () => {});
      await new Promise(resolve => setTimeout(resolve, 10));
      // Without a listener, emitting the error would throw it
      subscription.emit("error", new Error("Subscription deleted"));
      await assert.rejects(consumer, /Subscription deleted/);
      assert.deepStrictEqual(logs, ["ERROR GCPQueue subscription error"]);
      // The rejected consumer left the subscription: cancel is not what removes its listeners
      assert.strictEqual(subscription.listenerCount("message"), 0);
      assert.strictEqual(subscription.listenerCount("error"), 0);

      // The consumer started again is the only one to get the messages
      const events: any[] = [];
      const acks: string[] = [];
      const restarted = queue.consume(async event => {
        events.push(event);
      });
      subscription.emit("message", {
        ackId: "once",
        data: Buffer.from(JSON.stringify({ id: 1 })),
        ackWithResponse: async () => acks.push("once")
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepStrictEqual(events, [{ id: 1 }]);
      assert.deepStrictEqual(acks, ["once"]);
      const cancelled = assert.rejects(restarted, /Cancelled/);
      await restarted.cancel();
      await cancelled;
      assert.strictEqual(subscription.listenerCount("message"), 0);
      assert.strictEqual(subscription.listenerCount("error"), 0);
    } finally {
      await queue.stop();
    }
  }

  @test
  async aSubscriptionErrorRejectsTheReceiveAndTheNextOneOpensItAgain() {
    const queue = await this.addService(GCPQueue, { mode: "receiver", timeout: 0 });
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    const opened: (EventEmitter & { close: ReturnType<typeof vi.fn> })[] = [];
    const client = queue.pubsub;
    queue.pubsub = {
      subscription: () => {
        // The second close fails: the client already closed it
        const close = vi.fn().mockRejectedValue(new Error("already closed"));
        opened.push(Object.assign(new EventEmitter(), { close }));
        return opened.at(-1);
      },
      close: async () => {}
    } as any;
    const message = (ackId: string) => ({ ackId, data: Buffer.from(JSON.stringify({ ackId })) });
    try {
      // A receive is waiting: it is rejected, it would wait forever on a closed subscription
      let pending = queue.receiveMessage();
      opened[0].emit("error", new Error("Subscription deleted"));
      await assert.rejects(pending, /Subscription deleted/);
      assert.deepStrictEqual(logs.splice(0), ["ERROR GCPQueue subscription error"]);
      assert.strictEqual(opened[0].close.mock.calls.length, 1);
      assert.strictEqual(opened[0].listenerCount("message"), 0);
      assert.strictEqual(opened[0].listenerCount("error"), 0);
      assert.strictEqual(queue.subscription, undefined);

      // The next receive opens the subscription again
      pending = queue.receiveMessage();
      assert.strictEqual(opened.length, 2);
      opened[1].emit("message", message("first"));
      assert.deepStrictEqual(await pending, [{ Message: { ackId: "first" }, ReceiptHandle: "first" }]);

      // No receive is waiting: the message held is forgotten, Pub/Sub delivers it again
      opened[1].emit("error", new Error("Credentials refused"));
      assert.deepStrictEqual(logs.splice(0), ["ERROR GCPQueue subscription error"]);
      assert.deepStrictEqual(queue.messages, {});
      await assert.rejects(() => queue.deleteMessage("first"), /Message first is not held by GCPQueue/);
      pending = queue.receiveMessage();
      assert.strictEqual(opened.length, 3);
      opened[2].emit("message", message("again"));
      assert.deepStrictEqual(await pending, [{ Message: { ackId: "again" }, ReceiptHandle: "again" }]);
      // A message that came while no receive was waiting is not kept either
      opened[2].emit("message", message("early"));
      opened[2].emit("error", new Error("Subscription deleted"));
      pending = queue.receiveMessage();
      opened[3].emit("message", message("last"));
      assert.deepStrictEqual(await pending, [{ Message: { ackId: "last" }, ReceiptHandle: "last" }]);
    } finally {
      queue.pubsub = client;
      queue.subscription = undefined;
      await queue.stop();
    }
  }

  @test
  async consumesAnExistingSubscription() {
    const pubsub = await this.addService(GCPPubSubService, { topic: "unit" });
    const createSubscription = vi.fn();
    const subscription = Object.assign(new EventEmitter(), {
      exists: async () => [true],
      delete: vi.fn().mockResolvedValue(undefined)
    });
    const client = pubsub.pubsub;
    try {
      pubsub.pubsub = { subscription: () => subscription, topic: () => ({ createSubscription }) } as any;
      let bound: any;
      const consumer = pubsub.consume(
        async () => {},
        undefined,
        sub => (bound = sub)
      );
      await new Promise(resolve => setTimeout(resolve, 10));
      // The subscription is not created again
      assert.strictEqual(bound, subscription);
      assert.strictEqual(createSubscription.mock.calls.length, 0);
      assert.strictEqual(subscription.listenerCount("message"), 1);
      const cancelled = assert.rejects(consumer, /Cancelled/);
      await consumer.cancel();
      await cancelled;
      assert.strictEqual(subscription.listenerCount("message"), 0);
      assert.strictEqual(subscription.delete.mock.calls.length, 1);

      // Nothing to release when the subscription could not be reached
      pubsub.pubsub = {
        subscription: () => {
          throw new Error("unreachable");
        }
      } as any;
      const failed = pubsub.consume(async () => {});
      await assert.rejects(failed, /unreachable/);
      await failed.cancel();
      assert.strictEqual(subscription.delete.mock.calls.length, 1);
    } finally {
      pubsub.pubsub = client;
      await pubsub.stop();
    }
  }

  @test
  async cancelOfThePushedConsumerWaitsForItsCallbacks() {
    const queue = await this.addService(GCPQueue, { mode: "consumer" });
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    const subscription = Object.assign(new EventEmitter(), { close: async () => {} });
    queue.subscription = subscription as any;
    const acked: string[] = [];
    const nacked: string[] = [];
    const message = (ackId: string) => ({
      ackId,
      data: Buffer.from(JSON.stringify({ ackId })),
      ackWithResponse: async () => acked.push(ackId),
      nack: () => nacked.push(ackId)
    });
    const parameters = useCore().getParameters();
    const stopTimeout = parameters.stopTimeout;
    try {
      let release: () => void;
      const consumer = queue.consume(() => new Promise<void>(resolve => (release = resolve)));
      consumer.catch(() => {});
      subscription.emit("message", message("waited"));
      let cancelled = false;
      const cancel = consumer.cancel().then(() => (cancelled = true));
      await new Promise(resolve => setTimeout(resolve, 30));
      // The services are stopped once the cancel is done: the callback in progress is waited for,
      // keeping the listener attached so Pub/Sub does not close the stream before ackWithResponse()
      assert.strictEqual(cancelled, false);
      assert.strictEqual(subscription.listenerCount("message"), 1);
      // A message delivered while draining is nacked immediately rather than starting new work
      subscription.emit("message", message("late"));
      assert.deepStrictEqual(nacked, ["late"]);
      release();
      await cancel;
      assert.strictEqual(subscription.listenerCount("message"), 0);
      assert.deepStrictEqual(acked, ["waited"]);
      assert.deepStrictEqual(logs, []);

      // For `stopTimeout` at most
      parameters.stopTimeout = 30;
      const stuck = queue.consume(() => new Promise<void>(() => {}));
      stuck.catch(() => {});
      subscription.emit("message", message("stuck"));
      await stuck.cancel();
      assert.deepStrictEqual(logs, [
        `ERROR ${queue.getName()}: messages are still being processed 30ms after the consumer was cancelled (stopTimeout): it ends without them`
      ]);
    } finally {
      parameters.stopTimeout = stopTimeout;
      await queue.stop();
    }
  }
}
