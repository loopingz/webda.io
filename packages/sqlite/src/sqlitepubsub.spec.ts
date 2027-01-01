import { WebdaApplicationTest } from "@webda/core/lib/test";
import { useCore } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { __resetDatabases, acquireDatabase, releaseDatabase } from "./dbregistry.js";
import { SQLitePubSubParameters, SQLitePubSubService } from "./sqlitepubsub.service.js";

/**
 * Wait for `predicate()` to return true, polling every `intervalMs` for up to `timeoutMs`
 * @param predicate - condition to wait for
 * @param timeoutMs - maximum total wait
 * @param intervalMs - poll interval
 */
async function waitFor(predicate: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

@suite
class SQLitePubSubTest extends WebdaApplicationTest {
  services: SQLitePubSubService[] = [];
  dir = mkdtempSync(join(tmpdir(), "webda-sqlite-pubsub-"));

  async afterEach() {
    for (const s of this.services) {
      await s.stop();
    }
    this.services = [];
    __resetDatabases();
    await super.afterEach();
  }

  async afterAll() {
    rmSync(this.dir, { recursive: true, force: true });
    await super.afterAll();
  }

  /**
   * @param name - service name
   * @param overrides - parameter overrides
   * @returns the initialized service, on the shared in-memory "bus" database by default
   */
  async makePeer(name: string, overrides: Partial<SQLitePubSubParameters> = {}): Promise<SQLitePubSubService> {
    const service = new SQLitePubSubService(
      name,
      new SQLitePubSubParameters().load({ database: { name: "bus" }, pollInterval: 20, ...overrides })
    );
    this.registerService(service as any, name);
    await service.resolve().init();
    this.services.push(service);
    return service;
  }

  @test
  async publishAndSubscribeRoundTrip() {
    const pub = await this.makePeer("pub", { channel: "basic" });
    const sub = await this.makePeer("sub", { channel: "basic" });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    await pub.sendMessage("hello");
    await pub.sendMessage("world");
    await waitFor(() => received.length >= 2);
    assert.deepStrictEqual(received, ["hello", "world"]);
    handle.cancel();
  }

  @test
  async multipleSubscribersBothReceive() {
    const pub = await this.makePeer("pub", { channel: "fanout" });
    const subA = await this.makePeer("subA", { channel: "fanout" });
    const subB = await this.makePeer("subB", { channel: "fanout" });
    const a: number[] = [];
    const b: number[] = [];
    const hA = subA.consume(async (n: number) => {
      a.push(n);
    });
    const hB = subB.consume(async (n: number) => {
      b.push(n);
    });
    for (let i = 0; i < 3; i++) await pub.sendMessage(i);
    await waitFor(() => a.length >= 3 && b.length >= 3);
    assert.deepStrictEqual(a, [0, 1, 2]);
    assert.deepStrictEqual(b, [0, 1, 2]);
    hA.cancel();
    hB.cancel();
  }

  @test
  async subscriberOnlyGetsMessagesPublishedAfterSubscribing() {
    const pub = await this.makePeer("pub", { channel: "late" });
    await pub.sendMessage("before");
    const sub = await this.makePeer("sub", { channel: "late" });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    await pub.sendMessage("after");
    await waitFor(() => received.length >= 1);
    await new Promise(r => setTimeout(r, 100));
    assert.deepStrictEqual(received, ["after"]);
    handle.cancel();
  }

  @test
  async otherChannelDoesNotReceive() {
    const pub = await this.makePeer("pub", { channel: "chan_a" });
    const sub = await this.makePeer("sub", { channel: "chan_b" });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    await pub.sendMessage("not for you");
    await new Promise(r => setTimeout(r, 150));
    assert.deepStrictEqual(received, []);
    handle.cancel();
  }

  @test
  async cancelStopsDelivery() {
    const pub = await this.makePeer("pub", { channel: "cancel" });
    const sub = await this.makePeer("sub", { channel: "cancel" });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    await pub.sendMessage("first");
    await waitFor(() => received.length >= 1);
    handle.cancel();
    await pub.sendMessage("after-cancel");
    await new Promise(r => setTimeout(r, 150));
    assert.deepStrictEqual(received, ["first"]);
  }

  @test
  async callbackErrorDoesNotStopTheLoop() {
    const pub = await this.makePeer("pub", { channel: "errors" });
    const sub = await this.makePeer("sub", { channel: "errors" });
    const received: number[] = [];
    const handle = sub.consume(async (n: number) => {
      if (n === 1) throw new Error("boom");
      received.push(n);
    });
    for (const n of [1, 2]) await pub.sendMessage(n);
    await waitFor(() => received.length >= 1);
    assert.deepStrictEqual(received, [2]);
    handle.cancel();
  }

  @test
  async malformedPayloadDoesNotStopDelivery() {
    const sub = await this.makePeer("sub", { channel: "malformed" });
    const received: string[] = [];
    const handle = sub.consume(async message => {
      received.push(message);
    });
    await (sub as any).handle.client.query(
      "INSERT INTO webda_pubsub (channel, payload, created_at) VALUES (?1, ?2, ?3)",
      ["malformed", "{invalid", Date.now()]
    );
    (sub as any).poll(true);
    await sub.sendMessage("valid");
    await waitFor(() => received.length === 1);
    assert.deepStrictEqual(received, ["valid"]);
    handle.cancel();
  }

  @test
  async eventPrototypeRehydratesPlainJson() {
    class Wrapped {
      value!: string;
      shout() {
        return this.value.toUpperCase();
      }
    }
    const pub = await this.makePeer("pub", { channel: "proto" });
    const sub = await this.makePeer("sub", { channel: "proto" });
    const received: Wrapped[] = [];
    const handle = sub.consume(async (msg: Wrapped) => {
      received.push(msg);
    }, Wrapped);
    await pub.sendMessage({ value: "hi" } as any);
    await waitFor(() => received.length >= 1);
    assert.ok(received[0] instanceof Wrapped);
    assert.strictEqual(received[0].shout(), "HI");
    handle.cancel();
  }

  @test
  async largePayloadGoesThrough() {
    const pub = await this.makePeer("pub", { channel: "big" });
    const sub = await this.makePeer("sub", { channel: "big" });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    await pub.sendMessage("x".repeat(20000));
    await waitFor(() => received.length >= 1);
    assert.strictEqual(received[0].length, 20000);
    handle.cancel();
  }

  @test
  async retentionPurgesOldMessages() {
    const pub = await this.makePeer("pub", { channel: "purge", retention: 1 });
    let now = Date.now();
    (pub as any).now = () => now;
    await pub.sendMessage("old");
    now += 2000;
    await pub.sendMessage("new");
    const rows = await (pub as any).handle.client.query("SELECT payload FROM webda_pubsub ORDER BY id");
    assert.deepStrictEqual(
      rows.rows.map((r: any) => JSON.parse(r.payload)),
      ["new"]
    );
  }

  @test
  async sizeAlwaysReturnsZeroAndSendingBeforeInitThrows() {
    const sub = await this.makePeer("sub");
    assert.strictEqual(await sub.size(), 0);
    const orphan = new SQLitePubSubService("orphan", new SQLitePubSubParameters().load({}));
    await assert.rejects(() => orphan.sendMessage("nope"), /not connected/);
    const bad = new SQLitePubSubService("bad", new SQLitePubSubParameters().load({ table: "bad-table" }));
    await assert.rejects(() => bad.resolve().init(), /Invalid table name/);
    // Poll error handling and stop with active subscriber timer
    sub.consume(async () => {});
    const origTable = sub.getParameters().table;
    sub.getParameters().table = "nonexistent_table";
    (sub as any).poll(true);
    sub.getParameters().table = origTable;
    await sub.stop();
  }

  @test
  async crossProcessDeliveryInFileMode() {
    const path = join(this.dir, "bus.sqlite");
    // A burst larger than batchSize from another process must be drained in full
    const sub = await this.makePeer("sub", {
      database: undefined,
      persistence: { path },
      channel: "xproc",
      batchSize: 100
    });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    const script = join(this.dir, "publish.mjs");
    writeFileSync(
      script,
      `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
const insert = db.prepare("INSERT INTO webda_pubsub (channel, payload, created_at) VALUES (?, ?, ?)");
db.exec("BEGIN");
for (let i = 0; i < 250; i++) insert.run("xproc", JSON.stringify("from child " + i), Date.now());
db.exec("COMMIT");
db.close();
`
    );
    await promisify(execFile)(process.execPath, ["--no-warnings", script, path]);
    await waitFor(() => received.length >= 250);
    assert.strictEqual(received.length, 250);
    assert.strictEqual(received[0], "from child 0");
    assert.strictEqual(received[249], "from child 249");
    handle.cancel();
  }

  @test
  async tablesOfTheSameDatabaseAreIndependent() {
    const pub = await this.makePeer("pub", { channel: "tables", table: "bus_a" });
    const sub = await this.makePeer("sub", { channel: "tables", table: "bus_a" });
    const other = await this.makePeer("other", { channel: "tables", table: "bus_b" });
    const received: string[] = [];
    const handle = sub.consume(async (msg: string) => {
      received.push(msg);
    });
    await other.sendMessage("other table");
    await pub.sendMessage("same table");
    await waitFor(() => received.length >= 1);
    await new Promise(r => setTimeout(r, 50));
    assert.deepStrictEqual(received, ["same table"]);
    handle.cancel();
  }

  @test
  async cancelKeepsTheOtherSubscriptions() {
    const peer = await this.makePeer("peer", { channel: "several" });
    const first: string[] = [];
    const second: string[] = [];
    const firstHandle = peer.consume(async (msg: string) => {
      first.push(msg);
    });
    const secondHandle = peer.consume(async (msg: string) => {
      second.push(msg);
    });
    await peer.sendMessage("both");
    await waitFor(() => first.length >= 1 && second.length >= 1);
    await firstHandle.cancel();
    await peer.sendMessage("second only");
    await waitFor(() => second.length >= 2);
    assert.deepStrictEqual(first, ["both"]);
    assert.deepStrictEqual(second, ["both", "second only"]);
    await secondHandle.cancel();
  }

  @test
  async tableIsNotCreatedWithoutAutoCreateTable() {
    const peer = await this.makePeer("manual", { database: { name: "manual" }, autoCreateTable: false });
    await assert.rejects(() => peer.sendMessage("lost"), /no such table/);
  }

  @test
  async aMessageOnlyFillsTheData() {
    class Order {
      id!: string;
      isValid() {
        return true;
      }
    }
    const pub = await this.makePeer("pub", { channel: "data" });
    const sub = await this.makePeer("sub", { channel: "data" });
    const received: any[] = [];
    const handle = sub.consume(async (msg: any) => {
      received.push(msg);
    }, Order);
    await pub.sendMessage(JSON.parse('{"id":"o1","__proto__":{"admin":true},"isValid":"no"}'));
    await waitFor(() => received.length >= 1);
    assert.ok(received[0] instanceof Order);
    assert.deepStrictEqual(
      [received[0].id, (received[0] as any).admin, received[0].isValid()],
      ["o1", undefined, true]
    );
    handle.cancel();
  }

  @test
  async releasesWhatAFailedInitOpened() {
    const service = new SQLitePubSubService(
      "retried",
      new SQLitePubSubParameters().load({ database: { name: "retried" } })
    );
    this.registerService(service as any, "retried");
    this.services.push(service);
    service.resolve();
    // A read-only database, a full disk...
    const holder: any = await acquireDatabase(service.getParameters(), "retried");
    const query = holder.client.query;
    holder.client.query = async () => {
      throw new Error("disk is full");
    };
    const held = holder.refCount;
    await assert.rejects(() => service.init(), /disk is full/);
    assert.strictEqual(holder.refCount, held);
    holder.client.query = query;
    await service.retryInit();
    assert.strictEqual(holder.refCount, held + 1);
    await service.sendMessage({ n: 1 });
    releaseDatabase(holder);
  }

  @test
  async stopWaitsForTheCallbacksInProgress() {
    const parameters: any = useCore().getParameters();
    const { stopTimeout } = parameters;
    parameters.stopTimeout = 300;
    try {
      const pub = await this.makePeer("pub", { channel: "stop" });
      const sub = await this.makePeer("sub", { channel: "stop" });
      let started = 0;
      let ended = 0;
      let release: () => void = () => {};
      sub.consume(async () => {
        started++;
        await new Promise<void>(resolve => (release = resolve));
        ended++;
      });
      await pub.sendMessage("one");
      await waitFor(() => started === 1);
      // The application waits for the service while a callback is in progress
      assert.strictEqual(sub.getStopTimeout(), 300);
      assert.strictEqual(pub.getStopTimeout(), 0);
      let stopped = false;
      const stop = sub.stop().then(() => (stopped = true));
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.strictEqual(stopped, false);
      release();
      await stop;
      assert.strictEqual(ended, 1);
      assert.strictEqual(sub.getStopTimeout(), 0);

      // For the stopTimeout of the application at most
      const late = await this.makePeer("late", { channel: "stop" });
      late.consume(async () => {
        started++;
        await new Promise<void>(() => {});
      });
      await pub.sendMessage("two");
      await waitFor(() => started === 2);
      const begin = Date.now();
      await late.stop();
      assert.ok(Date.now() - begin >= 250, "the callback in progress was not waited for");
    } finally {
      parameters.stopTimeout = stopTimeout;
    }
  }
}
