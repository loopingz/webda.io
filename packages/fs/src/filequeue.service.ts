import * as fs from "fs";
import { join, resolve } from "path";
import { randomUUID } from "crypto";
import { CountedQueue, CountedQueueParameters, WebdaError } from "@webda/core";
import { JSONUtils } from "@webda/utils";
import type { MessageReceipt } from "@webda/core";

/**
 * Name of the lock of a delivery of a message: the message and the number of the delivery
 */
const LOCK_NAME = /^(.+)\.json\.lock\.(\d+)$/;

/** Configuration parameters for the filesystem-backed FIFO queue. */
export class FileQueueParameters extends CountedQueueParameters {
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
export class FileQueue<T = any, K extends FileQueueParameters = FileQueueParameters> extends CountedQueue<T, K> {
  /**
   * Receivers waiting for a message, woken up by {@link sendMessage}
   */
  protected waiters = new Set<() => void>();

  /**
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.createFolder(params.folder));
    return this;
  }

  /**
   * Create the storage folder, and its missing parents, if it does not exist
   * @param folder - the storage folder
   */
  createFolder(folder: string): void {
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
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
    if (typeof uid !== "string" || !/^[A-Za-z0-9_-]+$/.test(uid)) {
      throw new WebdaError.BadRequest("Invalid queue receipt handle");
    }
    return resolve(resolve(this.parameters.folder), `${uid}.json`);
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
    let messages = await this.pickMessage(proto);
    while (messages.length === 0 && Date.now() < deadline) {
      await this.waitForMessage(Math.min(this.parameters.pollInterval ?? 100, deadline - Date.now()));
      messages = await this.pickMessage(proto);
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
   * Path of the lock of a delivery of a message
   *
   * @param uid - the message unique identifier
   * @param delivery - the number of the delivery, from 1
   * @returns the file path
   */
  getLock(uid: string, delivery: number): string {
    return `${this.getFile(uid)}.lock.${delivery}`;
  }

  /**
   * Lock and read the oldest message not locked
   *
   * Each delivery of a message has its own lock, `<message>.json.lock.<n>`, and a message is locked while the lock
   * of its last delivery is recent. A lock is only ever created, which one receiver can do: the lock of a delivery
   * is not removed nor replaced to take the message over once it expired, so there is no moment when another
   * receiver finds the message without a lock. The number of the lock is the count of the deliveries: a message
   * delivered `maxDeliveries` times is moved to `deadLetterQueue` instead, and the next one is read.
   *
   * @param proto - class of the message
   * @returns the message, or an empty array when every message is locked
   */
  protected async pickMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    // Messages that this call could not deliver: locked by another receiver, moved or unreadable
    const skipped = new Set<string>();
    for (;;) {
      const next = this.oldestMessage(skipped);
      if (!next) {
        return [];
      }
      const { uid, delivery } = next;
      skipped.add(uid);
      const lock = this.getLock(uid, delivery);
      try {
        // Fails when another receiver took this delivery since the folder was read
        fs.writeFileSync(lock, "", { flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        continue;
      }
      const deliveries = this.deliveriesOf(this.listFolder(), uid);
      if (deliveries.some(other => other > delivery)) {
        // The folder was read before later deliveries, whose receivers removed the lock of this one
        fs.rmSync(lock, { force: true });
        continue;
      }
      // The locks of the former deliveries expired, and are not what locks the message anymore
      deliveries
        .filter(other => other < delivery)
        .forEach(other => fs.rmSync(this.getLock(uid, other), { force: true }));
      let body: string;
      try {
        body = fs.readFileSync(this.getFile(uid)).toString();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        // Deleted by its receiver since the folder was read: nothing to lock
        fs.rmSync(lock, { force: true });
        continue;
      }
      const messages = await this.deliver<L>([{ receipt: uid, deliveries: delivery, body }], proto);
      if (messages.length > 0) {
        return messages;
      }
    }
  }

  /**
   * List the files of the folder
   * @returns the names of the messages and of their locks
   */
  protected listFolder(): string[] {
    return fs.readdirSync(this.parameters.folder);
  }

  /**
   * Find the deliveries of a message that have a lock
   *
   * @param entries - the files of the folder
   * @param uid - the message unique identifier
   * @returns the numbers of the deliveries
   */
  protected deliveriesOf(entries: string[], uid: string): number[] {
    return entries
      .map(entry => LOCK_NAME.exec(entry))
      .filter(lock => lock?.[1] === uid)
      .map(lock => Number(lock![2]));
  }

  /**
   * Find the oldest message not locked
   *
   * @param skipped - messages to leave
   * @returns the uid of the message and the number of its next delivery, undefined when every message is locked
   */
  protected oldestMessage(skipped: Set<string>): { uid: string; delivery: number } | undefined {
    const folder = this.parameters.folder;
    const entries = this.listFolder();
    // Last delivery of each message
    const last = new Map<string, number>();
    for (const entry of entries) {
      const lock = LOCK_NAME.exec(entry);
      if (lock) {
        last.set(lock[1], Math.max(last.get(lock[1]) ?? 0, Number(lock[2])));
      }
    }
    const expireBefore = Date.now() - this.parameters.expireMs;
    let oldest: { uid: string; delivery: number } | undefined;
    let oldestBirthtime = Infinity;

    for (const f of entries) {
      const uid = f.substring(0, f.length - 5);
      if (!f.endsWith(".json") || skipped.has(uid)) {
        continue;
      }
      const delivery = last.get(uid) ?? 0;
      if (delivery > 0 && !this.lockExpired(this.getLock(uid, delivery), expireBefore)) {
        continue;
      }
      // Deleted by its receiver since the folder was read, or symlink
      const stat = fs.lstatSync(join(folder, f), { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) {
        continue;
      }
      const birthtimeMs = stat.birthtimeMs;
      if (birthtimeMs < oldestBirthtime) {
        oldestBirthtime = birthtimeMs;
        oldest = { uid, delivery: delivery + 1 };
      }
    }
    return oldest;
  }

  /**
   * Tell whether the lock of the last delivery of a message is older than the time a receiver keeps a message
   *
   * A lock is written once: the time of its last write is the time it was taken. A lock that is gone since the
   * folder was read was removed by a later delivery, or with its message: the message is not to take.
   * @param lockFile - the path of the lock
   * @param expireBefore - the time (ms) before which a lock is expired
   * @returns true when the lock expired
   */
  protected lockExpired(lockFile: string, expireBefore: number): boolean {
    const mtimeMs = fs.lstatSync(lockFile, { throwIfNoEntry: false })?.mtimeMs;
    return mtimeMs !== undefined && mtimeMs < expireBefore;
  }

  /**
   * @override
   */
  async deleteMessage(receipt: string) {
    const file = this.getFile(receipt);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      // Its locks, and what a former version kept next to it
      const prefix = `${receipt}.json.`;
      this.listFolder()
        .filter(entry => entry.startsWith(prefix))
        .forEach(entry => fs.rmSync(join(this.parameters.folder, entry), { force: true }));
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
