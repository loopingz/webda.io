import { randomUUID } from "crypto";
import { JSONUtils } from "@webda/utils";
import { type MessageReceipt, Queue, QueueParameters } from "./queueservice.js";

/**
 * Queue map interface
 */
interface QueueMap {
  [key: string]: any;
}

/** Parameters for the in-memory FIFO queue, including message expiration and receive timeout */
export class MemoryQueueParameters extends QueueParameters {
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
   * Load parameters with defaults for expiration and timeout
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.expire ??= 30;
    return this;
  }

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
export class MemoryQueue<T = any, K extends MemoryQueueParameters = MemoryQueueParameters> extends Queue<T, K> {
  /**
   * Queue
   */
  private _queue: QueueMap = {};
  /**
   * Allow to cancel timeout
   */
  private pendingReads: (() => void)[] = [];

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "expire", "timeout"];
  }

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
  async sendMessage(params) {
    let uid = randomUUID();
    // Avoid duplication
    while (this._queue[uid]) {
      uid = randomUUID();
    }
    this._queue[uid] = {
      Body: JSONUtils.stringify(params, undefined, 0),
      Claimed: 0,
      ReceiptHandle: uid
    };
    const pendingRead = this.pendingReads.shift();
    if (pendingRead) {
      pendingRead();
    }
  }

  /**
   * @override
   */
  getItem<L>(proto?: { new (): L }): MessageReceipt<L>[] {
    const time = Date.now();
    for (const i in this._queue) {
      if (this._queue[i].Claimed < time - this.parameters.expireMs) {
        this._queue[i].Claimed = time;
        return [
          {
            ReceiptHandle: this._queue[i].ReceiptHandle,
            Message: this.unserialize(this._queue[i].Body, proto)
          }
        ];
      }
    }
    return [];
  }

  /**
   * @override
   */
  async receiveMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    const items = this.getItem<L>(proto);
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
    return this.getItem();
  }

  /**
   * @override
   */
  async deleteMessage(receipt) {
    if (this._queue[receipt]) {
      delete this._queue[receipt];
    }
  }

  /**
   * Clean up internal test data
   * @inheritdoc
   */
  async __clean() {
    this._queue = {};
  }
}
