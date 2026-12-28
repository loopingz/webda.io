import { suite, test } from "@webda/test";
import * as assert from "assert";
import { AttemptLedger, Ident, Password, runAsSystem, usePasswordHashing } from "@webda/core";
import { EmailTest } from "../test/emailtest.js";
import { PhantomAttempts } from "../throttle.js";
import { signEmailToken } from "./tokens.js";

let EMAIL = "owner@x.com";
let accounts = 0;
const PASSWORD = "longenough";
// bcrypt hash of PASSWORD, as an earlier version stored it
const EARLIER_HASH = "$2b$04$oOQrfPHJOTi54/Z6O9cMH.0vSGQa5Eam/XOf/KvupfXt6cK.Rso.a";

@suite
class LoginThrottleTest extends EmailTest {
  /**
   * Try a login and answer its status code
   * @param email - email
   * @param password - password
   * @param ip - client address
   * @returns 200 or the status of the error
   */
  async login(email: string, password: string = "wrong-password", ip?: string): Promise<number> {
    this.clientIp = ip;
    try {
      await this.op("Auth.Email.Login", { email, password });
      return 200;
    } catch (err: any) {
      return err.getResponseCode();
    }
  }

  /**
   * Try several logins one after the other
   * @param count - number of logins
   * @param email - email, `%` replaced by the rank
   * @param ip - client address, `%` replaced by the rank
   * @returns the status codes
   */
  async logins(count: number, email: string, ip?: string): Promise<number[]> {
    const codes: number[] = [];
    for (let i = 0; i < count; i++) {
      codes.push(await this.login(email.replace("%", `${i}`), undefined, ip?.replace("%", `${i}`)));
    }
    return codes;
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    // The service outlives a test: each one starts with nothing counted and its own account
    (this.email as any).attempts = new AttemptLedger();
    (this.email as any).phantoms = new PhantomAttempts();
    EMAIL = `owner${accounts++}@x.com`;
  }

  /**
   * Register the account used by the test
   */
  async register(): Promise<void> {
    this.clientIp = undefined;
    await this.op("Auth.Email.Register", { email: EMAIL, password: PASSWORD });
  }

  @test
  async unknownAccountAnswersLikeAnExistingOne() {
    await this.register();
    const expected = [403, 403, 403, 429, 429];
    assert.deepStrictEqual(await this.logins(5, EMAIL, "198.51.100.1"), expected);
    assert.deepStrictEqual(await this.logins(5, "nobody@x.com", "198.51.100.1"), expected);
    // Also when every attempt comes from another source: the account count is the same
    this.email.getParameters().throttle.accountFailedBeforeDelay = 4;
    assert.deepStrictEqual(await this.logins(6, EMAIL, "203.0.113.%"), [403, 429, 429, 429, 429, 429]);
    assert.deepStrictEqual(await this.logins(6, "nobody@x.com", "203.0.113.%"), [403, 429, 429, 429, 429, 429]);
  }

