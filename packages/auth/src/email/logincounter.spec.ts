import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MemoryStore, runAsSystem, Store, WebdaError } from "@webda/core";
import { EmailTest } from "../test/emailtest.js";
import { EmailPasswordProvider } from "./emailpassword.service.js";
import { LoginAttempts } from "./loginattempts.model.js";
import { type LoginAttempt, LoginCounter, type LoginLimits } from "./logincounter.js";

const PASSWORD = "longenough";
const LOCKOUT = 900000;
let accounts = 0;

@suite
class LoginCounterTest extends EmailTest {
  /** Instances of the application, on the same store */
  instances: EmailPasswordProvider[] = [];

  /** Limits of the counters built by {@link counter} */
  limits: LoginLimits;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    await runAsSystem(async () => {
      for await (const record of LoginAttempts.iterate("")) await record.delete();
    });
    this.limits = {
      attempt: { failedBeforeDelay: 3, lockout: LOCKOUT, delay: LOCKOUT },
      account: { failedBeforeDelay: 30, lockout: LOCKOUT, delay: LOCKOUT },
      networkShare: 10,
      slots: 1000
    };
    this.instances = [this.email];
    for (let i = 1; i < 3; i++) {
      const instance = new EmailPasswordProvider(`instance${i}`, this.email.getParameters());
      this.instances.push(instance);
    }
  }

  /**
   * Try a login on one of the instances
   * @param instance - rank of the instance, taken in turn
   * @param email - email
   * @param ip - client address
   * @param password - password
   * @returns the code of the answer
   */
  async login(instance: number, email: string, ip: string, password: string = "wrong-password"): Promise<string> {
    const ctx = await this.ctx();
    ctx.getHttpContext().setClientIp(ip);
    try {
      const provider = this.instances[instance % this.instances.length];
      await this.inContext(ctx, () => provider.login(email, password));
      return "OK";
    } catch (err: any) {
      return err.code;
    }
  }

  /**
   * Register an account from an address of its own
   * @returns its email
   */
  async account(): Promise<string> {
    const email = `shared${accounts++}@x.com`;
    this.clientIp = "192.0.2.250";
    await this.op("Auth.Email.Register", { email, password: PASSWORD });
    return email;
  }

  /**
   * Build a counter, as another instance has
   * @returns the counter
   */
  counter(): LoginCounter {
    return new LoginCounter(() => this.limits);
  }

  /**
   * Describe an attempt of an address that never logged in
   * @param email - email
   * @param source - address
   * @param more - other fields
   * @returns the attempt
   */
  from(email: string, source: string, more: Partial<LoginAttempt> = {}): LoginAttempt {
    return { email, source, network: source, known: false, ...more };
  }

  /**
   * Return the stored records
   * @returns the records
   */
  async records(): Promise<LoginAttempts[]> {
    return runAsSystem(async () => (await LoginAttempts.query("")).results);
  }

  @test
  async instancesAnswerAlikeWithOrWithoutAccount() {
    const existing = await this.account();
    const run = async (email: string) => {
      const answers: string[] = [];
      // One address, on each instance in turn
      for (let i = 0; i < 6; i++) answers.push(await this.login(i, email, "198.51.100.1"));
      // Many addresses, past the limit of the account
      for (let i = 0; i < 45; i++) answers.push(await this.login(i, email, `203.0.113.${i}`));
      // After every delay, and after the attempts are forgotten
      for (const delay of [LOCKOUT / 2, LOCKOUT / 2 + 1, LOCKOUT + 1, LOCKOUT * 3, 86400001]) {
        this.elapse(delay);
        for (let i = 0; i < 5; i++) answers.push(await this.login(i, email, `203.0.114.${i % 2}`));
      }
      return answers;
    };
    const known = await run(existing);
    assert.deepStrictEqual(await run("nobody@x.com"), known);
    // The limits are the ones of one instance
    assert.deepStrictEqual(
      known.slice(0, 6).map(code => code === "THROTTLED"),
      [false, false, false, true, true, true]
    );
    assert.strictEqual(known.slice(0, 51).filter(code => code === "INVALID_CREDENTIALS").length, 30);
    assert.ok(known.slice(-5).includes("INVALID_CREDENTIALS"));
  }

  /**
   * List the calls an action makes to the stores of the accounts and of the counts
   * @param action - the action
   * @returns model and method of each call, in order
   */
  async storeCalls(action: () => Promise<unknown>): Promise<string[]> {
    const calls: string[] = [];
    const models = { Ident: this.auth.getIdentModel(), User: this.auth.getUserModel(), LoginAttempts };
    const restore: (() => void)[] = [];
    for (const [name, model] of Object.entries(models)) {
      const repository: any = (model as any).getRepository();
      for (const method of ["get", "exists", "query", "create", "patch", "update", "upsert", "delete"]) {
        const original = repository[method];
        const own = Object.prototype.hasOwnProperty.call(repository, method);
        repository[method] = (...args: any[]) => {
          calls.push(`${name}.${method}`);
          return original.apply(repository, args);
        };
        restore.push(() => (own ? (repository[method] = original) : delete repository[method]));
      }
    }
    try {
      await action();
    } finally {
      restore.forEach(undo => undo());
    }
    return calls;
  }

  @test
  async theStoreCallsDoNotTellWhetherAnAccountExists() {
    const run = async (email: string) => {
      const attempts: [string, string[]][] = [];
      const attempt = async (ip: string) => {
        let code = "";
        const calls = await this.storeCalls(async () => (code = await this.login(0, email, ip)));
        attempts.push([code, calls]);
      };
      // One address, then a network, then the limit of the account. No other test uses them: what one address does on all
      // the accounts stays counted in the instance
      for (let i = 0; i < 5; i++) await attempt("198.51.100.77");
      for (let i = 0; i < 12; i++) await attempt(`2001:db8:77:${i}::1`);
      for (let i = 0; i < 25; i++) await attempt(`192.0.2.${i}`);
      return attempts;
    };
    for (const compatibility of [undefined, { v3: true }]) {
      this.auth.getParameters().compatibility = compatibility as any;
      const existing = await this.account();
      const known = await run(existing);
      assert.deepStrictEqual(await run(`nobody-${existing}`), known);
      // Its own attempts are used up: refused from the count alone
      assert.deepStrictEqual(known[4], ["THROTTLED", ["LoginAttempts.get"]]);
      const [code, calls] = known[known.length - 1];
      assert.strictEqual(code, "THROTTLED");
      assert.ok(calls.includes("User.get"));
    }
    this.auth.getParameters().compatibility = undefined;
  }

  @test
  async oneAttemptIsOneWrite() {
    const existing = await this.account();
    const repository: any = LoginAttempts.getRepository();
    const { create, patch } = repository;
    let writes = 0;
    repository.create = (...args: any[]) => (writes++, create.apply(repository, args));
    repository.patch = (...args: any[]) => (writes++, patch.apply(repository, args));
    try {
      for (const email of [existing, "no-one@x.com"]) {
        writes = 0;
        for (let i = 0; i < 3; i++) await this.login(i, email, "2001:db8:1:1::1");
        assert.strictEqual(writes, 3);
        // Refused: read only
        for (let i = 0; i < 6; i++) await this.login(i, email, "2001:db8:1:1::1");
        assert.strictEqual(writes, 3);
      }
    } finally {
      Object.assign(repository, { create, patch });
    }
  }

  @test
  async ownerGetsInWhileANetworkAttacks() {
    const email = await this.account();
    // A /48 on all the instances, for an hour: it never uses more than its share
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 40; i++) await this.login(i, email, `2001:db8:1:${i}::1`);
      assert.ok((await this.attemptsOn(email)) <= 10);
      this.elapse(600000);
    }
    for (let i = 0; i < 10; i++) await this.login(i, email, `2001:db8:1:${i}::1`);
    assert.strictEqual(await this.login(1, email, "192.0.2.10", PASSWORD), "OK");
    assert.strictEqual(await this.attemptsOn(email), 0);
  }

  @test
  async parallelAttemptsOfTheInstancesAreAllCounted() {
    const [one, two] = [this.counter(), this.counter()];
    const attempts = Array.from({ length: 12 }, () => this.from("burst@x.com", "198.51.100.1"));
    const refused = await Promise.all(attempts.map((attempt, i) => (i % 2 ? one : two).count(attempt)));
    assert.strictEqual(refused.filter(count => count === undefined).length, 3);
    assert.strictEqual((await this.records())[0].attempts, 3);
    // Written by others each time: refused, and nothing is counted
    const repository: any = LoginAttempts.getRepository();
    const { patch } = repository;
    let writes = 0;
    try {
      repository.patch = async () => {
        writes++;
        throw new WebdaError.NotFound("Removed");
      };
      assert.strictEqual(await one.count(this.from("burst@x.com", "198.51.100.2")), "account");
      assert.strictEqual(writes, 50);
      repository.patch = async () => {
        throw new Error("Store down");
      };
      await assert.rejects(() => one.count(this.from("burst@x.com", "198.51.100.2")), /Store down/);
    } finally {
      repository.patch = patch;
    }
    const { create } = repository;
    try {
      repository.create = async () => {
        throw new Error("Store down");
      };
      await assert.rejects(() => one.count(this.from("new@x.com", "198.51.100.2")), /Store down/);
    } finally {
      repository.create = create;
    }
  }

  @test
  async busyAttemptsAreTakenBackAmongOthers() {
    const [one, two] = [this.counter(), this.counter()];
    const wide = { network: "2001:db8:1::/48" };
    const busy = this.from("busy@x.com", "2001:db8:1:1::/64", wide);
    const device = this.from("busy@x.com", "192.0.2.1", { device: "browser" });
    assert.strictEqual(await one.count(busy), undefined);
    assert.strictEqual(await one.count(device), undefined);
    assert.strictEqual(await two.count(this.from("busy@x.com", "2001:db8:1:2::/64", wide)), undefined);
    await one.uncount(busy);
    await one.uncount(device);
    const [record] = await this.records();
    assert.strictEqual(record.attempts, 1);
    assert.deepStrictEqual(record.entries.map(({ count, share }) => [Math.round(count), share]).sort(), [
      [0, 1],
      [1, 0],
      [1, 1]
    ]);
    // An attempt that was never counted has nothing to take back
    await two.uncount(this.from("busy@x.com", "2001:db8:1:2::/64", wide));
    assert.strictEqual((await this.records())[0].attempts, 1);
    // Nothing was ever counted: a proof writes nothing
    await two.clear(this.from("never@x.com", "192.0.2.1"));
    assert.strictEqual((await this.records()).length, 1);
  }

  @test
  async recordsAreBoundedAndExpire() {
    this.limits.slots = 4;
    const counter = this.counter();
    for (let i = 0; i < 40; i++) await counter.count(this.from(`invented${i}@x.com`, `198.51.100.${i}`));
    let records = await this.records();
    assert.ok(records.length <= 4);
    // Neither the emails nor the addresses are kept
    assert.ok(!/invented|198\.51/.test(JSON.stringify(records)));
    // The entries of a record are bounded too
    this.limits.account.failedBeforeDelay = 1000;
    this.limits.networkShare = 1000;
    this.limits.slots = 1;
    const kept = 4 * 1000 + 64;
    await runAsSystem(async () => {
      const { ref } = await (counter as any).keys(this.from("many@x.com", ""));
      const entries = Array.from({ length: kept + 50 }, (_, i) => ({ id: `${i}`, count: 1, at: Date.now(), share: 0 }));
      const data = { rev: 1, attempts: 1, lastAt: Date.now(), entries, expiresAt: Date.now() + 1000 };
      if (await ref.exists()) await ref.patch(data);
      else await ref.create(data);
      await counter.count(this.from("many@x.com", "198.51.100.1"));
      assert.strictEqual((await ref.get()).entries.length, kept);
    });
    // Removed once no attempt can count anymore, unless one was added meanwhile
    await counter.sweep();
    records = await this.records();
    assert.ok(records.length > 0);
    this.elapse(1000 * 1032 * LOCKOUT);
    const repository: any = LoginAttempts.getRepository();
    const remove = repository.delete;
    try {
      repository.delete = async () => {
        throw new WebdaError.NotFound("Removed by another instance");
      };
      await counter.sweep();
      repository.delete = async () => {
        throw new Error("Store down");
      };
      await assert.rejects(() => counter.sweep(), /Store down/);
    } finally {
      repository.delete = remove;
    }
    await Promise.all([counter.sweep(), this.counter().sweep()]);
    assert.strictEqual((await this.records()).length, 0);
  }

  @test
  async emailsSharingARecordGiveNothingBack() {
    this.limits.slots = 1;
    this.limits.account.failedBeforeDelay = 6;
    const counter = this.counter();
    for (let i = 0; i < 5; i++) await counter.count(this.from("victim@x.com", `198.51.100.${i}`));
    // Somebody logs in to another account counted in the same record
    const own = this.from("own@x.com", "203.0.113.1");
    assert.strictEqual(await counter.count(own), undefined);
    await counter.count(this.from("own@x.com", "203.0.113.2"));
    await counter.clear(own);
    assert.strictEqual((await this.records())[0].attempts, 5);
    assert.strictEqual(await counter.count(this.from("victim@x.com", "198.51.100.8")), undefined);
    for (const email of ["victim@x.com", "own@x.com", "nobody@x.com"]) {
      assert.strictEqual(await counter.count(this.from(email, "198.51.100.9")), "account");
    }
  }

  @test
  async memoryIsReported() {
    const logs: string[] = [];
    const instance: any = this.instances[1];
    instance.log = (level: string, message: string) => logs.push(`${level} ${message}`);
    const storeOf = Store.storeOf;
    const counters: any = instance.logins;
    try {
      // The store of the test is in memory for both: one instance
      await instance.init();
      assert.deepStrictEqual(logs, []);
      Store.storeOf = model => (model === LoginAttempts ? new MemoryStore("counts", {} as any) : ({} as any));
      counters.sweep = async () => {
        throw new Error("Store down");
      };
      await instance.init();
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      Store.storeOf = storeOf;
      await instance.stop();
      this.email.resolve();
    }
    assert.match(logs[0], /WARN Failed logins are counted per instance/);
    assert.match(logs[1], /WARN Cannot read Webda\/LoginAttempts/);
    // Defaults of the parameters
    this.limits.attempt = {};
    this.limits.account = {};
    assert.strictEqual(await this.counter().count(this.from("defaults@x.com", "")), undefined);
  }
}
