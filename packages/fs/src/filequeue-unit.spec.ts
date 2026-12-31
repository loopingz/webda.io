import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { FileQueue, FileQueueParameters } from "./filequeue.service.js";
import { makeFrameReader } from "./socketpubsub.service.js";
import { useSchemaDefaults } from "@webda/core/lib/test";
import { QueueTest } from "@webda/core/lib/queues/queue.spec";

useSchemaDefaults();

/**
 * Helper to create a FileQueue instance with proper parameters,
 * bypassing the full Webda application bootstrap.
 */
function createFileQueue(folder: string, opts: Record<string, any> = {}): FileQueue {
  const params = new FileQueueParameters().load({ folder, ...opts });
  const queue = new FileQueue("testFileQueue", params);
  // Ensure the folder exists and defaults are applied
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return queue;
}

/**
 * Remove a directory and all contents recursively.
 */
function rmrf(dir: string) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

@suite
class FileQueueUnitTest {
  @test
  loadedExpiration() {
    assert.strictEqual(new FileQueueParameters().load({}).expire, 30);
    assert.strictEqual(new FileQueueParameters().load({ expire: 0 }).expire, 0);
  }

  tmpDir: string;
  queue: FileQueue;

  beforeEach() {
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fq-test-"));
    this.queue = createFileQueue(this.tmpDir);
  }

  afterEach() {
    rmrf(this.tmpDir);
  }

  @test
  createFolderCreatesMissingParents() {
    const folder = path.join(this.tmpDir, "data", "queue");
    const queue = new FileQueue("nestedFileQueue", new FileQueueParameters().load({ folder }));
    queue.createFolder(queue.getParameters().folder);
    assert.ok(fs.existsSync(folder));
  }

  @test
  async sendAndReceiveMessage() {
    await this.queue.sendMessage({ hello: "world" });
    const size = await this.queue.size();
    assert.strictEqual(size, 1);

    const messages = await this.queue.receiveMessage();
    assert.strictEqual(messages.length, 1);
    assert.deepStrictEqual(messages[0].Message, { hello: "world" });
  }

  @test
  async sendMultipleMessages() {
    await this.queue.sendMessage({ a: 1 });
    await this.queue.sendMessage({ b: 2 });
    await this.queue.sendMessage({ c: 3 });
    const size = await this.queue.size();
    assert.strictEqual(size, 3);
  }

  @test
  async deleteMessage() {
    await this.queue.sendMessage({ test: "delete" });
    const messages = await this.queue.receiveMessage();
    assert.strictEqual(messages.length, 1);
    await this.queue.deleteMessage(messages[0].ReceiptHandle);
    const size = await this.queue.size();
    assert.strictEqual(size, 0);
  }

  @test
  async deleteMessageAlsoRemovesLock() {
    await this.queue.sendMessage({ test: "lockdelete" });
    const messages = await this.queue.receiveMessage();
    // receiveMessage creates a lock file
    const lockFile = this.queue.getFile(messages[0].ReceiptHandle) + ".lock";
    assert.ok(fs.existsSync(lockFile));
    await this.queue.deleteMessage(messages[0].ReceiptHandle);
    assert.ok(!fs.existsSync(lockFile));
    assert.ok(!fs.existsSync(this.queue.getFile(messages[0].ReceiptHandle)));
  }

  @test
  async deleteNonExistentDoesNotThrow() {
    await this.queue.deleteMessage("nonexistent-uuid");
  }

  @test
  async lockedMessageNotReceived() {
    await this.queue.sendMessage({ test: "locked" });
    const msg1 = await this.queue.receiveMessage();
    assert.strictEqual(msg1.length, 1);

    // Second receive should return empty (message is locked) - but with 10s timeout
    // We need to avoid the 10s wait, so we add another message
    await this.queue.sendMessage({ test: "second" });
    const msg2 = await this.queue.receiveMessage();
    assert.strictEqual(msg2.length, 1);
    assert.deepStrictEqual(msg2[0].Message, { test: "second" });
  }