  @test
  async othersCannotKeepTheOwnerOut() {
    await this.register();
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    // Failures from many sources fill the account count: 30 by default, then a delay
    const codes = await this.logins(34, EMAIL, "198.51.100.%");
    assert.deepStrictEqual([...new Set(codes.slice(0, 30))], [403]);
    assert.deepStrictEqual([...new Set(codes.slice(30))], [429]);
    assert.strictEqual((await Ident.ref(Ident.key(EMAIL, "email")).get())._loginAttempts, 30);
    // A source that never logged in waits, even with the right password
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.200"), 429);
    // The owner, from the address they already used, does not
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    // and that success leaves the count of the others as it is
    assert.strictEqual((await Ident.ref(Ident.key(EMAIL, "email")).get())._loginAttempts, 30);
    // Their own mistakes are delayed on their own address only
    assert.deepStrictEqual(await this.logins(4, EMAIL, "192.0.2.10"), [403, 403, 403, 429]);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 429);
    this.elapse(900001);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    // A new source that logs in once the delay has passed clears the account count
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.200"), 200);
    assert.strictEqual((await Ident.ref(Ident.key(EMAIL, "email")).get())._loginAttempts, 0);
  }

  @test
  async delayGrowsWithTheFailures() {
    this.email.getParameters().throttle.delay = 1000;
    await this.register();
    assert.deepStrictEqual(await this.logins(4, EMAIL), [403, 403, 403, 429]);
    // 1 s after the third failure, 2 s after the fourth, 4 s after the fifth
    this.elapse(1500);
    assert.deepStrictEqual(await this.logins(2, EMAIL), [403, 429]);
    this.elapse(1500);
    assert.strictEqual(await this.login(EMAIL), 429);
    this.elapse(1000);
    assert.deepStrictEqual(await this.logins(2, EMAIL), [403, 429]);
    this.elapse(3000);
    assert.strictEqual(await this.login(EMAIL, PASSWORD), 429);
    this.elapse(1500);
    assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    assert.deepStrictEqual(await this.logins(4, EMAIL), [403, 403, 403, 429]);
  }

  @test
  async oneAttemptPassesWhenTheDelayEnds() {
    this.email.getParameters().throttle.delay = 60000;
    await this.register();
    await this.logins(3, EMAIL, "198.51.100.1");
    this.elapse(60001);
    this.clientIp = "198.51.100.1";
    const burst = await Promise.allSettled(
      Array.from({ length: 20 }, () => this.op("Auth.Email.Login", { email: EMAIL, password: "wrong-password" }))
    );
    const codes = burst.map((r: any) => r.reason.getResponseCode());
    assert.strictEqual(codes.filter(c => c === 403).length, 1, codes.join());
    assert.strictEqual(codes.filter(c => c === 429).length, 19, codes.join());
  }

  @test
  async oneAttemptPassesWhenTheDelayEndsFromManySources() {
    this.email.getParameters().throttle.accountFailedBeforeDelay = 3;
    await this.register();
    await this.logins(3, EMAIL, "198.51.100.%");
    this.elapse(900001);
    const burst = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => {
        this.clientIp = `203.0.113.${i}`;
        return this.op("Auth.Email.Login", { email: EMAIL, password: i === 19 ? PASSWORD : "wrong-password" });
      })
    );
    const codes = burst.map((r: any) => (r.status === "fulfilled" ? 200 : r.reason.getResponseCode()));
    assert.strictEqual(codes.filter(c => c !== 429).length, 1, codes.join());
    // The refused ones are not held against their source
    assert.strictEqual(await this.login("someone-else@x.com", undefined, "203.0.113.5"), 403);
  }

  @test
  async oneSourceIsDelayedAcrossAccounts() {
    this.email.getParameters().throttle.sourceFailedBeforeDelay = 4;
    await this.register();
    // A success is not counted
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
    assert.deepStrictEqual(await this.logins(6, "user%@x.com", "198.51.100.1"), [403, 403, 403, 403, 429, 429]);
    // The accounts this source logged in to are not concerned, and such a login does not end the delay
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
    assert.strictEqual(await this.login("user7@x.com", undefined, "198.51.100.1"), 429);
    assert.strictEqual(await this.login("user1@x.com", undefined, "198.51.100.2"), 403);
    // The addresses of one IPv6 /64 are one source
    assert.deepStrictEqual(await this.logins(5, "user%@x.com", "2001:db8:1:2:aaaa::%"), [403, 403, 403, 403, 429]);
    assert.strictEqual(await this.login("user1@x.com", undefined, "2001:db8:1:2:1:2:3:4"), 429);
    assert.strictEqual(await this.login("user1@x.com", undefined, "2001:db8:1:3::1"), 403);
    assert.strictEqual(await this.login("user1@x.com", undefined, "::1"), 403);
  }

  @test
  async earlierHashIsReplacedAtLogin() {
    await this.register();
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const user: any = await ref.get();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    assert.strictEqual(await this.login(EMAIL), 403);
    assert.ok((await ref.get()).password.__hash.startsWith("$2"));
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    const upgraded: any = await ref.get();
    assert.ok(upgraded.password.__hash.startsWith("$scrypt$ln=15,r=8,p=1$"));
    // Same password: the sessions opened with it stay valid
    assert.strictEqual(upgraded.password.changedAt, 7);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    assert.strictEqual((await ref.get()).password.__hash, upgraded.password.__hash);
  }

  @test
  async upgradeNeverUndoesAPasswordChange() {
    await this.register();
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const user: any = await ref.get();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    const upgrade = Password.prototype.upgrade;
    Password.prototype.upgrade = async function changeMeanwhile(plain: string) {
      await upgrade.call(this, plain);
      const changed: any = await ref.get();
      await changed.password.set("another-password");
      await runAsSystem(() => changed.save());
    };
    try {
      await this.login(EMAIL, PASSWORD);
    } finally {
      Password.prototype.upgrade = upgrade;
    }
    assert.ok(await (await ref.get()).password.verify("another-password"));
  }

  @test
  async failedUpgradeDoesNotRefuseTheLogin() {
    await this.register();
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const user: any = await ref.get();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    const upgrade = Password.prototype.upgrade;
    Password.prototype.upgrade = async () => {
      throw new Error("busy");
    };
    try {
      assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    } finally {
      Password.prototype.upgrade = upgrade;
    }
    assert.strictEqual((await ref.get()).password.__hash, EARLIER_HASH);
  }

  @test
  async recoveryRemembersTheSource() {
    await this.register();
    this.email.getParameters().throttle.accountFailedBeforeDelay = 3;
    await this.logins(3, EMAIL, "198.51.100.%");
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 429);
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const recover = async (password: string) => {
      const user: any = await ref.get();
      const token = await this.inContext(await this.ctx(), () =>
        signEmailToken("recover", { email: EMAIL, sub: user.getUUID(), pwdAt: user.password.changedAt })
      );
      this.clientIp = "192.0.2.10";
      await this.op("Auth.Password.Recover", { token, password });
    };
    await recover("recovered-password");
    // Others go on failing: the owner still logs in from where they recovered the account
    await this.logins(4, EMAIL, "203.0.113.%");
    assert.strictEqual(await this.login(EMAIL, "recovered-password", "198.51.100.200"), 429);
    assert.strictEqual(await this.login(EMAIL, "recovered-password", "192.0.2.10"), 200);
    await recover("recovered-again");
    assert.strictEqual((await ref.get()).__knownSources.length, 1);
  }

  @test
  async lastSourcesAreRemembered() {
    await this.register();
    this.clientIp = "192.0.2.1";
    const res: any = await this.op("Auth.Email.Login", { email: EMAIL, password: PASSWORD });
    assert.ok(!JSON.stringify(res).includes("192.0.2.1"));
    assert.ok(!JSON.stringify(res).includes("nownSources"));
    for (let i = 2; i <= 10; i++) {
      assert.strictEqual(await this.login(EMAIL, PASSWORD, `192.0.2.${i}`), 200);
    }
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const user: any = await this.auth.getUserModel().ref(ident.getUser().toString()).get();
    assert.strictEqual(user.__knownSources.length, 8);
    assert.ok(!JSON.stringify(user.__knownSources).includes("192.0.2"));
    // A request without address is never a known source
    assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    assert.strictEqual((await this.auth.getUserModel().ref(user.getUUID()).get()).__knownSources.length, 8);
  }

  @test
  async busyServerRefusesWithoutCounting() {
    await this.register();
    this.email.getParameters().hashing = { cost: 12, concurrency: 1, queue: 0 };
    this.email.resolve();
    assert.deepStrictEqual(usePasswordHashing(), { cost: 12, concurrency: 1, queue: 0 });
    this.clientIp = "198.51.100.1";
    for (let i = 0; i < 4; i++) {
      const burst = await Promise.allSettled([
        this.op("Auth.Email.Login", { email: `nobody${i}@x.com`, password: "wrong-password" }),
        this.op("Auth.Email.Login", { email: `no-one${i}@x.com`, password: "wrong-password" }),
        this.op("Auth.Email.Login", { email: EMAIL, password: PASSWORD })
      ]);
      const codes = burst.map((r: any) => (r.status === "fulfilled" ? 200 : r.reason.getResponseCode()));
      // One hash at a time and no queue: the two others are refused as busy
      assert.strictEqual(codes.filter(c => c === 503).length, 2, codes.join());
      assert.ok(!codes.includes(429), codes.join());
    }
    // What was refused as busy is not held against the account or the source
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
    await this.email.stop();
    assert.deepStrictEqual(usePasswordHashing(), { cost: 15, concurrency: 2, queue: 64 });
  }
}
