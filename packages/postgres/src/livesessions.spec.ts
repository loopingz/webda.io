import {
  getSessionCredential,
  HttpContext,
  registerUserResolver,
  RevokedAccess,
  Session,
  SessionModel,
  useService,
  watchSession,
  WebContext
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { vi } from "vitest";
import { params } from "../test/relational-helpers.js";
import { PostgresStore } from "./postgresstore.service.js";
import { PostgresRepository } from "./sqlstore.js";

const TABLES = ["live_denylist", "live_sessions"];

/** Refuses to decode a record without session */
class StrictSession extends SessionModel {
  /** @override */
  load(data: any): this {
    if (data.session === null) {
      throw new Error("Invalid record");
    }
    return Object.assign(this, data);
  }
}

/**
 * Checks of the open connections with a real store, whose errors are the ones of PostgreSQL. The clock only moves when
 * the test wants, and never while a query runs: nothing depends on the speed of the machine.
 */
@suite
export class PostgresLiveSessionsTest extends WebdaApplicationTest {
  stores: PostgresStore<any>[] = [];
  stops: (() => void)[] = [];
  /** Requests of each store, and the ones running */
  reads = { denylist: 0, sessions: 0 };
  running = 0;
  denylist: any;

  async beforeEach() {
    await super.beforeEach();
    for (const table of TABLES) {
      const model = table === "live_denylist" ? "Webda/RevokedAccess" : "Webda/SessionModel";
      const store: PostgresStore<any> = await this.addService(
        PostgresStore,
        { ...params, autoCreateTable: true, table, models: [model] } as any,
        table
      );
      this.stores.push(store);
      await store.getClient().query(`TRUNCATE TABLE ${table}`);
    }
    const manager: any = useService("SessionManager");
    manager.sessionModel = new PostgresRepository(
      StrictSession as any,
      ["uuid"],
      this.stores[1].getClient(),
      "live_sessions"
    );
    this.denylist = RevokedAccess.getRepository();
    this.reads = { denylist: 0, sessions: 0 };
    this.count(this.denylist, "denylist");
    this.count(manager.sessionModel, "sessions");
    registerUserResolver({ resolve: async () => ({}) as any, resolveMany: async ids => ids.map(() => ({}) as any) });
    Object.assign(manager.getParameters(), { connectionCheckInterval: 1, connectionGrace: 20 });
  }

  async afterEach() {
    vi.useRealTimers();
    this.stops.splice(0).forEach(stop => stop());
    registerUserResolver(undefined);
    (useService("SessionManager") as any).sessionModel = undefined;
    delete this.denylist.getMany;
    for (const [i, store] of this.stores.splice(0).entries()) {
      await store.getClient().query(`DROP TABLE IF EXISTS ${TABLES[i]}`);
      await store.stop();
    }
    await super.afterEach();
  }

  /**
   * Count the grouped reads of a repository
   * @param repository - the repository
   * @param name - its counter
   */
  count(repository: any, name: "denylist" | "sessions") {
    const { getMany } = repository;
    repository.getMany = async (keys: string[]) => {
      this.reads[name]++;
      this.running++;
      try {
        return await getMany.call(repository, keys);
      } finally {
        this.running--;
      }
    };
  }

  /**
   * Open connections, all checked in the same second
   * @param count - number of users, with one connection each
   * @param prefix - of the users: the denylist cache of the service outlives a test
   * @returns the connections
   */
  async connections(count: number, prefix: string) {
    const manager: any = useService("SessionManager");
    const { name } = manager.getParameters().cookie;
    const opened: { user: string; record: string; context: WebContext; errors: any[] }[] = [];
    for (let i = 0; i < count; i++) {
      const login = new WebContext(new HttpContext("test.webda.io", "GET", "/"));
      const session = await manager.load(login);
      session.login(`${prefix}-${i}`, `${prefix}-${i}:email`);
      await manager.save(login, session);
      const headers = { cookie: `${name}=${login.getResponseCookies()[name].value}` };
      const context = new WebContext(new HttpContext("test.webda.io", "GET", "/", "http", 80, headers));
      const loaded: Session = (await manager.load(context)).getProxy();
      context.setSession(loaded);
      opened.push({
        user: `${prefix}-${i}`,
        record: getSessionCredential(loaded)!.reads!.record!,
        context,
        errors: []
      });
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() });
    for (const { context, errors } of opened) this.stops.push(watchSession(context, error => errors.push(error)));
    return opened;
  }

  /**
   * Move the clock second by second, each one waiting for the queries it started
   * @param seconds - how many
   */
  async elapse(seconds: number) {
    for (let i = 0; i < seconds; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      for (let quiet = 0; quiet < 20; quiet = this.running ? 0 : quiet + 1) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  }

  /** Make every answer too old to be reused: the next round reads the thousand sessions again */
  forget() {
    vi.setSystemTime(Date.now() + 20000);
  }

  @test({ timeout: 600000 })
  async aRecordThatCannotBeReadOnlyEndsItsConnection() {
    const opened = await this.connections(1000, "record");
    const [bad, revoked] = [opened[437], opened[438]];
    const closed = () => opened.filter(({ errors }) => errors.length).map(({ user }) => user);
    await this.stores[1]
      .getClient()
      .query(`UPDATE live_sessions SET data = jsonb_set(data, '{session}', 'null') WHERE uuid = $1`, [bad.record]);
    await assert.rejects((useService("SessionManager") as any).sessionModel.getMany([bad.record]));
    await RevokedAccess.create({
      key: `user:${revoked.user}`,
      notBefore: Date.now() + 60000,
      expiresAt: Date.now() + 3600000
    } as any);
    this.reads.sessions = 0;
    this.forget();
    await this.elapse(2);
    assert.deepStrictEqual(closed(), [revoked.user]);
    assert.strictEqual(revoked.errors[0].message, "Session ended");
    // The ten groups, then two halves each time
    assert.ok(this.reads.sessions >= 10 && this.reads.sessions <= 10 + 2 * 7, `${this.reads.sessions} reads`);
    await this.elapse(40);
    assert.deepStrictEqual(closed(), [bad.user, revoked.user]);
    assert.strictEqual(bad.errors[0].getCode(), "SESSION_UNVERIFIED");
  }

  @test({ timeout: 600000 })
  async aStoreThatIsDownIsNotReadMore() {
    const opened = await this.connections(1000, "down");
    await this.elapse(2);
    const client = this.stores[0].getClient();
    await client.query("ALTER TABLE live_denylist RENAME TO live_denylist_away");
    try {
      this.reads.denylist = 0;
      this.forget();
      // One round fails, the next one waits 5 seconds
      await this.elapse(4);
      assert.ok(this.reads.denylist >= 8 && this.reads.denylist <= 11, `${this.reads.denylist} reads`);
      assert.ok(
        opened.every(({ errors }) => errors.length === 0),
        "kept for the grace"
      );
    } finally {
      await client.query("ALTER TABLE live_denylist_away RENAME TO live_denylist");
    }
    await this.elapse(30);
    assert.ok(opened.every(({ errors }) => errors.length === 0));
  }
}
