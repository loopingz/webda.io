import { suite, test, timeout } from "@webda/test";
import * as assert from "node:assert";
import pg from "pg";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { PostgresDialect } from "./dialect.js";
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
  }
}
