import * as fs from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { CountedQueue, CountedQueueParameters } from "@webda/core";
import { JSONUtils } from "@webda/utils";
import type { MessageReceipt } from "@webda/core";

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
   * Lock and read the oldest message not locked
   *
   * Each lock is a delivery, counted in a file next to the message: a message delivered `maxDeliveries` times is
   * moved to `deadLetterQueue` instead, and the next one is read.
   *
   * @param proto - class of the message
   * @returns the message, or an empty array when every message is locked
   */
  protected async pickMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    // Messages that this call could not deliver: locked by another receiver, moved or unreadable
    const skipped = new Set<string>();
    for (;;) {
      const uid = this.oldestMessage(skipped);
      if (!uid) {
        return [];
      }
      skipped.add(uid);
      const file = this.getFile(uid);
      try {
        // Fails when another receiver locked the message since the folder was read
        fs.writeFileSync(file + ".lock", "", { flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        continue;
      }
      let body: string;
      try {
        body = fs.readFileSync(file).toString();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        // Deleted by its receiver since the folder was read: nothing to lock
        fs.rmSync(file + ".lock", { force: true });
        continue;
      }
      const counter = file + ".deliveries";
      const deliveries = (fs.existsSync(counter) ? Number(fs.readFileSync(counter).toString()) : 0) + 1;
      fs.writeFileSync(counter, String(deliveries));
      const messages = await this.deliver<L>([{ receipt: uid, deliveries, body }], proto);
      if (messages.length > 0) {
        return messages;
      }
    }
  }

  /**
   * List the files of the folder
   * @returns the names of the messages, of their locks and of their counters
   */
  protected listFolder(): string[] {
    return fs.readdirSync(this.parameters.folder);
  }

  /**
   * Find the oldest message not locked, removing the locks that expired
   *
   * @param skipped - messages to leave
   * @returns the uid of the message, undefined when every message is locked
   */
  protected oldestMessage(skipped: Set<string>): string | undefined {
    const folder = this.parameters.folder;
    const entries = this.listFolder();
    const locks = new Set<string>();
    for (const entry of entries) {
      if (entry.endsWith(".lock")) {
        locks.add(entry);
      }
    }
    const expireBefore = Date.now() - this.parameters.expireMs;
    let oldestUid: string | undefined;
    let oldestBirthtime = Infinity;

    for (const f of entries) {
      if (!f.endsWith(".json") || skipped.has(f.substring(0, f.length - 5))) {
        continue;
      }
      const lockName = f + ".lock";
      if (locks.has(lockName) && !this.releaseExpiredLock(join(folder, lockName), expireBefore)) {
        continue;
      }
      // Deleted by its receiver since the folder was read
      const birthtimeMs = fs.lstatSync(join(folder, f), { throwIfNoEntry: false })?.birthtimeMs ?? Infinity;
      if (birthtimeMs < oldestBirthtime) {
        oldestBirthtime = birthtimeMs;
        oldestUid = f.substring(0, f.length - 5);
      }
    }
    return oldestUid;
  }

  /**
   * Tell whether a lock is older than the time a receiver keeps a message
   *
   * The time of its last write is the time it was taken. Where the file system does not record the creation of
   * a file, Node.js gives the time its name or its links last changed instead, which {@link releaseExpiredLock}
   * changes.
   * @param lockFile - the path of the lock
   * @param expireBefore - the time (ms) before which a lock is expired
   * @returns true when the lock expired
   */
  protected lockExpired(lockFile: string, expireBefore: number): boolean {
    return fs.lstatSync(lockFile).mtimeMs < expireBefore;
  }

  /**
   * Remove the lock of a message once it expired
   *
   * Several receivers can find the same lock expired, and the first one locks the message again right after it
   * removed the lock: a second one that removed the lock by its path would remove this new lock, and the two would
   * get the message. The lock is renamed first, which only one receiver can do, then checked again under its new
   * name: the lock that another receiver took in between is put back.
   * @param lockFile - the path of the lock
   * @param expireBefore - the time (ms) before which a lock is expired
   * @returns true when the message is not locked anymore, false while it is
   */
  protected releaseExpiredLock(lockFile: string, expireBefore: number): boolean {
    const taken = `${lockFile}.${randomUUID()}`;
    try {
      if (!this.lockExpired(lockFile, expireBefore)) {
        return false;
      }
      fs.renameSync(lockFile, taken);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // Removed since the folder was read: with its message, or by another receiver that may lock it again
      return true;
    }
    if (this.lockExpired(taken, expireBefore)) {
      fs.unlinkSync(taken);
      return true;
    }
    try {
      // A link fails when the message was locked again meanwhile, where a rename would replace that lock
      fs.linkSync(taken, lockFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      fs.unlinkSync(taken);
    }
    return false;
  }

  /**
   * @override
   */
  async deleteMessage(receipt: string) {
    const file = this.getFile(receipt);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      fs.rmSync(file + ".lock", { force: true });
      fs.rmSync(file + ".deliveries", { force: true });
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