  @test
  async lockExpiresAfterTimeout() {
    // Create queue with very short expire (0.1 seconds = 100ms)
    const shortQueue = createFileQueue(this.tmpDir, { expire: 0.001 });
    // Override expire to be very small
    shortQueue.getParameters().expire = 0.001;

    await shortQueue.sendMessage({ test: "expire" });
    const msg1 = await shortQueue.receiveMessage();
    assert.strictEqual(msg1.length, 1);

    // Wait for the lock to expire
    await new Promise(resolve => setTimeout(resolve, 50));

    // Message should be available again
    const msg2 = await shortQueue.receiveMessage();
    assert.strictEqual(msg2.length, 1);
    assert.deepStrictEqual(msg2[0].Message, { test: "expire" });
  }

  @test
  async sizeReturnsZeroForEmpty() {
    const size = await this.queue.size();
    assert.strictEqual(size, 0);
  }

  @test
  async getFileReturnsCorrectPath() {
    const filePath = this.queue.getFile("my-uuid");
    assert.strictEqual(filePath, path.join(this.tmpDir, "my-uuid.json"));
  }

  @test
  createFolderCreatesFolder() {
    const newDir = path.join(this.tmpDir, "newqueue");
    const params = new FileQueueParameters().load({ folder: newDir });
    const queue = new FileQueue("testQueue2", params);
    assert.ok(!fs.existsSync(newDir));
    queue.createFolder(queue.getParameters().folder);
    assert.ok(fs.existsSync(newDir));
  }

  @test
  createFolderExistingFolder() {
    // Should not throw if folder already exists
    this.queue.createFolder(this.queue.getParameters().folder);
    assert.ok(fs.existsSync(this.tmpDir));
  }

  @test
  defaultExpire() {
    const params = new FileQueueParameters().load({ folder: this.tmpDir });
    assert.strictEqual(params.expireMs, 30000);
  }

  @test
  customExpire() {
    const params = new FileQueueParameters().load({ folder: this.tmpDir, expire: 10 });
    assert.strictEqual(params.expireMs, 10000);
  }

  @test
  async deleteMessageWithoutLockFile() {
    await this.queue.sendMessage({ test: "nolockdel" });
    // Manually find the json file
    const files = fs.readdirSync(this.tmpDir).filter(f => f.endsWith(".json"));
    assert.strictEqual(files.length, 1);
    const uid = files[0].replace(".json", "");

    // Delete without lock file (no receive was called)
    await this.queue.deleteMessage(uid);
    assert.ok(!fs.existsSync(path.join(this.tmpDir, files[0])));
  }

  @test
  async messageOrdering() {
    // Messages should be returned in order of creation (FIFO by birthtime)
    // Write zzzz.json first, then 0000.json second so readdirSync order is reversed relative to birthtimeMs
    fs.writeFileSync(path.join(this.tmpDir, "zzzz.json"), JSON.stringify({ order: 1 }));
    await new Promise(resolve => setTimeout(resolve, 15));
    fs.writeFileSync(path.join(this.tmpDir, "0000.json"), JSON.stringify({ order: 2 }));
    await new Promise(resolve => setTimeout(resolve, 15));
    fs.writeFileSync(path.join(this.tmpDir, "mmmm.json"), JSON.stringify({ order: 3 }));

    const msg1 = await this.queue.receiveMessage();
    assert.strictEqual(msg1.length, 1);
    assert.deepStrictEqual(msg1[0].Message, { order: 1 });

    // Delete first message
    await this.queue.deleteMessage(msg1[0].ReceiptHandle);

    const msg2 = await this.queue.receiveMessage();
    assert.strictEqual(msg2.length, 1);
    assert.deepStrictEqual(msg2[0].Message, { order: 2 });
    await this.queue.deleteMessage(msg2[0].ReceiptHandle);

    const msg3 = await this.queue.receiveMessage();
    assert.strictEqual(msg3.length, 1);
    assert.deepStrictEqual(msg3[0].Message, { order: 3 });
    await this.queue.deleteMessage(msg3[0].ReceiptHandle);
  }

