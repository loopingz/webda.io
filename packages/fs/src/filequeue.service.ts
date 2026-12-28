import * as fs from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { Queue, QueueParameters } from "@webda/core";
import { JSONUtils } from "@webda/utils";
import type { MessageReceipt } from "@webda/core";

/** Configuration parameters for the filesystem-backed FIFO queue. */
export class FileQueueParameters extends QueueParameters {
  /**
   * Number of seconds before dropping message
   *
   * @default 30
   */
  expire: number;
  /**
   * Where to store the queue
   */
  folder: string;
  /**
   * Number of seconds to wait for a message when the queue is empty, before returning no message
   *
   * A message sent by this service ends the wait immediately; messages written by other processes are picked up
   * within `pollInterval`.
   *
   * @default 10
   */
  timeout?: number;
  /**
   * Interval between two checks of the folder while waiting for a message, in milliseconds
   *
   * @default 100
   */
  pollInterval?: number;

  /**
   * Load parameters with expiration in seconds.
   * @param params - raw parameters
   * @returns this instance
   */
  load(params: any = {}): this {
    super.load(params);
    this.expire ??= 30;
    this.timeout ??= 10;
    this.pollInterval ??= 100;
    return this;
  }

  /**
   * Expiration in milliseconds
   * @returns `expire`, 30 seconds without it
   */
  get expireMs(): number {
    return (this.expire ?? 30) * 1000;
  }
}

/**
 * FIFO Queue on filesystem
 * @category CoreServices
 * @WebdaModda
 */
export class FileQueue<T = any, K extends FileQueueParameters = FileQueueParameters> extends Queue<T, K> {
  /**
   * Receivers waiting for a message, woken up by {@link sendMessage}
   */
  protected waiters = new Set<() => void>();

  /**
   * The messages are in it
   * @override
   */
  getStartParameters(): string[] {
    return [...super.getStartParameters(), "folder"];
  }

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "expire", "pollInterval", "timeout"];
  }

  /**
   * Create the storage folder if does not exist
   */
  computeParameters() {
    super.computeParameters();
    if (!fs.existsSync(this.parameters.folder)) {
      fs.mkdirSync(this.parameters.folder, { recursive: true });
    }
  }

  /**
   * @override
   */
  async size(): Promise<number> {
    return fs.readdirSync(this.parameters.folder).filter(f => f.endsWith(".json")).length;
  }

  /**
   * Return file
   *
   * @param uid - the message unique identifier
   * @returns the file path
   */
  getFile(uid: string): string {
    return join(this.parameters.folder, `${uid}.json`);
  }

  /**
   * @override
   */
  async sendMessage(params: T) {
    let uid = randomUUID();
    let file = this.getFile(uid);
    while (fs.existsSync(file)) {
      uid = randomUUID();
      file = this.getFile(uid);
    }
    JSONUtils.saveFile(params, file);
    // Wake up the receivers waiting for a message
    [...this.waiters].forEach(wake => wake());
  }

  /**
   * Receive the oldest message not locked, waiting up to `timeout` seconds when the queue is empty
   *
   * @param proto - class of the message
   * @returns the message, or an empty array when none arrived in time
   */
  async receiveMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    const deadline = Date.now() + (this.parameters.timeout ?? 10) * 1000;
    let messages = this.pickMessage(proto);
    while (messages.length === 0 && Date.now() < deadline) {
      await this.waitForMessage(Math.min(this.parameters.pollInterval ?? 100, deadline - Date.now()));
      messages = this.pickMessage(proto);
    }
    return messages;
  }

  /**
   * Wait until a message is sent by this service or the delay elapsed
   *
   * @param ms - maximum wait in milliseconds
   * @returns a promise resolved when woken up or after the delay
   */
  protected waitForMessage(ms: number): Promise<void> {
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.waiters.add(wake);
    });
  }

  /**
   * Lock and read the oldest message not locked
   *
   * @param proto - class of the message
   * @returns the message, or an empty array when every message is locked
   */
  protected pickMessage<L>(proto?: { new (): L }): MessageReceipt<L>[] {
    const folder = this.parameters.folder;
    const entries = fs.readdirSync(folder);
    const locks = new Set<string>();
    for (const entry of entries) {
      if (entry.endsWith(".lock")) {
        locks.add(entry);
      }
    }
    const expireBefore = Date.now() - this.parameters.expireMs;
    let oldestPath: string | undefined;
    let oldestUid: string | undefined;
    let oldestBirthtime = Infinity;

    for (const f of entries) {
      if (!f.endsWith(".json")) {
        continue;
      }
      const lockName = f + ".lock";
      if (locks.has(lockName)) {
        const lockFile = join(folder, lockName);
        if (fs.lstatSync(lockFile).birthtimeMs < expireBefore) {
          fs.unlinkSync(lockFile);
        } else {
          continue;
        }
      }
      const filePath = join(folder, f);
      const birthtimeMs = fs.lstatSync(filePath).birthtimeMs;
      if (birthtimeMs < oldestBirthtime) {
        oldestBirthtime = birthtimeMs;
        oldestPath = filePath;
        oldestUid = f.substring(0, f.length - 5);
      }
    }

    if (oldestPath && oldestUid) {
      fs.writeFileSync(oldestPath + ".lock", "");
      return [
        {
          ReceiptHandle: oldestUid,
          Message: this.unserialize(fs.readFileSync(oldestPath).toString(), proto)
        }
      ];
    }
    return [];
  }

  /**
   * @override
   */
  async deleteMessage(receipt: string) {
    const file = this.getFile(receipt);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      if (fs.existsSync(file + ".lock")) {
        fs.unlinkSync(file + ".lock");
      }
    }
  }

  /**
   * Clean up internal test data
   * @inheritdoc
   */
  async __clean() {
    fs.mkdirSync(this.parameters.folder, { recursive: true });
    for (const entry of fs.readdirSync(this.parameters.folder)) {
      fs.rmSync(`${this.parameters.folder}/${entry}`, { recursive: true, force: true });
    }
  }
}
