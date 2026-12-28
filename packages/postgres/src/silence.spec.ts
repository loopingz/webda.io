import { suite, test, timeout } from "@webda/test";
import * as assert from "node:assert";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import pg from "pg";
import { vi } from "vitest";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { PostgresListener } from "./pglisten.js";
import { createPool } from "./pgpool.js";
import { PostgresPubSubParameters, PostgresPubSubService } from "./postgrespubsub.service.js";

const postgresqlServer = { host: "localhost", user: "webda.io", database: "webda.io", password: "webda.io" };

/** A proxy in front of PostgreSQL that can keep its connections open without forwarding anything */
class SilentProxy {
  server?: Server;
  /** The connections of the clients, and what stops their forwarding */
  silence: Map<Socket, () => void> = new Map();

  /** @returns the configuration to connect through it */
  async start() {
    const server = createServer({ allowHalfOpen: true }, client => {
      let silent = false;
      const database = connect(Number(process.env.PGPORT || 5432), process.env.PGHOST || "localhost");
      this.silence.set(client, () => (silent = true));
      client.on("error", () => {});
      database.on("error", () => client.destroy());
      client.on("data", data => silent || database.write(data));
      database.on("data", data => silent || client.write(data));
      client.on("close", () => {
        this.silence.delete(client);
        database.destroy();
      });
      database.on("close", () => silent || client.destroy());
    });
    this.server = server;
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { ...postgresqlServer, host: "127.0.0.1", port: (server.address() as AddressInfo).port };
  }

  /** Stop forwarding on the open connections, the next ones work */
  cut() {
    this.silence.forEach(silence => silence());
  }

  /** Close everything */
  stop() {
    this.silence.forEach((_, client) => client.destroy());
    this.server?.close();
  }
}

/**
 * Wait for a condition
 * @param condition - the condition
 */
async function until(condition: () => boolean) {
  for (let i = 0; i < 1000 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), "never happened");
}

/** Connections that stay open while nothing answers */
@suite
class PostgresSilenceTest extends WebdaApplicationTest {
  proxy: SilentProxy;
  services: PostgresPubSubService[] = [];

  async beforeEach() {
    await super.beforeEach();
    this.proxy = new SilentProxy();
  }

  async afterEach() {
    vi.useRealTimers();
    this.proxy.stop();
    for (const service of this.services) await service.stop();
    this.services = [];
    await super.afterEach();
  }

  /**
   * Start a pub/sub
   * @param params - its parameters
   * @returns the service
   */
  async pubsub(params: any): Promise<PostgresPubSubService> {
    const service = new PostgresPubSubService(
      `silence${this.services.length}`,
      new PostgresPubSubParameters().load({ postgresqlServer, channel: "silence", reconnectDelay: 0, ...params })
    );
    this.services.push(service);
    await service.init();
    return service;
  }

  @test
  @timeout(30000)
  async aSilentConnectionIsReplaced() {
    const server = await this.proxy.start();
    // Only the interval of the checks is controlled by the test
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sub = await this.pubsub({ postgresqlServer: server });
    const pub = await this.pubsub({ heartbeatInterval: 0 });
    const received: string[] = [];
    sub.consume(async event => void received.push(event));
    let missed = 0;
    sub.on("PubSub.MessagesMissed", () => void missed++);
    const { client } = (sub as any).listener;
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(15000);
      // Answered after the check
      await client.query("SELECT 2");
    }
    await pub.sendMessage("before");
    await until(() => received.length === 1);
    assert.strictEqual((sub as any).listener.client, client);

    this.proxy.cut();
    await pub.sendMessage("lost");
    vi.advanceTimersByTime(15000);
    assert.ok(sub.isConnected(), "the check has until the next one");
    vi.advanceTimersByTime(15000);
    await until(() => missed === 1);
    assert.ok(sub.isConnected());
    await pub.sendMessage("after");
    await until(() => received.length === 2);
    assert.deepStrictEqual(received, ["before", "after"]);

    // No check is left once stopped
    await sub.stop();
    assert.strictEqual(sub.isConnected(), false);
    await pub.stop();
    assert.strictEqual(vi.getTimerCount(), 0);
  }

  @test
  @timeout(30000)
  async aPublicationWithoutAnswerFails() {
    const pub = await this.pubsub({
      postgresqlServer: await this.proxy.start(),
      heartbeatInterval: 0,
      publishTimeout: 1000
    });
    await pub.sendMessage("before");
    const errors: string[] = [];
    pub.log = ((level: string, message: string) => void errors.push(`${level} ${message}`)) as any;
    this.proxy.cut();
    await assert.rejects(() => pub.sendMessage("lost"), /not accepted after 1000ms/);
    assert.deepStrictEqual(errors, ["ERROR PostgresPubSub message not accepted after 1000ms: it may be lost"]);
    // On another connection
    await pub.sendMessage("after");
    assert.strictEqual(errors.length, 1);
  }

  @test
  async aStopDoesNotWaitForASilentServer() {
    const service = await this.pubsub({ postgresqlServer: await this.proxy.start() });
    await service.sendMessage("before");
    this.proxy.cut();
    // Before the time limit of the test, and of a query
    await service.stop();
    assert.strictEqual(service.isConnected(), false);
  }

  @test
  async aStopCancelsTheReconnection() {
    const listener: any = new PostgresListener(postgresqlServer, "silence_waiting", {
      name: "Waiting",
      reconnectDelay: 60000,
      onNotification: () => {}
    });
    await listener.connect();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    listener.client.connection.stream.destroy();
    await until(() => listener.reconnectTimer !== undefined);
    await listener.stop();
    assert.ok(clear.mock.calls.some(([timer]) => timer === listener.reconnectTimer));
    clear.mockRestore();
  }

  @test
  async aStopClosesTheConnectionBeingOpened() {
    const listener = new PostgresListener(postgresqlServer, "silence_stopped", {
      name: "Stopped",
      reconnectDelay: 0,
      onNotification: () => {}
    });
    const connecting = listener.connect();
    await listener.stop();
    await assert.rejects(connecting);
    assert.strictEqual(listener.connected, false);
    const admin = new pg.Client(postgresqlServer);
    await admin.connect();
    try {
      const { rowCount } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE query = 'LISTEN silence_stopped'");
      assert.strictEqual(rowCount, 0);
    } finally {
      await admin.end();
    }
  }

  @test
  async theConnectionsOfAPoolAreGivenUpToo() {
    const limit = (pool: any) => new pool.Client(pool.options)._connectionTimeoutMillis;
    assert.strictEqual(limit(createPool(postgresqlServer)), 10000);
    assert.strictEqual(limit(createPool({ ...postgresqlServer, connectionTimeoutMillis: 50 })), 50);
    assert.strictEqual(limit(createPool(undefined)), 10000);
  }
}