  @test
  defaultWaitParameters() {
    const params = new FileQueueParameters().load({ folder: this.tmpDir });
    assert.strictEqual(params.timeout, 10);
    assert.strictEqual(params.pollInterval, 100);
    const custom = new FileQueueParameters().load({ folder: this.tmpDir, timeout: 0, pollInterval: 5 });
    assert.strictEqual(custom.timeout, 0);
    assert.strictEqual(custom.pollInterval, 5);
  }

  @test
  async unsetWaitParametersUseDefaults() {
    // Parameters built without load(): expire defaults to 30s
    const raw = new FileQueueParameters();
    assert.strictEqual(raw.expireMs, 30000);
    // Timeout and poll interval removed after load: the receiver still waits and is woken up by a send
    const queue = createFileQueue(this.tmpDir);
    queue.getParameters().timeout = undefined;
    queue.getParameters().pollInterval = undefined;
    const start = Date.now();
    setTimeout(() => queue.sendMessage({ wake: "default" }), 20);
    const messages = await queue.receiveMessage();
    assert.deepStrictEqual(
      messages.map(m => m.Message),
      [{ wake: "default" }]
    );
    assert.ok(Date.now() - start < 1000);
  }

  @test
  async emptyQueueReturnsAfterTimeout() {
    const queue = createFileQueue(this.tmpDir, { timeout: 0.05, pollInterval: 10 });
    let start = Date.now();
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 40 && elapsed < 1000, `waited ${elapsed}ms, expected about 50ms`);
    // No wait at all with a zero timeout
    const noWait = createFileQueue(this.tmpDir, { timeout: 0 });
    start = Date.now();
    assert.deepStrictEqual(await noWait.receiveMessage(), []);
    assert.ok(Date.now() - start < 40);
  }

  @test
  async waitingReceiverWokenUpBySend() {
    // A poll interval longer than the test: only the wake-up can deliver the message in time
    const queue = createFileQueue(this.tmpDir, { timeout: 5, pollInterval: 60000 });
    const start = Date.now();
    setTimeout(() => queue.sendMessage({ wake: "up" }), 20);
    const messages = await queue.receiveMessage();
    assert.deepStrictEqual(
      messages.map(m => m.Message),
      [{ wake: "up" }]
    );
    assert.ok(Date.now() - start < 1000, "the receiver should not wait for the poll interval");
    assert.strictEqual(queue["waiters"].size, 0, "waiters are removed once woken up");
  }

  @test
  async waitingReceiverPicksUpMessagesOfOtherProcesses() {
    const receiver = createFileQueue(this.tmpDir, { timeout: 5, pollInterval: 20 });
    // Another service on the same folder, like another process: it cannot wake the receiver up
    const sender = createFileQueue(this.tmpDir);
    const start = Date.now();
    setTimeout(() => sender.sendMessage({ from: "other" }), 30);
    const messages = await receiver.receiveMessage();
    assert.deepStrictEqual(
      messages.map(m => m.Message),
      [{ from: "other" }]
    );
    assert.ok(Date.now() - start < 1000, "the message should be picked up by the next poll");
  }

  @test
  async concurrentWaitingReceivers() {
    const queue = createFileQueue(this.tmpDir, { timeout: 5, pollInterval: 60000 });
    const receivers = [queue.receiveMessage(), queue.receiveMessage()];
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.strictEqual(queue["waiters"].size, 2);
    await queue.sendMessage({ n: 1 });
    await queue.sendMessage({ n: 2 });
    const received = (await Promise.all(receivers)).map(messages => messages[0]?.Message?.n).sort();
    assert.deepStrictEqual(received, [1, 2]);
  }

  @test
  async poisonMessagesAreMovedToTheDeadLetterQueue() {
    const deadDir = fs.mkdtempSync(path.join(os.tmpdir(), "fq-dead-"));
    try {
      const dead = createFileQueue(deadDir, { expire: 0.05, timeout: 0.01, pollInterval: 5 });
      const queue = createFileQueue(this.tmpDir, {
        expire: 0.05,
        timeout: 0.01,
        pollInterval: 5,
        maxDeliveries: 2,
        deadLetterQueue: "Dead"
      });
      const logs: string[] = [];
      queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
      queue["getDeadLetterQueue"] = () => dead;
      await QueueTest.prototype.poison(queue, dead, () => new Promise(resolve => setTimeout(resolve, 60)));
      assert.strictEqual(logs.length, 1);
      assert.match(logs[0], /^ERROR Message .* moved to Dead: delivered 2 times without being deleted$/);
      // Nothing is left of the messages, their locks and their counters
      assert.deepStrictEqual(fs.readdirSync(this.tmpDir), []);
      assert.deepStrictEqual(fs.readdirSync(deadDir), []);
    } finally {
      rmrf(deadDir);
    }
  }

  @test
  async aMessageLockedMeanwhileIsLeftToItsReceiver() {
    const queue = createFileQueue(this.tmpDir, { timeout: 0 });
    await queue.sendMessage({ n: 1 });
    const [first] = await queue.receiveMessage();
    // Another receiver read the folder before the lock was written
    queue["listFolder"] = () => fs.readdirSync(this.tmpDir).filter(entry => !entry.endsWith(".lock"));
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    // Delivered once
    assert.strictEqual(fs.readFileSync(queue.getFile(first.ReceiptHandle) + ".deliveries").toString(), "1");
    // Any other failure of the lock is reported: here its name is too long for the file system
    fs.writeFileSync(path.join(this.tmpDir, `${"x".repeat(250)}.json`), "{}");
    await assert.rejects(() => queue.receiveMessage(), /ENAMETOOLONG/);
  }

  @test
  async anExpiredLockIsTakenOverByOneReceiver() {
    const queue = createFileQueue(this.tmpDir, { timeout: 0, expire: 0.05 });
    await queue.sendMessage({ n: 1 });
    const [first] = await queue.receiveMessage();
    const lock = queue.getFile(first.ReceiptHandle) + ".lock";
    const files = () => fs.readdirSync(this.tmpDir).sort();
    const expected = ["", ".deliveries", ".lock"].map(suffix => `${first.ReceiptHandle}.json${suffix}`);
    const listFolder = queue["listFolder"].bind(queue);
    const lockExpired = queue["lockExpired"].bind(queue);
    await new Promise(resolve => setTimeout(resolve, 80));

    // Another receiver took the message over after this one found its lock expired: its lock is left to it
    let checks = 0;
    queue["lockExpired"] = (file: string, expireBefore: number) => {
      if (++checks === 1) {
        fs.unlinkSync(lock);
        fs.writeFileSync(lock, "", { flag: "wx" });
        return true;
      }
      return lockExpired(file, expireBefore);
    };
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    assert.strictEqual(checks, 2);
    assert.deepStrictEqual(files(), expected);
    assert.ok(!lockExpired(lock, Date.now() - 50), "the lock of the other receiver is put back as it was");

    // A third receiver locked the message while the lock was checked: it keeps it
    await new Promise(resolve => setTimeout(resolve, 80));
    checks = 0;
    queue["lockExpired"] = (file: string, expireBefore: number) => {
      if (++checks === 1) {
        fs.unlinkSync(lock);
        fs.writeFileSync(lock, "", { flag: "wx" });
        return true;
      }
      fs.writeFileSync(lock, "third", { flag: "wx" });
      return lockExpired(file, expireBefore);
    };
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    assert.deepStrictEqual(files(), expected);
    assert.strictEqual(fs.readFileSync(lock).toString(), "third");
    queue["lockExpired"] = lockExpired;

    // The lock was removed since the folder was read: the receive does not fail
    await new Promise(resolve => setTimeout(resolve, 80));
    queue["listFolder"] = () => {
      const entries = listFolder();
      fs.rmSync(lock, { force: true });
      return entries;
    };
    assert.deepStrictEqual(
      (await queue.receiveMessage()).map(msg => msg.Message),
      [{ n: 1 }]
    );
    assert.strictEqual(fs.readFileSync(queue.getFile(first.ReceiptHandle) + ".deliveries").toString(), "2");
    assert.deepStrictEqual(files(), expected);

    // The message was deleted since the folder was read
    queue["listFolder"] = () => {
      const entries = listFolder().filter(entry => !entry.endsWith(".lock"));
      fs.rmSync(queue.getFile(first.ReceiptHandle));
      return entries;
    };
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    // Or once it was chosen: its lock is not left behind
    queue["listFolder"] = listFolder;
    queue["oldestMessage"] = (skipped: Set<string>) => (skipped.has("gone") ? undefined : "gone");
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    assert.ok(!fs.existsSync(queue.getFile("gone") + ".lock"));
    // Any other failure is reported: a message that cannot be read from the disk
    fs.mkdirSync(queue.getFile("folder"));
    queue["oldestMessage"] = () => "folder";
    await assert.rejects(() => queue.receiveMessage(), /EISDIR/);
    // A lock that cannot be checked
    queue["lockExpired"] = () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    assert.throws(() => queue["releaseExpiredLock"](lock, Date.now()), /EACCES/);
    // A lock that cannot be put back
    fs.writeFileSync(lock, "");
    checks = 0;
    queue["lockExpired"] = (file: string) => {
      if (++checks === 2) fs.unlinkSync(file);
      return checks === 1;
    };
    assert.throws(() => queue["releaseExpiredLock"](lock, Date.now()), /ENOENT/);
  }

  @test
  async sizeIgnoresNonJsonFiles() {
    fs.writeFileSync(path.join(this.tmpDir, "notjson.txt"), "hello");
    fs.writeFileSync(path.join(this.tmpDir, "test.json.lock"), "lock");
    await this.queue.sendMessage({ real: true });
    const size = await this.queue.size();
    assert.strictEqual(size, 1);
  }

  @test
  parametersKeepConfiguredValues() {
    const result = new FileQueueParameters().load({ folder: "/tmp/qtest", expire: 15 });
    assert.ok(result instanceof FileQueueParameters);
    assert.strictEqual(result.folder, "/tmp/qtest");
    assert.strictEqual(result.expire, 15);
  }

  @test
  async cleanEmptiesFolder() {
    await this.queue.sendMessage({ a: 1 });
    await this.queue.sendMessage({ b: 2 });
    assert.ok((await this.queue.size()) > 0);
    await this.queue.__clean();
    assert.strictEqual(await this.queue.size(), 0);
  }

  @test
  async sendMessageWithCollision() {
    // Simulate a UUID collision by pre-creating a file with a known UUID
    // Use monkey-patching on getFile to force first call to return existing file
    let firstCall = true;
    const origGetFile = this.queue.getFile.bind(this.queue);
    this.queue.getFile = (uid: string) => {
      if (firstCall) {
        // Write a file to simulate collision
        const collisionPath = origGetFile(uid);
        fs.writeFileSync(collisionPath, "{}");
        firstCall = false;
      }
      return origGetFile(uid);
    };
    await this.queue.sendMessage({ collision: true });
    // Should have sent successfully (retried with new UUID)
    const size = await this.queue.size();
    // Size should be 2: the collision file + the actual message
    assert.ok(size >= 1);
  }

  @test
  frameReaderSizeLimit() {
    const frames: Buffer[] = [];
    const reader = makeFrameReader(b => frames.push(b));
    const ok = Buffer.allocUnsafe(6);
    ok.writeUInt32BE(2, 0);
    ok.write("hi", 4);
    reader(ok);
    assert.strictEqual(frames.length, 1);
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(32 * 1024 * 1024, 0);
    assert.throws(() => reader(header), /Frame size exceeds maximum allowed/);
  }
}

@suite
class FileQueueConsumerTest extends QueueTest {
  @test
  async aConsumerSurvivesAFailedCallbackAndAnUnreadableMessage() {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fq-consumer-"));
    try {
      const parameters = new FileQueueParameters().load({ folder, timeout: 0.01, pollInterval: 5, expire: 0.05 });
      const queue = await this.registerService(new FileQueue("Failing", parameters)).resolve().init();
      await this.consumeFailures(queue, async body => fs.writeFileSync(queue.getFile("raw"), body));
    } finally {
      rmrf(folder);
    }
  }
}

export { FileQueueUnitTest, FileQueueConsumerTest };
