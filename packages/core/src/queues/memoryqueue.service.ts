import { randomUUID } from "crypto";
import { JSONUtils } from "@webda/utils";
import { type MessageReceipt, CountedQueue, CountedQueueParameters } from "./queueservice.js";

/**
 * Queue map interface
 */
interface QueueMap {
  [key: string]: any;
}

/** Parameters for the in-memory FIFO queue, including message expiration and receive timeout */
export class MemoryQueueParameters extends CountedQueueParameters {
  /**
   * Number of seconds before droping message
   *
   * @default 30
   */
  expire?: number;
  /**
   * Number of seconds to wait for receiving new message
   */
  timeout?: number;

  /**
   * Get the expiration delay in milliseconds
   * @returns the result number
   */
  get expireMs(): number {
    return (this.expire || 30) * 1000;
  }

  /**
   * Get the receive timeout in milliseconds
   * @returns the result number
   */
  get timeoutMs(): number {
    return (this.timeout || 0) * 1000;
  }
}

/**
 * FIFO Queue in Memory
 * @category CoreServices
 * @WebdaModda
 */
export class MemoryQueue<T = any, K extends MemoryQueueParameters = MemoryQueueParameters> extends CountedQueue<T, K> {
  /**
   * Queue
   */
  private _queue: QueueMap = {};
  /**
   * Allow to cancel timeout
   */
  private pendingReads: (() => void)[] = [];

  /**
   * Return queue size
   * @returns the result number
   */
  async size(): Promise<number> {
    return Object.keys(this._queue).length;
  }

  /**
   * @override
   */
  async sendMessage(params: T) {
    let uid = randomUUID();
    // Avoid duplication
    while (this._queue[uid]) {
      uid = randomUUID();
    }
    this._queue[uid] = {
      Body: JSONUtils.stringify(params, undefined, 0),
      Claimed: 0,
      Deliveries: 0,
      ReceiptHandle: uid
    };
    const pendingRead = this.pendingReads.shift();
    if (pendingRead) {
      pendingRead();
    }
  }

  /**
   * Claim the first message that is visible
   * @param proto - optional prototype to rehydrate the message into
   * @returns the message, or an empty array when none is visible
   */
  async getItem<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    const time = Date.now();
    for (const i in this._queue) {
      const item = this._queue[i];
      if (item.Claimed < time - this.parameters.expireMs) {
        item.Claimed = time;
        item.Deliveries++;
        const messages = await this.deliver<L>(
          [{ receipt: item.ReceiptHandle, deliveries: item.Deliveries, body: item.Body }],
          proto
        );
        // Moved to the dead-letter queue, or unreadable: the next one
        if (messages.length > 0) {
          return messages;
        }
      }
    }
    return [];
  }

  /**
   * @override
   */
  async receiveMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    const items = await this.getItem<L>(proto);
    if (items.length > 0) {
      return items;
    }
    // We wait before returning an empty array or a message if interrupted
    await new Promise<void>(resolve => {
      const timeout = this.parameters.timeoutMs
        ? setTimeout(() => {
            this.pendingReads = this.pendingReads.filter(r => r !== resolve);
            resolve();
          }, this.parameters.timeoutMs)
        : undefined;
      this.pendingReads.push(() => {
        if (timeout) {
          clearTimeout(timeout);
        }
        resolve();
      });
    });
    return this.getItem(proto);
  }

  /**
   * @override
   */
  async deleteMessage(receipt: string) {
    if (this._queue[receipt]) {
      delete this._queue[receipt];
    }
  }

  /**
   * Make the message visible again, as if it had not been received
   * @override
   */
  protected async messageReleased(receipt: MessageReceipt): Promise<void> {
    const item = this._queue[receipt.ReceiptHandle];
    if (!item) {
      return;
    }
    item.Claimed = 0;
    item.Deliveries--;
    this.pendingReads.shift()?.();
  }

  /**
   * Clean up internal test data
   * @inheritdoc
   */
  async __clean() {
    this._queue = {};
  }
}
