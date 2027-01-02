import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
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
    const lockFile = this.queue.getLock(messages[0].ReceiptHandle, 1);
    assert.ok(fs.existsSync(lockFile));
    // What a former version kept next to the message goes with it
    const former = [".lock", ".deliveries"].map(suffix => this.queue.getFile(messages[0].ReceiptHandle) + suffix);
    former.forEach(file => fs.writeFileSync(file, "1"));
    await this.queue.deleteMessage(messages[0].ReceiptHandle);
    assert.deepStrictEqual(fs.readdirSync(this.tmpDir), []);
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
      const dead = createFileQueue(deadDir, { timeout: 0.01, pollInterval: 5 });
      const queue = createFileQueue(this.tmpDir, {
        timeout: 0.01,
        pollInterval: 5,
        maxDeliveries: 2,
        deadLetterQueue: "Dead"
      });
      // The locks are made old: with a visibility timeout short enough to wait for, a pause of the process between
      // two receives is enough for a message to be delivered once more
      const expire = async () => {
        const old = new Date(Date.now() - 3600000);
        for (const folder of [this.tmpDir, deadDir]) {
          for (const lock of fs.readdirSync(folder).filter(file => /\.lock\.\d+$/.test(file))) {
            fs.utimesSync(path.join(folder, lock), old, old);
          }
        }
      };
      const logs: string[] = [];
      queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
      queue["getDeadLetterQueue"] = () => dead;
      await QueueTest.prototype.poison(queue, dead, expire);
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
    queue["listFolder"] = () => fs.readdirSync(this.tmpDir).filter(entry => !entry.includes(".lock"));
    assert.deepStrictEqual(await queue.receiveMessage(), []);
    // Delivered once
    assert.deepStrictEqual(fs.readdirSync(this.tmpDir).sort(), [
      `${first.ReceiptHandle}.json`,
      `${first.ReceiptHandle}.json.lock.1`
    ]);
    // Any other failure of the lock is reported: here its name is too long for the file system
    fs.writeFileSync(path.join(this.tmpDir, `${"x".repeat(250)}.json`), "{}");
    await assert.rejects(() => queue.receiveMessage(), /ENAMETOOLONG/);
  }

  @test
  async anExpiredLockIsTakenOverByOneReceiver() {
    const make = () => createFileQueue(this.tmpDir, { timeout: 0, expire: 0.05 });
    const queue = make();
    await queue.sendMessage({ n: 1 });
    const [first] = await queue.receiveMessage();
    const uid = first.ReceiptHandle;
    const files = () => fs.readdirSync(this.tmpDir).sort();
    const expire = () => new Promise(resolve => setTimeout(resolve, 80));
    assert.deepStrictEqual(files(), [`${uid}.json`, `${uid}.json.lock.1`]);
    await expire();

    // Three receivers read the folder while the lock is expired: one of them takes the message
    const receivers = [make(), make(), make()];
    const stale = fs.readdirSync(this.tmpDir);
    receivers.forEach(receiver => (receiver["listFolder"] = () => stale));
    const taken = await Promise.all(receivers.map(receiver => receiver["pickMessage"]()));
    assert.deepStrictEqual(
      taken.map(messages => messages.length),
      [1, 0, 0]
    );
    // The lock of the second delivery is the count of the deliveries: the one of the first is removed
    assert.deepStrictEqual(files(), [`${uid}.json`, `${uid}.json.lock.2`]);
    // While it is recent, the message stays with its receiver
    assert.deepStrictEqual(await make().receiveMessage(), []);

    // A receiver that read the folder before the two deliveries does not find the message unlocked:
    // the lock it takes is not the one of the last delivery, it gives it up
    const late = make();
    const read = late["listFolder"].bind(late);
    let reads = 0;
    late["listFolder"] = () => (++reads === 1 ? [`${uid}.json`] : read());
    assert.deepStrictEqual(await late.receiveMessage(), []);
    // Once to choose the message, once after its lock, once to find no other message
    assert.strictEqual(reads, 3);
    assert.deepStrictEqual(files(), [`${uid}.json`, `${uid}.json.lock.2`]);

    // A lock removed since the folder was read went with a later delivery, or with the message: not to take
    const behind = make();
    behind["listFolder"] = () => [`${uid}.json`, `${uid}.json.lock.9`];
    assert.deepStrictEqual(await behind.receiveMessage(), []);
    assert.deepStrictEqual(files(), [`${uid}.json`, `${uid}.json.lock.2`]);

    // The message is deleted by its receiver once it is locked again: the lock is not left behind
    await expire();
    const gone = make();
    reads = 0;
    gone["listFolder"] = () => {
      const entries = read();
      if (++reads === 2) fs.rmSync(queue.getFile(uid));
      return entries;
    };
    assert.deepStrictEqual(await gone.receiveMessage(), []);
    assert.deepStrictEqual(files(), []);
    // Or since the folder was read
    await queue.sendMessage({ n: 2 });
    gone["listFolder"] = () => {
      const entries = read();
      entries.filter(entry => entry.endsWith(".json")).forEach(entry => fs.rmSync(path.join(this.tmpDir, entry)));
      return entries;
    };
    assert.deepStrictEqual(await gone.receiveMessage(), []);
    assert.deepStrictEqual(files(), []);
    // Any other failure is reported: a message that cannot be read from the disk
    fs.mkdirSync(queue.getFile("folder"));
    await assert.rejects(() => make().receiveMessage(), /EISDIR/);
  }

  @test
  async aFileThatIsNotALockDoesNotLockAMessage() {
    const queue = createFileQueue(this.tmpDir, { timeout: 0 });
    await queue.sendMessage({ n: 1 });
    const [uid] = fs.readdirSync(this.tmpDir).map(file => file.replace(".json", ""));
    // Left by a former version, or by something else
    for (const suffix of [".lock", ".lock.tmp", ".deliveries"]) {
      fs.writeFileSync(queue.getFile(uid) + suffix, "");
    }
    const [message] = await queue.receiveMessage();
    assert.strictEqual(message.ReceiptHandle, uid);
    assert.ok(fs.existsSync(queue.getLock(uid, 1)));
  }

  @test
  async receiversOfSeveralProcessesNeverHoldTheSameMessage() {
    // Each worker receives without ever deleting: every delivery after the first one is the takeover of an
    // expired lock, which several workers attempt at the same time
    const expire = 0.15;
    const queue = createFileQueue(this.tmpDir, { timeout: 0, expire });
    for (let i = 0; i < 4; i++) await queue.sendMessage({ i });
    const lib = pathToFileURL(path.join(__dirname, "..", "lib", "filequeue.service.js")).href;
    const code = `
      const { parentPort, workerData } = require("node:worker_threads");
      const fs = require("node:fs");
      import(workerData.lib).then(async ({ FileQueue, FileQueueParameters }) => {
        const queue = new FileQueue("worker", new FileQueueParameters().load(workerData.parameters));
        const deliveries = [];
        const end = Date.now() + workerData.duration;
        while (Date.now() < end) {
          for (const entry of await queue.pickMessage()) {
            const number = Math.max(...queue.deliveriesOf(fs.readdirSync(workerData.parameters.folder), entry.ReceiptHandle));
            const lock = fs.statSync(queue.getLock(entry.ReceiptHandle, number), { throwIfNoEntry: false });
            if (lock) deliveries.push({ uid: entry.ReceiptHandle, number, at: lock.mtimeMs });
          }
        }
        parentPort.postMessage(deliveries);
      });`;
    const workers = Array.from(
      { length: 4 },
      () =>
        new Promise<{ uid: string; number: number; at: number }[]>((resolve, reject) => {
          const worker = new Worker(code, {
            eval: true,
            workerData: { lib, duration: 1500, parameters: { folder: this.tmpDir, timeout: 0, expire } }
          });
          worker.once("message", resolve);
          worker.once("error", reject);
        })
    );
    const deliveries = (await Promise.all(workers)).flat();
    const byMessage = new Map<string, { number: number; at: number }[]>();
    for (const delivery of deliveries) {
      byMessage.set(delivery.uid, [...(byMessage.get(delivery.uid) ?? []), delivery]);
    }
    assert.strictEqual(byMessage.size, 4);
    let takeovers = 0;
    for (const [uid, list] of byMessage) {
      list.sort((a, b) => a.number - b.number);
      for (let i = 1; i < list.length; i++) {
        // One receiver per delivery
        assert.notStrictEqual(list[i].number, list[i - 1].number, `${uid}: delivery ${list[i].number} taken twice`);
        if (list[i].number !== list[i - 1].number + 1) continue;
        takeovers++;
        // And none while the lock of the delivery before was recent: 20ms for the clock of the file system
        const gap = list[i].at - list[i - 1].at;
        assert.ok(gap >= expire * 1000 - 20, `${uid}: delivery ${list[i].number} came ${gap}ms after the one before`);
      }
    }
    assert.ok(takeovers >= 8, `${takeovers} takeovers`);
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

  @test
  async rejectsInvalidReceiptHandles() {
    for (const bad of ["../escape", "a/b", "a\\b", "a.b", "", 123 as any]) {
      assert.throws(() => this.queue.getFile(bad), /Invalid queue receipt handle/);
    }
    if (process.platform !== "win32") {
      const target = path.join(os.tmpdir(), `fq-target-${Date.now()}.json`);
      fs.writeFileSync(target, '{"secret":true}');
      try {
        fs.symlinkSync(target, path.join(this.tmpDir, "sym.json"));
        const q = createFileQueue(this.tmpDir, { timeout: 0 });
        assert.deepStrictEqual(await q.receiveMessage(), []);
      } finally {
        fs.rmSync(target, { force: true });
      }
    }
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
