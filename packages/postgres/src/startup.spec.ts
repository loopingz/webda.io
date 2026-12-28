import { suite, test, timeout } from "@webda/test";
import { WebdaApplicationTest, type TestApplication } from "@webda/core/lib/test";
import { runWithInstanceStorage } from "@webda/core";
import * as assert from "node:assert";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { PostgresListener } from "./pglisten.js";
import { PostgresPubSubParameters, PostgresPubSubService } from "./postgrespubsub.service.js";
import { PostgresQueueParameters, PostgresQueueService } from "./postgresqueue.service.js";
import { PostgresRelationalParameters, PostgresRelationalStore } from "./postgresrelationalstore.service.js";
import { PostgresParameters, PostgresStore } from "./postgresstore.service.js";

/** The database behind an address that can be down, mute or up */
class Gate {
  port = 0;
  mute = false;
  /** Connections of the clients still open */
  connections = new Set<Socket>();
  /** Connections accepted since the creation */
  accepted = 0;
  protected server?: Server;

  /** Accept the connections, on the same port as before */
  async open(): Promise<void> {
    this.server = createServer(client => {
      this.accepted++;
      this.connections.add(client);
      client.on("error", () => {});
      client.on("close", () => this.connections.delete(client));
      if (this.mute) {
        client.resume();
        return;
      }
      const database = connect(Number(process.env.PGPORT || 5432), process.env.PGHOST || "localhost");
      database.on("error", () => client.destroy());
      database.on("close", () => client.destroy());
      client.on("close", () => database.destroy());
      client.pipe(database).pipe(client);
    });
    await new Promise<void>(resolve => this.server!.listen(this.port, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Refuse the connections and cut the current ones */
  async close(): Promise<void> {
    const closed = new Promise(resolve => this.server!.close(resolve));
    this.connections.forEach(client => client.destroy());
    await closed;
  }
}

/**
 * Let the time pass, longer than the delays of a reconnection
 * @param ms - milliseconds
 */
const wait = (ms = 1000) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Wait for a condition
 * @param condition - the condition
 */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) await wait(10);
  assert.ok(condition());
}

/** Services of the package that connect in their `init()` */
const ACCESSORIES: Record<string, any> = {
  "pub/sub": { type: "Webda/PostgresPubSub", channel: "webda_test_startup", reconnectDelay: 10 },
  queue: { type: "Webda/PostgresQueue", table: "webda_test_startup_queue", usePool: false },
  "queue of a shared pool": { type: "Webda/PostgresQueue", table: "webda_test_startup_queue", usePool: true },
  store: { type: "Webda/PostgresStore", table: "webda_test_startup_store", models: ["Webda/User"], usePool: false },
  "store of a shared pool": {
    type: "Webda/PostgresStore",
    table: "webda_test_startup_store",
    models: ["Webda/User"],
    usePool: true
  },
  "relational store": { type: "Webda/PostgresRelationalStore", models: ["Webda/User"], usePool: false }
};

/** An application started while its database is down */
@suite
class PostgresStartupTest extends WebdaApplicationTest {
  accessory: any;
  gate: Gate;

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return { version: 4, parameters: { ignoreBeans: true }, services: { Accessory: this.accessory } };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    // The classes of the sources instead of the compiled ones
    for (const [type, service, parameters] of <[string, any, any][]>[
      ["PostgresPubSub", PostgresPubSubService, PostgresPubSubParameters],
      ["PostgresQueue", PostgresQueueService, PostgresQueueParameters],
      ["PostgresStore", PostgresStore, PostgresParameters],
      ["PostgresRelationalStore", PostgresRelationalStore, PostgresRelationalParameters]
    ]) {
      class Source extends service {
        /**
         * @param params - the configuration
         * @returns the parameters
         */
        static createConfiguration(params: any): any {
          return new parameters().load(params);
        }
      }
      app.addModda(`Webda/${type}`, Source as any);
    }
  }

  /** Each test starts its own applications */
  async beforeAll(): Promise<void> {}

  /** The database is down */
  async beforeEach(): Promise<void> {
    this.gate = new Gate();
    await this.gate.open();
    await this.gate.close();
  }

