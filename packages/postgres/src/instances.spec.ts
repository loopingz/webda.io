import { suite, test, timeout } from "@webda/test";
import * as assert from "node:assert";
import { createServer, type AddressInfo } from "node:net";
import pg from "pg";
import { useModel, WebdaError } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { PostgresDialect } from "./dialect.js";
import { PostgresListener } from "./pglisten.js";
import { PostgresQueueParameters, PostgresQueueService } from "./postgresqueue.service.js";
import { PostgresStore } from "./postgresstore.service.js";

const postgresqlServer = { host: "localhost", user: "webda.io", database: "webda.io", password: "webda.io" };
const TABLES = ["instances_users", "instances_queue"];

/** Several instances of an application on one database */
@suite
class PostgresInstancesTest extends WebdaApplicationTest {
  /** Connection of the test */
  admin: pg.Client;
  queue?: PostgresQueueService;

  async beforeEach() {
    await super.beforeEach();
    this.admin = new pg.Client(postgresqlServer);
    await this.admin.connect();
    await this.drop();
  }

  async afterEach() {
    await this.queue?.stop();
    this.queue = undefined;
    await this.drop();
    await this.admin.end();
    await super.afterEach();
  }

  /** Remove the tables of the test */
  async drop() {
    await this.admin.query(`DROP TABLE IF EXISTS ${TABLES.join(", ")}`);
  }

  /**
   * Run an action while another instance creates the same object: it waits for it, then finds it created
   * @param statement - what the other instance creates
   * @param action - the action
   */
  async duringCreation(statement: string, action: () => Promise<unknown>) {
    const other = new pg.Client(postgresqlServer);
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query(statement);
      const { pid } = (await other.query("SELECT pg_backend_pid() AS pid")).rows[0];
      const done = action();
      // Reported by `done`, awaited below
      done.catch(() => {});
      const blocked = "SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))";
      let waiting = false;
      for (let i = 0; i < 1000 && !waiting; i++) {
        waiting = (await this.admin.query(blocked, [pid])).rowCount! > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(waiting, "the action does not create the object");
      await other.query("COMMIT");
      await done;
    } finally {
      await other.end();
    }
  }

  /**
   * Build a queue
   * @param params - parameters
   * @returns the queue, not initialized
   */
  buildQueue(params: any = {}): PostgresQueueService {
    this.queue = new PostgresQueueService(
      "instances",
      new PostgresQueueParameters().load({ postgresqlServer, table: "instances_queue", usePool: false, ...params })
    );
    return this.queue;
  }

  /**
   * Start a store
   * @returns the store
   */
  async startStore(): Promise<PostgresStore> {
    return <any>this.addService(
      PostgresStore,
      {
        postgresqlServer,
        table: "instances_users",
        models: ["Webda/OwnerModel"],
        usePool: true,
        autoCreateTable: true
      } as any,
      "instances"
    );
  }

  @test
  @timeout(30000)
  async theTablesAreCreatedByInstancesStartingTogether() {
    const queue = this.buildQueue();
    // The row type of the table is the first name found twice
    await this.duringCreation("CREATE TABLE instances_queue (id BIGSERIAL PRIMARY KEY, locked_until TIMESTAMPTZ)", () =>
      queue.init()
    );
    let store: PostgresStore | undefined;
    await this.duringCreation(
      "CREATE TABLE instances_users (uuid VARCHAR(255) NOT NULL PRIMARY KEY, data jsonb)",
      async () => (store = await this.startStore())
    );
    await store!.stop();
    // Any other failure is reported
    await queue.stop();
    const refused = this.buildQueue();
    await this.admin.query("DROP TABLE instances_queue");
    await this.admin.query("CREATE TABLE instances_queue (id INTEGER)");
    await assert.rejects(() => refused.init(), /locked_until/);
  }

  @test
  async onlyACreationAtTheSameTimeIsTriedAgain() {
    const dialect = new PostgresDialect();
    assert.ok(dialect.isCreatedMeanwhile({ code: "42P07" }));
    assert.ok(dialect.isCreatedMeanwhile({ code: "23505", schema: "pg_catalog" }));
    assert.ok(!dialect.isCreatedMeanwhile({ code: "23505", schema: "public" }));
    assert.ok(!dialect.isCreatedMeanwhile({ code: "42501" }));
    assert.ok(!dialect.isCreatedMeanwhile(undefined));
    assert.ok(!dialect.isRefusedText(undefined, "SELECT 1"));
    // The connection was lost: not the fault of the text
    assert.ok(!dialect.isRefusedText(new Error("Connection terminated"), "SELECT '\0'"));
  }

  @test
  async theListenerGivesUpAServerThatDoesNotAnswer() {
    // As a server that restarts behind a proxy: the connection stays open
    const accepted = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);
    const refused = Buffer.from("E\0\0\0\x1fSFATAL\0C57P03\0Mstarting up\0\0");
    refused.writeInt32BE(refused.length - 1, 1);
    for (const answer of [undefined, refused, accepted]) {
      let attempts = 0;
      const server = createServer(socket => {
        attempts++;
        socket.on("error", () => {});
        socket.once("data", () => answer && socket.write(answer));
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const listener = new PostgresListener(
        { ...postgresqlServer, host: "127.0.0.1", port, connectionTimeoutMillis: 200, query_timeout: 200 },
        "instances",
        { name: "Mute", reconnectDelay: 0, onNotification: () => {} }
      );
      try {
        await assert.rejects(() => listener.connect(), answer === refused ? /starting up/ : /timeout/);
        for (let i = 0; i < 1000 && attempts < 3; i++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(attempts >= 3, "it tries again");
      } finally {
        await listener.stop();
        server.close();
      }
    }
  }

  @test
  async aNulCharacterIsABadRequest() {
    const store = await this.startStore();
    try {
      const repository: any = store.getRepository(useModel("Webda/OwnerModel") as any);
      const refused = (action: () => Promise<unknown>) => assert.rejects(action, WebdaError.BadRequest);
      await repository.create({ uuid: "one", test: "One" });
      await refused(() => repository.create({ uuid: "two", test: "a\0b" }));
      // No store can hold this character in a key: refused before the statement, with a 400 as well
      const refusedKey = (action: () => Promise<unknown>) =>
        assert.rejects(action, (err: any) => err.code === "INVALID_KEY" && err.getResponseCode() === 400);
      await refusedKey(() => repository.create({ uuid: "t\0wo", test: "Two" }));
      await refusedKey(() => repository.get("o\0ne"));
      await refused(() => repository.patch("one", { test: "a\0b" }));
      await refused(() => repository.query("test = 'a\0b'"));
      assert.strictEqual((await repository.get("one")).test, "One");
      assert.strictEqual((await repository.query("test = 'One'")).results.length, 1);
    } finally {
      await store.stop();
    }
    for (const notify of [true, false]) {
      const queue = this.buildQueue({ notify });
      await queue.init();
      await assert.rejects(() => queue.sendMessage({ text: "a\0b" }), WebdaError.BadRequest);
      await queue.sendMessage({ text: "ab" });
      assert.strictEqual(await queue.size(), notify ? 1 : 2);
      await queue.stop();
    }
  }
}