  /**
   * Start an application whose database is down, then try twice more
   * @param accessory - the service using the database
   * @param run - called with the Core once the three attempts failed
   */
  async startDown(accessory: any, run: (core: any) => Promise<void>): Promise<void> {
    this.accessory = {
      ...accessory,
      postgresqlServer: {
        host: "127.0.0.1",
        port: this.gate.port,
        user: "webda.io",
        database: "webda.io",
        password: "webda.io",
        connectionTimeoutMillis: 1500
      }
    };
    await runWithInstanceStorage({}, async () => {
      const core: any = await this.buildWebda();
      try {
        await core.init();
        // The test makes the attempts
        clearTimeout(core.retryTimer);
        for (let i = 0; i < 2; i++) await core.retryFailedServices();
        assert.deepStrictEqual(Object.keys(core.initErrors), ["Accessory"]);
        await run(core);
      } finally {
        await core.stop();
      }
    });
  }

  @test
  @timeout(30000)
  async aMessageArrivesOnceAfterAnOutage() {
    await this.startDown(ACCESSORIES["pub/sub"], async core => {
      const pubsub = core.getService("Accessory");
      const received: string[] = [];
      pubsub.consume(async (message: string) => received.push(message));
      await this.gate.open();
      await core.retryFailedServices();
      assert.deepStrictEqual(core.initErrors, {});
      await wait();
      assert.strictEqual(this.gate.connections.size, 1, "one LISTEN connection");
      await pubsub.sendMessage("hello");
      await until(() => received.length > 0);
      await wait();
      assert.deepStrictEqual(received, ["hello"]);
      await core.stop();
      await until(() => this.gate.connections.size === 0);
      const { accepted } = this.gate;
      await wait();
      assert.strictEqual(this.gate.accepted, accepted, "nothing connects after stop()");
      await this.gate.close();
    });
  }

  @test
  @timeout(120000)
  async nothingStaysOpen() {
    for (const [name, accessory] of Object.entries(ACCESSORIES)) {
      // Back, then stopped
      await this.startDown(accessory, async core => {
        await this.gate.open();
        await core.retryFailedServices();
        assert.deepStrictEqual(core.initErrors, {}, name);
        await core.stop();
        await until(() => this.gate.connections.size === 0);
        await this.gate.close();
      });
      // Stopped before the database is back
      await this.startDown(accessory, async core => {
        await core.stop();
        this.gate.accepted = 0;
        await this.gate.open();
        await wait();
        assert.strictEqual(this.gate.accepted, 0, `${name} connects after stop()`);
        await this.gate.close();
      });
      // Stopped during an attempt, the database accepting the connection without answering
      await this.startDown(accessory, async core => {
        this.gate.mute = true;
        this.gate.accepted = 0;
        await this.gate.open();
        const attempt = core.retryFailedServices();
        await until(() => this.gate.accepted > 0);
        await core.stop();
        await attempt;
        await until(() => this.gate.connections.size === 0);
        const { accepted } = this.gate;
        await wait();
        assert.strictEqual(this.gate.accepted, accepted, `${name} connects after stop()`);
        await this.gate.close();
        this.gate.mute = false;
      });
    }
  }

  @test
  @timeout(30000)
  async aConnectionThatDoesNotListenIsClosed() {
    await this.gate.open();
    const listener = (channel: string, reconnectDelay = 60000) =>
      new PostgresListener(
        { host: "127.0.0.1", port: this.gate.port, user: "webda.io", database: "webda.io", password: "webda.io" },
        channel,
        { name: "TestListener", reconnectDelay, onNotification: () => {} }
      );
    // A reserved word: the server refuses LISTEN
    const refused = listener("select");
    await assert.rejects(() => refused.connect(), /syntax error/);
    await until(() => this.gate.connections.size === 0);
    assert.strictEqual(refused.connected, false);
    await refused.stop();
    const stopped = listener("webda_test_stopped");
    await stopped.stop();
    await assert.rejects(() => stopped.connect(), /TestListener is stopped/);
    await until(() => this.gate.connections.size === 0);
    assert.strictEqual(stopped.connected, false);
    // Stopped while it reconnects to a database that does not answer
    const reconnecting = listener("webda_test_reconnecting", 0);
    await reconnecting.connect();
    await this.gate.close();
    this.gate.mute = true;
    this.gate.accepted = 0;
    await this.gate.open();
    await until(() => this.gate.accepted === 1);
    await reconnecting.stop();
    await until(() => this.gate.connections.size === 0);
    await wait();
    assert.strictEqual(this.gate.accepted, 1);
    await this.gate.close();
  }
}
